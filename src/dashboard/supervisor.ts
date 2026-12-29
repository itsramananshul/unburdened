// Runs the agent API, the MCP server and the background worker inside the `serve` process and
// restarts them in-process when the dashboard saves a new config or secret. Without a valid
// config (setup mode) nothing but the dashboard runs; each part starts as soon as it can.
//
// Log lines go to `log` (stderr in the CLI). They never contain secret values: the worker and
// agent only log env variable names, and every line kept for the dashboard is also redacted.

import { configWarnings, type AppConfig, type EnvMap } from '../config.ts';
import { closeMailStore } from '../backends/index.ts';
import { createRuntimeFromConfig, type AgentRuntime } from '../agent/runtime.ts';
import { AgentProviderError } from '../agent/errors.ts';
import type { AgentModelProvider } from '../agent/provider.ts';
import { InboxService } from '../inbox/service.ts';
import { resolveApiToken } from '../api/auth.ts';
import { startApiServer } from '../api/server.ts';
import { startMcpHttpServer } from '../mcp/http.ts';
import { Store } from '../store/store.ts';
import type { WorkerContext } from '../worker/context.ts';
import { startWorker, type WorkerHandle } from '../worker/run-forever.ts';
import { buildContext } from '../worker/setup.ts';
import { readRawConfig, validateRawConfig, type RawConfigState, type Validation } from './config-file.ts';
import { mergeSecretsIntoEnv, redact, type SecretStore } from './secrets.ts';

export type PartState = 'running' | 'off' | 'waiting' | 'error';

export interface LoggedProblem {
  at: number;
  source: 'worker' | 'agent' | 'setup';
  message: string;
}

export interface ConnectionCheck {
  ok: boolean;
  message: string;
  at: number;
  source: 'test' | 'worker';
}

export interface SupervisorOptions {
  configPath: string;
  /** The real process environment (container env). Its values win over saved secrets. */
  baseEnv: EnvMap;
  secrets: SecretStore | null;
  log: (line: string) => void;
  /** Receives one line per server URL, like `serve` prints them. */
  announce?: (url: string) => void;
  fetchImpl?: typeof fetch;
  /** Bind address for the agent API and MCP server (UNBURDENED_AGENT_HOST); null keeps the config's. */
  agentHost?: string | null;
  /** Tests only: clock, timers and private-host unsubscribe for the shared runtime. */
  runtimeOptions?: { now?: () => number; timers?: boolean; allowPrivateUnsubscribeHosts?: boolean };
  /** Tests only: the inbox's push watcher and poll timer (default on). */
  inboxWatch?: boolean;
}

/** Used when no AI provider is configured: mail features work, AI requests fail clearly. */
const NO_AI_PROVIDER: AgentModelProvider = {
  name: 'none',
  model: 'none',
  async chat() {
    throw new AgentProviderError('No AI provider is configured', { code: 'invalid' });
  },
};

interface AgentPart {
  runtime: AgentRuntime;
  /** False when the runtime is the shared one owned by the mail part. */
  ownsRuntime: boolean;
  servers: { kind: 'api' | 'mcp'; url: string; port: number; close: () => Promise<void> }[];
}

/**
 * One AgentRuntime shared by the inbox, the agent API and the MCP server, so there is exactly
 * one undo-send queue per database (two runtimes on one database could send a message twice).
 */
interface MailPart {
  runtime: AgentRuntime;
  inbox: InboxService;
  /** The runtime has no AI provider; the agent servers then build their own (and report why it fails). */
  noAi: boolean;
}

interface WorkerPart {
  ctx: WorkerContext;
  handle: WorkerHandle;
}

const MAX_PROBLEMS = 100;

export class Supervisor {
  readonly configPath: string;
  readonly baseEnv: EnvMap;
  readonly secrets: SecretStore | null;
  private readonly opts: SupervisorOptions;
  private queue: Promise<void> = Promise.resolve();
  private agent: AgentPart | null = null;
  private worker: WorkerPart | null = null;
  private mail: MailPart | null = null;
  private stopped = false;

