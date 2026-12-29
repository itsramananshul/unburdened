// JSON endpoints behind the dashboard sign-in. No response ever carries a stored secret: the
// Connections page only learns whether a password or key is saved (and whether the container
// environment sets it, which wins). The one exception is the agent token, returned once by
// POST /api/agent-token when it is created. Every error text is passed through redaction.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BULWARK_URL_ENV } from '../config.ts';
import { closeMailStore } from '../backends/index.ts';
import { JmapClient } from '../backends/jmap/client.ts';
import { OpenAiProvider } from '../classify/provider.ts';
import type { WorkerContext } from '../worker/context.ts';
import { buildContext } from '../worker/setup.ts';
import { undoRun } from '../worker/undo.ts';
import { describeStep, STEP_TYPES, validateWorkflow, WorkflowError } from '../workflows/model.ts';
import { DRY_RUN_MAX, dryRunWorkflow, undoWorkflowRun } from '../workflows/run.ts';
import { workflowStoreFor, type WorkflowRow } from '../workflows/store.ts';
import { buildActivity } from './activity.ts';
import { starterConfig, validateRawConfig, writeConfigAtomic, type RawConfig } from './config-file.ts';
import { previewInbox, PREVIEW_MAX } from './preview.ts';
import { isSetInEnv } from './secrets.ts';
import type { Supervisor } from './supervisor.ts';

export const VERSION: string = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
})();

export class ApiError extends Error {
  status: number;
  body: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = { error: message, ...extra };
  }
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+$/;
const DEFAULT_TOKEN_ENV = 'UNBURDENED_AGENT_TOKEN';
/** Top-level config sections the Sorting and AI features pages may change. */
const EDITABLE_SECTIONS = ['labels', 'rules', 'filing', 'autoArchive', 'summaries', 'reminders', 'autoDrafts', 'priority', 'briefing', 'followUps', 'worker', 'timezone', 'inbox', 'snooze'] as const;