  configState: RawConfigState = { exists: false, raw: null, readError: null };
  validation: Validation | null = null;
  agentState: PartState = 'off';
  agentReason = '';
  workerState: PartState = 'off';
  workerReason = '';
  problems: LoggedProblem[] = [];
  mailCheck: ConnectionCheck | null = null;
  aiCheck: ConnectionCheck | null = null;
  inboxState: PartState = 'off';
  inboxReason = 'The inbox starts once the mail connection is set up.';

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
    this.configPath = opts.configPath;
    this.baseEnv = opts.baseEnv;
    this.secrets = opts.secrets;
  }

  /** Environment the program runs with: saved secrets plus the real env (which wins). */
  env(): EnvMap {
    return mergeSecretsIntoEnv(this.baseEnv, this.secrets);
  }

  /** The valid config, or null in setup mode. */
  get config(): AppConfig | null {
    return this.validation?.ok ? this.validation.config : null;
  }

  get fetchImpl(): typeof fetch | undefined {
    return this.opts.fetchImpl;
  }

  /** Every value that must never be shown: saved secrets plus the env values the config names. */
  secretValues(): string[] {
    const env = this.env();
    const names = new Set<string>(['UNBURDENED_ADMIN_PASSWORD', 'UNBURDENED_SECRET_KEY', ...(this.secrets?.names() ?? [])]);
    const cfg = this.config;
    if (cfg) {
      if (cfg.jmap.auth.type === 'basic') names.add(cfg.jmap.auth.passEnv);
      else names.add(cfg.jmap.auth.tokenEnv);
      if (cfg.ai.apiKeyEnv) names.add(cfg.ai.apiKeyEnv);
      names.add(cfg.api.tokenEnv);
      names.add(cfg.mcp.tokenEnv);
      names.add(cfg.webhook.secretEnv);
    }
    const values: string[] = [];
    for (const n of names) {
      const v = env[n];
      if (typeof v === 'string' && v.length > 0) values.push(v);
    }
    return values;
  }

  redact(text: string): string {
    return redact(text, this.secretValues());
  }

  recordProblem(source: LoggedProblem['source'], message: string): void {
    this.problems.push({ at: Date.now(), source, message: this.redact(message) });
    if (this.problems.length > MAX_PROBLEMS) this.problems.splice(0, this.problems.length - MAX_PROBLEMS);
  }

  /** The running inbox service, or null (see inboxReason). */
  get inbox(): InboxService | null {
    return this.mail?.inbox ?? null;
  }

  /** The shared runtime's send queue (undo window, audit), or null when the mail part is not running. */
  sendRuntime(): AgentRuntime | null {
    return this.mail?.runtime ?? null;
  }

  get workerRunning(): boolean {
    return this.workerState === 'running';
  }

  /** Open the worker database for a read or a dashboard action; null in setup mode. */
  openStore(): Store | null {
    const cfg = this.config;
    return cfg ? new Store(cfg.worker.dbPath) : null;
  }

  start(): Promise<void> {
    return this.enqueue(() => this.startAll());
  }

  /** Re-read the config file and restart what depends on it ('agent' restarts only the agent servers). */
  reload(scope: 'all' | 'agent' = 'all'): Promise<void> {
    return this.enqueue(async () => {
      if (scope === 'agent') {
        await this.stopAgent();
        await this.stopMail();
        this.loadConfig();
        await this.startMail();
        await this.startAgent();
        return;
      }
      await this.stopAll();
      await this.startAll();
    });
  }

  stop(): Promise<void> {
    this.stopped = true;
    return this.enqueue(() => this.stopAll());
  }

  /** Ports of the running agent servers (for showing the MCP address). */
  agentEndpoints(): { api: { url: string; port: number } | null; mcp: { url: string; port: number } | null } {
    const find = (kind: 'api' | 'mcp') => {
      const s = this.agent?.servers.find((x) => x.kind === kind);
      return s ? { url: s.url, port: s.port } : null;
    };
    return { api: find('api'), mcp: find('mcp') };
  }

  agentBindHost(): string | null {
    return this.opts.agentHost ?? null;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private loadConfig(): void {
    this.configState = readRawConfig(this.configPath);
    if (this.configState.raw) this.validation = validateRawConfig(this.configState.raw, this.configPath, this.env());
    else this.validation = this.configState.readError ? { ok: false, errors: [this.configState.readError] } : null;
    if (this.validation?.ok) {
      for (const w of configWarnings(this.validation.config)) this.opts.log(`warning: ${this.redact(w)}\n`);
    }
  }

  private async startAll(): Promise<void> {
    if (this.stopped) return;
    this.loadConfig();
    const cfg = this.config;
    if (!cfg) {
      const why = !this.configState.exists ? 'there is no config file yet' : 'the config file has errors';
      this.agentState = 'waiting';
      this.agentReason = `Waiting for setup: ${why}.`;
      this.workerState = 'waiting';
      this.workerReason = this.agentReason;
      this.inboxState = 'waiting';
      this.inboxReason = this.agentReason;
      this.opts.log(`setup mode: ${why}; the agent and worker start once the config is valid\n`);
      return;
    }
    await this.startMail();
    await this.startAgent();
    await this.startWorker();
  }

  private runtimeOpts(): { now?: () => number; timers?: boolean; allowPrivateUnsubscribeHosts?: boolean; fetchImpl?: typeof fetch } {
    return { ...(this.opts.runtimeOptions ?? {}), ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}) };
  }

  private async startMail(): Promise<void> {
    const cfg = this.config;
    if (!cfg || this.stopped) return;
    if (cfg.imap) {
      this.inboxState = 'off';
      this.inboxReason = 'The inbox needs a JMAP mail server; this config uses IMAP.';
      return;
    }
    const env = this.env();
    let runtime: AgentRuntime | null = null;
    let noAi = false;
    try {
      try {
        runtime = createRuntimeFromConfig(cfg, { env, ...this.runtimeOpts() });
      } catch (err) {
        // Without a working AI setting the inbox still works; only AI requests fail.
        if (!(err instanceof AgentProviderError)) throw err;
        runtime = createRuntimeFromConfig(cfg, { env, ...this.runtimeOpts(), provider: NO_AI_PROVIDER });
        noAi = true;
      }
      const inbox = new InboxService({
        config: cfg,
        env,
        runtime,
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        ...(this.opts.runtimeOptions?.now ? { now: this.opts.runtimeOptions.now } : {}),
        log: (line) => this.opts.log(this.redact(line)),
        watch: this.opts.inboxWatch !== false,
        workerRunning: () => this.workerRunning,
      });
      this.mail = { runtime, inbox, noAi };
      this.inboxState = 'running';
      this.inboxReason = '';
    } catch (err) {
      if (runtime) await closeRuntime(runtime);
      const message = this.redact((err as Error).message);
      this.inboxState = 'waiting';
      this.inboxReason = `The inbox could not start: ${message}`;
      this.opts.log(`inbox: not started: ${message}\n`);
    }
  }

  private async stopMail(): Promise<void> {
    const part = this.mail;
    this.mail = null;
    if (!part) return;
    try {
      part.inbox.close();
    } finally {
      await closeRuntime(part.runtime);
    }
    this.inboxState = 'off';
  }

  private async startAgent(): Promise<void> {
    const cfg = this.config;
    if (!cfg || this.stopped) return;
    if (cfg.imap) {
      this.agentState = 'off';
      this.agentReason = 'The agent needs a JMAP mail server; this config uses IMAP.';
      return;
    }
    const env = this.env();
    let runtime: AgentRuntime | null = null;
    const shared = this.mail && !this.mail.noAi ? this.mail.runtime : null;
    const ownsRuntime = shared === null;
    const servers: AgentPart['servers'] = [];
    try {
      const apiToken = resolveApiToken(cfg.api.tokenEnv, env);
      const mcpToken = resolveApiToken(cfg.mcp.tokenEnv, env);
      runtime = shared ?? createRuntimeFromConfig(cfg, { env, ...this.runtimeOpts() });
      const host = (fallback: string) => this.opts.agentHost ?? fallback;
      const api = await startApiServer({ runtime, token: apiToken, host: host(cfg.api.host), port: cfg.api.port, maxBodyBytes: cfg.api.maxBodyBytes });
      servers.push({ kind: 'api', url: api.url, port: api.port, close: () => api.close() });
      const mcp = await startMcpHttpServer({
        runtime,
        token: mcpToken,
        host: host(cfg.mcp.host),
        port: cfg.mcp.port,
        path: cfg.mcp.path,
        maxBodyBytes: cfg.mcp.maxBodyBytes,
      });
      servers.push({ kind: 'mcp', url: mcp.url, port: mcp.port, close: () => mcp.close() });
      this.agent = { runtime, ownsRuntime, servers };
      this.agentState = 'running';
      this.agentReason = '';
      for (const s of servers) this.opts.announce?.(s.url);
    } catch (err) {
      await Promise.all(servers.map((s) => s.close().catch(() => undefined)));
      if (runtime && ownsRuntime) await closeRuntime(runtime);
      const message = this.redact((err as Error).message);
      const missingToken = /AGENT_TOKEN|tokenEnv|is not set \(API bearer token\)/.test(message) && /is not set/.test(message);
      this.agentState = missingToken ? 'waiting' : 'error';
      this.agentReason = missingToken ? `${message}. Create an agent token on the Status page.` : message;
      this.opts.log(`agent: not started: ${message}\n`);
      if (!missingToken) this.recordProblem('agent', `agent could not start: ${message}`);
    }
  }

  private async startWorker(): Promise<void> {
    const cfg = this.config;
    if (!cfg || this.stopped) return;
    if (!cfg.worker.enabled) {
      this.workerState = 'off';
      this.workerReason = 'The worker is switched off (AI features page).';
      return;
    }
    let ctx: WorkerContext;
    try {
      ctx = buildContext(cfg, this.env(), {
        ...(this.opts.fetchImpl ? { fetchImpl: this.opts.fetchImpl } : {}),
        onWarn: (m) => this.opts.log(`warning: ${this.redact(m)}\n`),
      });
    } catch (err) {
      const message = this.redact((err as Error).message);
      this.workerState = 'waiting';
      this.workerReason = message;
      this.opts.log(`worker: not started: ${message}\n`);
      this.recordProblem('worker', `worker could not start: ${message}`);
      return;
    }
    // Approved workflow forwards and replies use the shared runtime's held-send queue.
    ctx.sends = () => this.sendRuntime();
    const handle = startWorker(ctx, { onLog: (m) => this.onWorkerLog(m) });
    const part: WorkerPart = { ctx, handle };
    this.worker = part;
    this.workerState = 'running';
    this.workerReason = '';
    void handle.done.then(() => {
      if (this.worker === part && !this.stopped) {
        this.workerState = 'error';
        this.workerReason = 'The worker stopped unexpectedly; save the settings again or restart the container.';
        this.recordProblem('worker', this.workerReason);
      }
    });
  }

  private onWorkerLog(message: string): void {
    const line = this.redact(message);
    this.opts.log(`[${new Date().toISOString()}] worker: ${line}\n`);
    if (/^push: connected/.test(line)) this.mailCheck = { ok: true, message: 'Push connection to the mail server is up.', at: Date.now(), source: 'worker' };
    else if (/^push: disconnected/.test(line)) this.mailCheck = { ok: false, message: line, at: Date.now(), source: 'worker' };
    if (/AI request failed|AI response/.test(line)) this.aiCheck = { ok: false, message: line, at: Date.now(), source: 'worker' };
    if (/error|failed|disconnected \(/i.test(line)) this.recordProblem('worker', line);
  }

  private async stopAgent(): Promise<void> {
    const part = this.agent;
    this.agent = null;
    if (!part) return;
    await Promise.all(part.servers.map((s) => s.close().catch(() => undefined)));
    if (part.ownsRuntime) await closeRuntime(part.runtime);
    this.agentState = 'off';
  }

  private async stopWorker(): Promise<void> {
    const part = this.worker;
    this.worker = null;
    if (!part) return;
    await part.handle.stop().catch(() => undefined);
    try {
      await closeMailStore(part.ctx.mail);
    } finally {
      part.ctx.store.close();
    }
    this.workerState = 'off';
  }

  private async stopAll(): Promise<void> {
    await this.stopWorker();
    await this.stopAgent();
    await this.stopMail();
  }
}

async function closeRuntime(runtime: AgentRuntime): Promise<void> {
  try {
    runtime.close();
    runtime.store.close();
  } finally {
    await closeMailStore(runtime.mail).catch(() => undefined);
  }
}