function isObj(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

export class DashboardApi {
  private readonly sup: Supervisor;
  private previewRunning = false;

  constructor(sup: Supervisor) {
    this.sup = sup;
  }

  private currentRaw(): RawConfig {
    return structuredClone(this.sup.configState.raw ?? starterConfig());
  }

  private mailNames(raw: RawConfig): { userEnv: string; passEnv: string; bearer: boolean } {
    const auth = isObj(raw.jmap?.auth) ? raw.jmap.auth : {};
    if (auth.type === 'bearer') return { userEnv: 'UNBURDENED_JMAP_USER', passEnv: str(auth.tokenEnv) || 'UNBURDENED_JMAP_TOKEN', bearer: true };
    return { userEnv: str(auth.userEnv) || 'UNBURDENED_JMAP_USER', passEnv: str(auth.passEnv) || 'UNBURDENED_JMAP_PASS', bearer: false };
  }

  private aiKeyName(raw: RawConfig): string | null {
    if (raw.ai?.apiKeyEnv === null) return null;
    return str(raw.ai?.apiKeyEnv) || 'UNBURDENED_API_KEY';
  }

  private tokenNames(): string[] {
    const cfg = this.sup.config;
    if (cfg) return [...new Set([cfg.api.tokenEnv, cfg.mcp.tokenEnv])];
    const raw = this.sup.configState.raw ?? {};
    return [...new Set([str(raw.api?.tokenEnv) || DEFAULT_TOKEN_ENV, str(raw.mcp?.tokenEnv) || DEFAULT_TOKEN_ENV])];
  }

  private secretState(name: string | null): { name: string | null; saved: boolean; fromEnv: boolean } {
    if (!name) return { name: null, saved: false, fromEnv: false };
    return { name, saved: this.sup.secrets?.has(name) ?? false, fromEnv: isSetInEnv(this.sup.baseEnv, name) };
  }

  private async withContext<T>(fn: (ctx: WorkerContext) => Promise<T>): Promise<T> {
    const cfg = this.sup.config;
    if (!cfg) throw new ApiError(409, 'Finish the setup first: the config is not valid yet.');
    let ctx: WorkerContext;
    try {
      ctx = buildContext(cfg, this.sup.env(), this.sup.fetchImpl ? { fetchImpl: this.sup.fetchImpl } : {});
    } catch (err) {
      throw new ApiError(409, this.sup.redact((err as Error).message));
    }
    ctx.sends = () => this.sup.sendRuntime();
    try {
      return await fn(ctx);
    } finally {
      try {
        await closeMailStore(ctx.mail);
      } finally {
        ctx.store.close();
      }
    }
  }

  // ---------- status ----------

  status(requestHost: string | null): Record<string, unknown> {
    const sup = this.sup;
    const cfg = sup.config;
    let lastSyncAt: string | null = null;
    let queue = { queued: 0, running: 0, failed: 0 };
    const store = sup.openStore();
    if (store) {
      try {
        const run = store.listRuns(200).find((r) => r.kind === 'sync' && r.status !== 'running');
        lastSyncAt = run ? (run.finishedAt ?? run.startedAt) : null;
        const jobs = store.listJobs();
        queue = {
          queued: jobs.filter((j) => j.status === 'queued').length,
          running: jobs.filter((j) => j.status === 'running').length,
          failed: jobs.filter((j) => j.status === 'dead').length,
        };
      } finally {
        store.close();
      }
    }
    const lastProblem = [...sup.problems].reverse().find((p) => p.source === 'worker') ?? null;
    const endpoints = sup.agentEndpoints();
    const tokenNames = this.tokenNames();
    const errors = sup.validation && !sup.validation.ok ? sup.validation.errors.map((e) => sup.redact(e)) : [];
    return {
      version: VERSION,
      setupMode: cfg === null,
      configExists: sup.configState.exists,
      configErrors: errors,
      secretsAvailable: sup.secrets !== null,
      worker: {
        enabled: cfg?.worker.enabled ?? false,
        state: sup.workerState,
        reason: sup.redact(sup.workerReason),
        lastSyncAt,
        queue,
        lastError: lastProblem ? { at: lastProblem.at, message: lastProblem.message } : null,
      },
      mail: sup.mailCheck ? { ...sup.mailCheck, message: sup.redact(sup.mailCheck.message) } : null,
      ai: sup.aiCheck ? { ...sup.aiCheck, message: sup.redact(sup.aiCheck.message) } : null,
      agent: {
        state: sup.agentState,
        reason: sup.redact(sup.agentReason),
        mcpPort: endpoints.mcp?.port ?? cfg?.mcp.port ?? null,
        mcpPath: cfg?.mcp.path ?? '/mcp',
        apiPort: endpoints.api?.port ?? cfg?.api.port ?? null,
        loopbackOnly: (sup.agentBindHost() ?? cfg?.mcp.host ?? '127.0.0.1').match(/^(127\.0\.0\.1|::1|localhost)$/) !== null,
        requestHost,
        token: {
          names: tokenNames,
          saved: tokenNames.every((n) => sup.secrets?.has(n) ?? false),
          fromEnv: tokenNames.some((n) => isSetInEnv(sup.baseEnv, n)),
        },
      },
    };
  }

  // ---------- connections ----------

  connections(): Record<string, unknown> {
    const raw = this.currentRaw();
    const env = this.sup.env();
    const names = this.mailNames(raw);
    const keyName = this.aiKeyName(raw);
    return {
      configExists: this.sup.configState.exists,
      usesImap: isObj(raw.imap),
      mailBearer: names.bearer,
      mailUrl: str(raw.jmap?.baseUrl),
      username: names.bearer ? '' : (env[names.userEnv] ?? ''),
      usernameFromEnv: isSetInEnv(this.sup.baseEnv, names.userEnv),
      password: this.secretState(names.passEnv),
      aiBaseUrl: str(raw.ai?.baseUrl),
      aiModel: str(raw.ai?.model),
      aiFake: raw.ai?.provider === 'fake',
      aiKey: { ...this.secretState(keyName), notNeeded: keyName === null },
      ownerEmail: str(raw.autoDrafts?.from) || str(raw.briefing?.to),
      timezone: str(raw.timezone) || 'UTC',
      secretsAvailable: this.sup.secrets !== null,
      bulwark: {
        enabled: this.sup.config?.bulwark.enabled ?? false,
        url: this.sup.config?.bulwark.url ?? '',
        fromEnv: isSetInEnv(this.sup.baseEnv, BULWARK_URL_ENV),
      },
    };
  }

  async saveConnections(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const secrets = this.sup.secrets;
    if (!secrets) throw new ApiError(409, 'Saving passwords needs UNBURDENED_SECRET_KEY.');
    const raw = this.currentRaw();
    if (isObj(raw.imap)) throw new ApiError(409, 'This config uses an IMAP server; the dashboard only edits JMAP connections. Edit the config file instead.');
    const names = this.mailNames(raw);
    const keyNameBefore = this.aiKeyName(raw);
    const env = this.sup.env();
    const f = {
      mailUrl: str(body.mailUrl),
      username: str(body.username),
      password: typeof body.password === 'string' ? body.password : '',
      aiBaseUrl: str(body.aiBaseUrl),
      aiModel: str(body.aiModel),
      aiApiKey: typeof body.aiApiKey === 'string' ? body.aiApiKey.trim() : '',
      aiNoKey: body.aiNoKey === true,
      ownerEmail: str(body.ownerEmail),
      timezone: str(body.timezone) || 'UTC',
    };
    const fieldErrors: Record<string, string> = {};
    if (!f.mailUrl) fieldErrors.mailUrl = 'Enter the address of your mail server.';
    if (!f.username && !env[names.userEnv] && !names.bearer) fieldErrors.username = 'Enter your mailbox username.';
    if (!f.password && !this.secretState(names.passEnv).saved && !this.secretState(names.passEnv).fromEnv) fieldErrors.password = 'Enter the app password for your mailbox.';
    if (!f.aiBaseUrl && raw.ai?.provider !== 'fake') fieldErrors.aiBaseUrl = 'Enter the address of your AI server.';
    if (!f.aiModel && raw.ai?.provider !== 'fake') fieldErrors.aiModel = 'Enter the model name.';
    if (f.ownerEmail && !EMAIL_RE.test(f.ownerEmail)) fieldErrors.ownerEmail = 'Enter an email address like you@example.com.';
    const keyName = f.aiNoKey ? null : (keyNameBefore ?? 'UNBURDENED_API_KEY');
    if (keyName && !f.aiApiKey && !this.secretState(keyName).saved && !this.secretState(keyName).fromEnv && raw.ai?.provider !== 'fake') {
      fieldErrors.aiApiKey = 'Enter the API key, or tick “This AI server needs no key”.';
    }

    raw.jmap = { ...(isObj(raw.jmap) ? raw.jmap : {}), baseUrl: f.mailUrl };
    if (!names.bearer) raw.jmap.auth = { type: 'basic', userEnv: names.userEnv, passEnv: names.passEnv };
    const ai = isObj(raw.ai) ? raw.ai : {};
    raw.ai = ai.provider === 'fake' ? { ...ai } : { ...ai, provider: 'openai-compatible', baseUrl: f.aiBaseUrl, model: f.aiModel, apiKeyEnv: keyName };
    raw.timezone = f.timezone;
    if (f.ownerEmail) {
      raw.autoDrafts = isObj(raw.autoDrafts) ? { ...raw.autoDrafts, from: f.ownerEmail } : { enabled: false, from: f.ownerEmail };
    }

    const v = validateRawConfig(raw, this.sup.configPath, this.sup.env());
    const fieldFor: [RegExp, string][] = [
      [/^jmap\.baseUrl/, 'mailUrl'],
      [/^ai\.baseUrl/, 'aiBaseUrl'],
      [/^ai\.model/, 'aiModel'],
      [/^timezone/, 'timezone'],
      [/^autoDrafts\.from/, 'ownerEmail'],
    ];
    const general: string[] = [];
    if (!v.ok) {
      for (const e of v.errors) {
        const hit = fieldFor.find(([re]) => re.test(e));
        if (hit) fieldErrors[hit[1]] ??= e;
        else general.push(e);
      }
    }
    if (Object.keys(fieldErrors).length > 0 || general.length > 0) {
      throw new ApiError(400, 'Some fields need attention.', { fieldErrors, errors: general.map((e) => this.sup.redact(e)) });
    }

    const updates: Record<string, string> = {};
    if (f.username && !names.bearer) updates[names.userEnv] = f.username;
    if (f.password) updates[names.passEnv] = f.password;
    if (keyName && f.aiApiKey) updates[keyName] = f.aiApiKey;
    if (Object.keys(updates).length > 0) secrets.setMany(updates);
    writeConfigAtomic(this.sup.configPath, raw);
    await this.sup.reload();
    const overridden = Object.keys(updates).filter((n) => isSetInEnv(this.sup.baseEnv, n));
    return {
      ok: true,
      warnings: overridden.map((n) => `${n} is also set in the container environment; that value is used instead of the one you saved.`),
    };
  }

  async testMail(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const raw = this.currentRaw();
    const names = this.mailNames(raw);
    const env = this.sup.env();
    const baseUrl = str(body.mailUrl) || str(raw.jmap?.baseUrl);
    const username = str(body.username) || (env[names.userEnv] ?? '');
    const password = (typeof body.password === 'string' && body.password) || (env[names.passEnv] ?? '');
    const secrets = [password, ...this.sup.secretValues()];
    if (!baseUrl) return { ok: false, message: 'Enter the mail server address first.' };
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      return { ok: false, message: 'The mail server address is not a valid URL.' };
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
      return { ok: false, message: 'Use an http(s) address without a username or password in it.' };
    }
    if (!names.bearer && (!username || !password)) return { ok: false, message: 'Enter the username and app password first.' };
    const client = new JmapClient({
      baseUrl,
      auth: names.bearer ? { type: 'bearer', token: password } : { type: 'basic', username, password },
      timeoutMs: 15000,
      ...(this.sup.fetchImpl ? { fetchImpl: this.sup.fetchImpl } : {}),
    });
    let result: { ok: boolean; message: string };
    try {
      const session = await client.getSession(true);
      const primary = session.primaryAccounts?.['urn:ietf:params:jmap:mail'];
      const account = (primary && session.accounts?.[primary]?.name) || session.username || 'your account';
      result = { ok: true, message: `Connected. Mail account: ${account}.` };
    } catch (err) {
      const msg = (err as Error).message;
      const friendly = /HTTP 401|HTTP 403/.test(msg) ? 'The server refused the username or password.' : 'Could not reach the mail server.';
      result = { ok: false, message: `${friendly} (${msg})` };
    }
    result.message = this.redactWith(result.message, secrets);
    this.sup.mailCheck = { ...result, at: Date.now(), source: 'test' };
    return result;
  }

  async testAi(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const raw = this.currentRaw();
    const env = this.sup.env();
    if (raw.ai?.provider === 'fake' && !str(body.aiBaseUrl)) {
      const result = { ok: true, message: 'The fake test model is configured (no network call).' };
      this.sup.aiCheck = { ...result, at: Date.now(), source: 'test' };
      return result;
    }
    const baseUrl = str(body.aiBaseUrl) || str(raw.ai?.baseUrl);
    const model = str(body.aiModel) || str(raw.ai?.model);
    const keyName = body.aiNoKey === true ? null : this.aiKeyName(raw);
    const apiKey = (typeof body.aiApiKey === 'string' && body.aiApiKey.trim()) || (keyName ? (env[keyName] ?? '') : '');
    const secrets = [apiKey, ...this.sup.secretValues()];
    if (!baseUrl || !model) return { ok: false, message: 'Enter the AI server address and model first.' };
    let result: { ok: boolean; message: string };
    try {
      const provider = new OpenAiProvider({
        baseUrl,
        model,
        apiKey: apiKey || null,
        allowedBaseUrls: Array.isArray(raw.ai?.allowedBaseUrls) ? raw.ai.allowedBaseUrls : null,
        allowedModelPrefixes: Array.isArray(raw.ai?.allowedModelPrefixes) ? raw.ai.allowedModelPrefixes : null,
        timeoutMs: 30000,
        maxTokens: 16,
        responseFormat: false,
        ...(this.sup.fetchImpl ? { fetchImpl: this.sup.fetchImpl } : {}),
      });
      const placeholder = {
        id: 'connection-test', threadId: null, blobId: null, size: null, messageId: [], receivedAt: null, sentAt: null,
        from: [], to: [], cc: [], subject: '', preview: '', textBody: '', headers: {}, attachments: [], keywords: [], mailboxIds: [],
      };
      await provider.classify({ task: 'labels', email: placeholder as never, messages: [{ role: 'user', content: 'Reply with the single word OK.' }], allowedLabelIds: [] });
      result = { ok: true, message: `Connected. The model ${model} answered.` };
    } catch (err) {
      const msg = (err as Error).message;
      const friendly = /HTTP 401|HTTP 403/.test(msg) ? 'The AI server refused the API key.' : /HTTP 404/.test(msg) ? 'The AI server or model was not found.' : 'The AI test failed.';
      result = { ok: false, message: `${friendly} (${msg})` };
    }
    result.message = this.redactWith(result.message, secrets);
    this.sup.aiCheck = { ...result, at: Date.now(), source: 'test' };
    return result;
  }

  private redactWith(text: string, extra: string[]): string {
    return this.sup.redact(extra.reduce((t, s) => (s && s.length >= 4 ? t.split(s).join('[hidden]') : t), text));
  }

  // ---------- sorting + AI features ----------

  settings(): Record<string, unknown> {
    const raw = this.currentRaw();
    const sections: Record<string, unknown> = {};
    for (const key of EDITABLE_SECTIONS) if (raw[key] !== undefined) sections[key] = raw[key];
    if (isObj(sections.worker)) sections.worker = { enabled: sections.worker.enabled === true };
    const v = this.sup.validation;
    return {
      configExists: this.sup.configState.exists,
      valid: v?.ok === true,
      errors: v && !v.ok ? v.errors.map((e) => this.sup.redact(e)) : [],
      sections,
      ownerEmail: str(raw.autoDrafts?.from) || str(raw.briefing?.to),
    };
  }

  async saveSettings(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const incoming = body.sections;
    if (!isObj(incoming)) throw new ApiError(400, 'Send {"sections": {...}}.');
    const raw = this.currentRaw();
    for (const [key, value] of Object.entries(incoming)) {
      if (!(EDITABLE_SECTIONS as readonly string[]).includes(key)) throw new ApiError(400, `The section "${key}" cannot be changed here.`);
      if (key === 'rules') {
        if (!Array.isArray(value)) throw new ApiError(400, 'rules must be a list.');
        raw.rules = value;
      } else if (key === 'timezone') {
        raw.timezone = value;
      } else if (key === 'worker') {
        if (!isObj(value) || typeof value.enabled !== 'boolean') throw new ApiError(400, 'worker must be {"enabled": true|false}.');
        raw.worker = { ...(isObj(raw.worker) ? raw.worker : {}), enabled: value.enabled };
      } else {
        if (!isObj(value)) throw new ApiError(400, `${key} must be an object.`);
        raw[key] = { ...(isObj(raw[key]) ? raw[key] : {}), ...value };
      }
    }
    const v = validateRawConfig(raw, this.sup.configPath, this.sup.env());
    if (!v.ok) {
      const setup = !this.sup.configState.exists || !str(raw.jmap?.baseUrl);
      throw new ApiError(400, setup ? 'Connect your mail server and AI on the Connections page first.' : 'The settings were not saved.', {
        errors: v.errors.map((e) => this.sup.redact(e)),
      });
    }
    writeConfigAtomic(this.sup.configPath, raw);
    await this.sup.reload();
    return { ok: true };
  }

  // ---------- preview / activity / undo ----------

  async preview(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const n = typeof body.limit === 'number' && Number.isInteger(body.limit) ? body.limit : 20;
    if (n < 1 || n > PREVIEW_MAX) throw new ApiError(400, `Choose between 1 and ${PREVIEW_MAX} emails.`);
    if (this.previewRunning) throw new ApiError(409, 'A preview is already running.');
    this.previewRunning = true;
    try {
      const result = await this.withContext((ctx) => previewInbox(ctx, n));
      return {
        ...result,
        items: result.items.map((i) => ({ ...i, error: i.error ? this.sup.redact(i.error) : null })),
        nothingChanged: true,
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(502, this.sup.redact(`The preview failed: ${(err as Error).message}`));
    } finally {
      this.previewRunning = false;
    }
  }

  activity(): Record<string, unknown> {
    const cfg = this.sup.config;
    const problems = [...this.sup.problems].reverse().slice(0, 30);
    const store = this.sup.openStore();
    if (!cfg || !store) return { emails: [], runs: [], failedRuns: [], problems, setupMode: true };
    try {
      const view = buildActivity(store, cfg);
      return {
        ...view,
        emails: view.emails,
        runs: view.runs.map((r) => ({ ...r, error: r.error ? this.sup.redact(r.error) : null })),
        failedRuns: view.failedRuns.map((r) => ({ ...r, error: this.sup.redact(r.error) })),
        problems,
        setupMode: false,
      };
    } finally {
      store.close();
    }
  }

  async undo(runId: number): Promise<Record<string, unknown>> {
    // A workflow run is undone as a whole, so its held sends are cancelled too.
    const store = this.sup.openStore();
    let workflowRunId: number | null = null;
    if (store) {
      try {
        if (store.getRun(runId)?.kind === 'workflow') workflowRunId = workflowStoreFor(store).getRunByWorkerRun(runId)?.id ?? null;
      } finally {
        store.close();
      }
    }
    if (workflowRunId !== null) return this.undoWorkflowRun(workflowRunId);
    try {
      const res = await this.withContext((ctx) => undoRun(ctx, runId));
      return {
        ok: res.failed.length === 0,
        undoRunId: res.runId,
        undoOf: res.undoOf,
        restored: res.restored,
        alreadyUndone: res.alreadyUndone,
        skipped: res.skipped.map((s) => ({ emailId: s.emailId, reason: s.reason })),
        failed: res.failed.map((f) => ({ emailId: f.emailId, error: this.sup.redact(f.error) })),
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(409, this.sup.redact((err as Error).message));
    }
  }

  // ---------- workflows ----------

  private withWorkflows<T>(fn: (w: ReturnType<typeof workflowStoreFor>, cfg: NonNullable<Supervisor['config']>) => T): T {
    const cfg = this.sup.config;
    const store = this.sup.openStore();
    if (!cfg || !store) throw new ApiError(409, 'Finish the setup first: the config is not valid yet.');
    try {
      return fn(workflowStoreFor(store), cfg);
    } catch (err) {
      if (err instanceof WorkflowError) throw new ApiError(err.status, err.message);
      throw err;
    } finally {
      store.close();
    }
  }

  private workflowView(cfg: NonNullable<Supervisor['config']>, w: WorkflowRow): Record<string, unknown> {
    return { ...w, stepTexts: w.steps.map((s) => describeStep(cfg, s)) };
  }

  workflows(): Record<string, unknown> {
    return this.withWorkflows((w, cfg) => ({
      workflows: w.list().map((x) => this.workflowView(cfg, x)),
      runs: w.listRuns(50).map((r) => ({ ...r, error: r.error ? this.sup.redact(r.error) : null })),
      options: {
        stepTypes: STEP_TYPES,
        labels: [...cfg.labelIndex.defs.values()].map((d) => ({ id: d.id, name: d.name })),
        rules: cfg.rules.map((r) => ({ id: r.id, note: r.note ?? '' })),
        snooze: { enabled: cfg.snooze.enabled, options: cfg.snooze.options.map((o) => ({ id: o.id, name: o.name })) },
        sending: this.sup.sendRuntime() !== null,
        undoSendSeconds: cfg.agent.undoSendSeconds,
        workerRunning: this.sup.workerRunning,
        dryRunMax: DRY_RUN_MAX,
      },
    }));
  }

  saveWorkflow(id: number | null, body: Record<string, unknown>): Record<string, unknown> {
    return this.withWorkflows((w, cfg) => {
      const input = validateWorkflow(cfg, body);
      const row = id === null ? w.insert(input, Date.now()) : w.update(id, input, Date.now());
      if (!row) throw new ApiError(404, 'This workflow was not found.');
      return { workflow: this.workflowView(cfg, row) };
    });
  }

  setWorkflowFlag(id: number, flag: 'approved' | 'enabled', body: Record<string, unknown>): Record<string, unknown> {
    if (typeof body[flag] !== 'boolean') throw new ApiError(400, `Send ${flag}: true or false.`);
    return this.withWorkflows((w, cfg) => {
      const row = flag === 'approved' ? w.setApproved(id, body[flag] as boolean, Date.now()) : w.setEnabled(id, body[flag] as boolean, Date.now());
      if (!row) throw new ApiError(404, 'This workflow was not found.');
      return { workflow: this.workflowView(cfg, row) };
    });
  }

  deleteWorkflow(id: number): Record<string, unknown> {
    return this.withWorkflows((w) => {
      if (!w.delete(id)) throw new ApiError(404, 'This workflow was not found.');
      return { ok: true };
    });
  }

  async dryRunWorkflow(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cfg = this.sup.config;
    if (!cfg) throw new ApiError(409, 'Finish the setup first: the config is not valid yet.');
    const n = typeof body.limit === 'number' && Number.isInteger(body.limit) ? body.limit : 20;
    if (n < 1 || n > DRY_RUN_MAX) throw new ApiError(400, `Choose between 1 and ${DRY_RUN_MAX} emails.`);
    let input;
    try {
      input = validateWorkflow(cfg, body.workflow);
    } catch (err) {
      if (err instanceof WorkflowError) throw new ApiError(err.status, err.message);
      throw err;
    }
    const id = typeof body.id === 'number' && Number.isInteger(body.id) ? body.id : undefined;
    const approved = id !== undefined ? this.withWorkflows((w) => w.get(id)?.approved ?? false) : false;
    try {
      return { ...(await this.withContext((ctx) => dryRunWorkflow(ctx, { ...input, ...(id !== undefined ? { id } : {}), approved }, n))), nothingChanged: true };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(502, this.sup.redact(`The dry run failed: ${(err as Error).message}`));
    }
  }

  async undoWorkflowRun(workflowRunId: number): Promise<Record<string, unknown>> {
    try {
      const res = await this.withContext((ctx) => undoWorkflowRun(ctx, workflowRunId));
      return {
        ok: (res.undo?.failed.length ?? 0) === 0,
        workflowRunId: res.workflowRunId,
        cancelledSends: res.cancelledSends,
        alreadySent: res.alreadySent,
        cancelledSnoozes: res.cancelledSnoozes,
        restored: res.restored,
        notes: res.notes.map((n) => this.sup.redact(n)),
        skipped: (res.undo?.skipped ?? []).map((s) => ({ emailId: s.emailId, reason: s.reason })),
        failed: (res.undo?.failed ?? []).map((f) => ({ emailId: f.emailId, error: this.sup.redact(f.error) })),
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof WorkflowError) throw new ApiError(err.status, err.message);
      throw new ApiError(409, this.sup.redact((err as Error).message));
    }
  }

  // ---------- agent token ----------

  async createAgentToken(): Promise<Record<string, unknown>> {
    const secrets = this.sup.secrets;
    if (!secrets) throw new ApiError(409, 'Saving the token needs UNBURDENED_SECRET_KEY.');
    const names = this.tokenNames();
    const inEnv = names.filter((n) => isSetInEnv(this.sup.baseEnv, n));
    if (inEnv.length > 0) throw new ApiError(409, `${inEnv.join(', ')} is set in the container environment. Change or remove it there.`);
    const token = randomBytes(32).toString('base64url');
    secrets.setMany(Object.fromEntries(names.map((n) => [n, token])));
    await this.sup.reload('agent');
    return { token, names };
  }
}

