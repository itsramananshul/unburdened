// Command-line interface for the mail AI worker.
//
//   sync [--once]              run the worker (push + periodic reconcile) or one cycle
//   backfill [--dry-run] [--since <ISO>] [--limit <n>]
//   undo <run-id>              remove exactly what a run added or restore archived mail
//   runs [--limit <n>]         list runs
//   explain <email-id>         show why an email got its labels and priority
//   snoozes [--status <s>] [--limit <n>]
//   followups [--status <s>] [--limit <n>]
//   briefing --now [--dry-run] build today's daily briefing now (or preview it)
//   archive-rules              show what each auto-archive rule would archive
//   check-config               validate config and report which env vars are set
//   serve                      serve the agent HTTP API and MCP server from one process
//   agent-api                  serve the agent HTTP API
//   agent-mcp                  serve the agent MCP server over streamable HTTP
//
// The config file holds only names of environment variables; secret values are read
// from the process environment and never printed.

import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfigError,
  configWarnings,
  isEnvSet,
  loadConfigFile,
  requiredEnvVars,
  type AppConfig,
  type EnvMap,
} from './config.ts';
import { assertAllowedAiSettings } from './classify/provider.ts';
import { Store } from './store/store.ts';
import { runBackfill, type BackfillResult } from './worker/backfill.ts';
import { buildContext } from './worker/setup.ts';
import { explainEmail } from './worker/explain.ts';
import { startWorker } from './worker/run-forever.ts';
import { SyncEngine } from './worker/sync.ts';
import { undoRun } from './worker/undo.ts';
import { runBriefing } from './worker/briefing.ts';
import { hasArchiveCorrection, labelKeyword, priorityKeyword } from './worker/autopilot-util.ts';
import type { SnoozeStatus, FollowUpStatus } from './store/store.ts';
import type { WorkerContext } from './worker/context.ts';
import { closeMailStore } from './backends/index.ts';
import { createRuntimeFromConfig } from './agent/runtime.ts';
import { resolveApiToken } from './api/auth.ts';
import { startApiServer } from './api/server.ts';
import { startMcpHttpServer } from './mcp/http.ts';
import { isBindHost } from './dashboard/config.ts';
import { SECRETS_FILE_NAME, SecretStore, SecretStoreError, mergeSecretsIntoEnv } from './dashboard/secrets.ts';
import { serveWithDashboard } from './dashboard/serve.ts';

export const USAGE = `unburdened - background AI mail labeler and inbox autopilot for JMAP mailboxes

Usage:
  unburdened sync [--once]                    Run the worker (push + periodic reconcile); --once runs a single cycle
  unburdened backfill [--dry-run] [--since <ISO date>] [--limit <n>]
                                           Classify older mail in batches; --dry-run only writes a report
  unburdened undo <run-id>                    Remove exactly the keywords and mailbox memberships a run added, restore
                                           auto-archived or filed mail to Inbox, or remove an automatic reply draft
  unburdened runs [--limit <n>]               List runs
  unburdened explain <email-id>               Show why an email got its labels and priority
  unburdened snoozes [--status <s>] [--limit <n>]
                                           List snoozed emails and their wake times
  unburdened followups [--status <s>] [--limit <n>]
                                           List follow-up reminders and their due times
  unburdened briefing --now [--dry-run]       Build today's daily briefing now; --dry-run only prints it
  unburdened archive-rules                    Show what each auto-archive rule would archive
  unburdened check-config                     Validate the config file and check which env vars are set
  unburdened serve                            Start the agent HTTP API and MCP server (JMAP only), plus the
                                           background worker when worker.enabled is true, and the web
                                           dashboard when UNBURDENED_ADMIN_PASSWORD and
                                           UNBURDENED_SECRET_KEY are set
  unburdened agent-api                        Serve the agent HTTP API until Ctrl+C (JMAP only)
  unburdened agent-mcp                        Serve the agent MCP server over HTTP until Ctrl+C (JMAP only)

Global options:
  --config <path>   Config file (default: $UNBURDENED_CONFIG, else <UNBURDENED_DATA_DIR>/config.json when
                    UNBURDENED_DATA_DIR is set, else ./unburdened.config.json)
  --help            Show this help

Secrets are read only from environment variables named in the config file, or from the encrypted
secrets file the dashboard saves in the data dir (UNBURDENED_SECRET_KEY); set variables win.`;

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: EnvMap;
  cwd?: string;
  fetchImpl?: typeof fetch;
  /** For `sync` without --once: resolves to stop the worker (in addition to SIGINT/SIGTERM). */
  stopSignal?: AbortSignal;
}

interface ParsedFlags {
  bool: Set<string>;
  values: Map<string, string>;
  positionals: string[];
  error?: string;
}

function parseFlags(args: string[], bools: string[] = [], valued: string[] = []): ParsedFlags {
  const bool = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h') {
      bool.add('help');
      continue;
    }
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (bools.includes(name)) {
      if (eq >= 0) return { bool, values, positionals, error: `--${name} does not take a value` };
      bool.add(name);
    } else if (valued.includes(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (v === undefined || v === '') return { bool, values, positionals, error: `--${name} requires a value` };
      values.set(name, v);
    } else {
      return { bool, values, positionals, error: `unknown option --${name}` };
    }
  }
  return { bool, values, positionals };
}

function loadValidated(configPath: string, io: CliIO): AppConfig {
  const config = loadConfigFile(configPath, { env: io.env });
  for (const w of configWarnings(config)) io.stderr(`warning: ${w}\n`);
  return config;
}

function openContext(config: AppConfig, io: CliIO): WorkerContext {
  return buildContext(config, io.env, { fetchImpl: io.fetchImpl, onWarn: (m) => io.stderr(`warning: ${m}\n`) });
}

async function closeContext(ctx: WorkerContext): Promise<void> {
  try {
    await closeMailStore(ctx.mail);
  } finally {
    ctx.store.close();
  }
}

function openStore(config: AppConfig): Store {
  return new Store(config.worker.dbPath);
}

// ---------- check-config ----------

function cmdCheckConfig(configPath: string, io: CliIO): number {
  const config = loadConfigFile(configPath, { env: io.env }); // ConfigError is handled by runCli
  let ok = true;
  for (const w of configWarnings(config)) io.stderr(`warning: ${w}\n`);
  io.stdout(`Config: ${config.configPath}\n`);
  if (config.imap) {
    const { host, port, security, auth, indexPath } = config.imap;
    const how = auth.type === 'basic' ? `basic auth, env ${auth.userEnv} + ${auth.passEnv}` : `bearer token, env ${auth.userEnv} + ${auth.tokenEnv}`;
    io.stdout(`  IMAP: ${host}${port === null ? '' : `:${port}`} (${security}, ${how}), index ${indexPath}\n`);
  } else {
    const auth = config.jmap.auth;
    io.stdout(
      `  JMAP: ${config.jmap.baseUrl} (${auth.type === 'basic' ? `basic auth, env ${auth.userEnv} + ${auth.passEnv}` : `bearer token, env ${auth.tokenEnv}`})\n`,
    );
  }
  if (config.ai.provider !== 'fake') {
    try {
      assertAllowedAiSettings(config.ai.baseUrl, config.ai.model, config.ai.allowedBaseUrls, config.ai.allowedModelPrefixes);
      const keyText = config.ai.apiKeyEnv === null ? 'no API key' : `key env ${config.ai.apiKeyEnv}`;
      io.stdout(`  AI: openai-compatible at ${config.ai.baseUrl}, model ${config.ai.model}, prompt version ${config.ai.promptVersion}, ${keyText}\n`);
    } catch (err) {
      io.stderr(`  AI: ${(err as Error).message}\n`);
      ok = false;
    }
  } else {
    io.stdout(`  AI: fake test provider (model ${config.ai.model}); no network calls, tests only\n`);
  }
  const defs = [...config.labelIndex.defs.values()];
  const cats = defs.filter((d) => d.kind === 'category').length;
  io.stdout(`  Labels: ${defs.length} (${cats} category, ${defs.length - cats} cross-cutting), rules: ${config.rules.length}\n`);
  if (config.apply.mirrorMailboxes) {
    const example = defs[0]?.mailboxPath.join('/') ?? `${config.apply.mailboxRoot}/...`;
    io.stdout(`  Mailboxes: labels are mirrored as real mailboxes under "${config.apply.mailboxRoot}" (e.g. ${example}) plus keywords "${config.labels.keywordPrefix}<label>"\n`);
  } else {
    io.stdout(`  Mailboxes: mirroring disabled; keywords "${config.labels.keywordPrefix}<label>" only\n`);
  }
  const pr = config.priority;
  io.stdout(
    pr.enabled
      ? `  Priority: enabled (min confidence ${pr.minConfidence}, rules: ${pr.rules.length}, important mailbox: ${pr.mailbox ? 'on' : 'off'}; keyword ${priorityKeyword(config, 'important')})\n`
      : '  Priority: disabled\n',
  );
  const aa = config.autoArchive;
  const approvedCount = aa.rules.filter((r) => r.approved).length;
  io.stdout(
    aa.enabled
      ? `  Auto-archive: enabled, rules: ${aa.rules.length} (${approvedCount} approved, ${aa.rules.length - approvedCount} log-only)\n`
      : `  Auto-archive: disabled, rules: ${aa.rules.length} (no rule will act)\n`,
  );
  const sn = config.snooze;
  io.stdout(
    sn.enabled
      ? `  Snooze: enabled, folder "${sn.parent}", options: ${sn.options.length}, timezone ${config.timezone}\n`
      : '  Snooze: disabled\n',
  );
  const fu = config.followUps;
  io.stdout(
    fu.enabled
      ? `  Follow-ups: enabled, ${fu.businessDays} business day(s), min confidence ${fu.minConfidence}, rules: ${fu.rules.length}\n`
      : '  Follow-ups: disabled\n',
  );
  io.stdout(
    config.briefing.enabled
      ? `  Briefing: enabled daily at ${config.briefing.time} (${config.timezone}), from ${config.briefing.from} to ${config.briefing.to}\n`
      : '  Briefing: disabled\n',
  );
  io.stdout(
    config.webhook.enabled
      ? `  Webhook: enabled, url ${config.webhook.url}, secret env ${config.webhook.secretEnv}\n`
      : '  Webhook: disabled\n',
  );
  const fi = config.filing;
  const fiApproved = fi.rules.filter((r) => r.approved).length;
  io.stdout(
    fi.enabled
      ? `  Filing: enabled, rules: ${fi.rules.length} (${fiApproved} approved, ${fi.rules.length - fiApproved} log-only)\n`
      : '  Filing: disabled\n',
  );
  io.stdout(config.summaries.enabled ? `  Summaries: enabled, up to ${config.summaries.maxChars} characters\n` : '  Summaries: disabled\n');
  io.stdout(
    config.reminders.enabled
      ? `  Reminders: enabled, label ${config.reminders.label}, after ${config.reminders.hours} hour(s) without a reply\n`
      : '  Reminders: disabled\n',
  );
  const ad = config.autoDrafts;
  io.stdout(
    ad.enabled
      ? `  Reply drafts: enabled, label ${ad.label}, from ${ad.from}${ad.senders.length > 0 ? `, senders: ${ad.senders.length}` : ''}${ad.labels.length > 0 ? `, labels: ${ad.labels.join(', ')}` : ''} (saved as drafts, never sent)\n`
      : '  Reply drafts: disabled\n',
  );
  io.stdout(config.worker.enabled ? '  Worker in serve: enabled\n' : '  Worker in serve: disabled (run `unburdened sync` separately)\n');
  for (const v of requiredEnvVars(config)) {
    const set = isEnvSet(io.env, v.name);
    io.stdout(`  Env ${v.name} (${v.purpose}): ${set ? 'set' : v.required ? 'MISSING' : 'not set'}\n`);
    if (!set && v.required) ok = false;
  }
  if (!ok) {
    io.stderr('Config check failed: fix the problems above.\n');
    return 1;
  }
  io.stdout('Config OK\n');
  return 0;
}

// ---------- sync ----------

function printSyncCycle(r: Awaited<ReturnType<SyncEngine['runCycle']>>, io: CliIO): void {
  io.stdout(`sync run ${r.runId} [${r.status}]${r.initialBaseline ? ' (initial baseline: existing mail mirrored, not labeled)' : ''}${r.reconciled ? ' (full reconcile used)' : ''}\n`);
  io.stdout(
    `  emails: ${r.emailsSeen} seen, ${r.created} new, ${r.updated} updated, ${r.destroyed} destroyed; corrections ${r.corrections}; content changes ${r.contentChanges}; enqueued ${r.enqueued}\n`,
  );
  io.stdout(
    `  jobs: ${r.drain.processed} processed, ${r.drain.applied} applied, ${r.drain.unchanged} unchanged, ${r.drain.failed} failed, ${r.drain.dead} dead${r.drain.gone ? `, ${r.drain.gone} gone` : ''}\n`,
  );
  const s = r.scheduler;
  if (s && (s.snoozesClaimed > 0 || s.followUpsClaimed > 0 || s.remindersClaimed > 0 || s.briefing !== null)) {
    const parts: string[] = [];
    if (s.snoozesClaimed > 0) parts.push(`snoozes returned ${s.snoozesReturned}, cancelled ${s.snoozesCancelled}, failed ${s.snoozesFailed} of ${s.snoozesClaimed}`);
    if (s.followUpsClaimed > 0) parts.push(`follow-ups notified ${s.followUpsNotified}, cancelled ${s.followUpsCancelled}, failed ${s.followUpsFailed} of ${s.followUpsClaimed}`);
    if (s.remindersClaimed > 0) parts.push(`reminders notified ${s.remindersNotified}, cancelled ${s.remindersCancelled}, failed ${s.remindersFailed} of ${s.remindersClaimed}`);
    if (s.briefing !== null) parts.push(`briefing ${s.briefing}`);
    io.stdout(`  autopilot: ${parts.join('; ')}\n`);
  }
  if (r.error) io.stderr(`  error: ${r.error}\n`);
}

async function cmdSync(configPath: string, args: string[], io: CliIO): Promise<number> {
  const flags = parseFlags(args, ['once']);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const config = loadValidated(configPath, io);
  const ctx = openContext(config, io);
  try {
    if (flags.bool.has('once')) {
      const engine = new SyncEngine(ctx);
      const r = await engine.runCycle();
      printSyncCycle(r, io);
      return r.status === 'done' ? 0 : 1;
    }
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    const onStop = () => stop.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    if (io.stopSignal) io.stopSignal.addEventListener('abort', onStop, { once: true });
    const handle = startWorker(ctx, {
      onLog: (m) => io.stdout(`[${new Date().toISOString()}] ${m}\n`),
    });
    const target = config.imap ? `imap://${config.imap.host}` : config.jmap.baseUrl;
    io.stdout(`worker started against ${target} (Ctrl+C to stop)\n`);
    await new Promise<void>((resolveWait) => {
      if (stop.signal.aborted) resolveWait();
      else stop.signal.addEventListener('abort', () => resolveWait(), { once: true });
    });
    io.stdout('stopping worker...\n');
    await handle.stop();
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (io.stopSignal) io.stopSignal.removeEventListener('abort', onStop);
    return 0;
  } finally {
    await closeContext(ctx);
  }
}

// ---------- backfill ----------

function formatTable(counts: Record<string, number>): string[] {
  const keys = Object.keys(counts).sort();
  const width = keys.reduce((w, k) => Math.max(w, k.length), 0);
  return keys.map((k) => `    ${k.padEnd(width)}  ${String(counts[k]).padStart(4)}`);
}

function printBackfill(res: BackfillResult, io: CliIO): void {
  const s = res.summary;
  if (s.dryRun && res.report) {
    io.stdout(`Backfill run ${res.runId} (dry run; nothing was changed on the server)\n`);
    io.stdout(`  matched ${s.totalMatched} emails, scanned ${s.emailsScanned}, already classified ${s.alreadyClassified}, pending jobs ${s.pendingJobs ?? 0}\n`);
    io.stdout(`  would change ${s.wouldChange ?? 0} emails; already labeled ${s.alreadyLabeled ?? 0}; no labels ${s.noLabels ?? 0}; errors ${s.errors ?? 0}\n`);
    const counts = res.report.labelCounts;
    if (Object.keys(counts).length > 0) {
      io.stdout('  Labels (emails that would get each label):\n');
      for (const line of formatTable(counts)) io.stdout(line + '\n');
      io.stdout('  Samples:\n');
      for (const label of Object.keys(res.report.samples).sort()) {
        io.stdout(`    ${label}:\n`);
        for (const sample of res.report.samples[label]) {
          const labs = sample.labels
            .map((l) => `${l.label} (${l.source}${l.ruleId ? ` rule ${l.ruleId}` : ''}${l.source === 'model' ? ` ${l.confidence}` : ''})`)
            .join(', ');
          io.stdout(`      - [${sample.emailId}] "${sample.subject}" from ${sample.from} -> ${labs}\n`);
        }
      }
    }
    if (res.report.errorList.length > 0) {
      io.stdout('  Errors:\n');
      for (const e of res.report.errorList) io.stdout(`    - [${e.emailId}] ${e.error}\n`);
    }
    io.stdout(`  Report: ${res.reportPath}\n`);
    return;
  }
  io.stdout(`Backfill run ${res.runId} [${res.status}]\n`);
  io.stdout(`  matched ${s.totalMatched} emails, scanned ${s.emailsScanned}, already classified ${s.alreadyClassified}, enqueued ${s.enqueued ?? 0}\n`);
  io.stdout(
    `  applied ${s.changesApplied ?? 0} change(s) to ${s.emailsChanged ?? 0} email(s); failed changes ${s.failedChanges ?? 0}; dead jobs ${s.deadJobs ?? 0}; still queued ${s.remainingQueued ?? 0}\n`,
  );
  const counts = s.labelCounts ?? {};
  if (Object.keys(counts).length > 0) {
    io.stdout('  Labels applied:\n');
    for (const line of formatTable(counts)) io.stdout(line + '\n');
  }
}

async function cmdBackfill(configPath: string, args: string[], io: CliIO): Promise<number> {
  const flags = parseFlags(args, ['dry-run'], ['since', 'limit']);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const limitRaw = flags.values.get('limit');
  let limit: number | null = null;
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) {
      io.stderr('error: --limit must be a positive integer\n');
      return 2;
    }
    limit = Number(limitRaw);
  }
  const config = loadValidated(configPath, io);
  const ctx = openContext(config, io);
  try {
    const res = await runBackfill(ctx, { dryRun: flags.bool.has('dry-run'), since: flags.values.get('since') ?? null, limit });
    printBackfill(res, io);
    return res.status === 'failed' ? 1 : 0;
  } finally {
    await closeContext(ctx);
  }
}

// ---------- undo ----------

async function cmdUndo(configPath: string, args: string[], io: CliIO): Promise<number> {
  const flags = parseFlags(args, [], []);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  const idRaw = flags.positionals[0];
  if (!idRaw || !/^\d+$/.test(idRaw) || flags.positionals.length > 1) {
    io.stderr('usage: unburdened undo <run-id>\n');
    return 2;
  }
  const config = loadValidated(configPath, io);
  const ctx: WorkerContext = openContext(config, io);
  try {
    const res = await undoRun(ctx, Number(idRaw));
    io.stdout(`Undo run ${res.runId} of run ${res.undoOf} [${res.status}]\n`);
    io.stdout(`  restored ${res.restored} email(s)${res.alreadyUndone > 0 ? `; ${res.alreadyUndone} change(s) were already undone earlier` : ''}\n`);
    for (const s of res.skipped) io.stdout(`  skipped ${s.emailId} (change #${s.changeId}): ${s.reason}${s.detail ? ` - ${s.detail}` : ''}\n`);
    for (const f of res.failed) io.stdout(`  failed ${f.emailId} (change #${f.changeId}): ${f.error}\n`);
    return res.failed.length > 0 ? 1 : 0;
  } finally {
    await closeContext(ctx);
  }
}

// ---------- runs / explain ----------

function cmdRuns(configPath: string, args: string[], io: CliIO): number {
  const flags = parseFlags(args, [], ['limit']);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  const limitRaw = flags.values.get('limit');
  let limit = 50;
  if (limitRaw !== undefined) {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1) {
      io.stderr('error: --limit must be a positive integer\n');
      return 2;
    }
    limit = Number(limitRaw);
  }
  const config = loadValidated(configPath, io);
  const store = openStore(config);
  try {
    const runs = store.listRuns(limit);
    if (runs.length === 0) {
      io.stdout('No runs recorded yet.\n');
      return 0;
    }
    for (const r of runs) {
      const flagsText = `${r.kind}${r.dryRun ? ' dry-run' : ''} [${r.status}]`;
      io.stdout(`#${r.id} ${flagsText} started ${r.startedAt}${r.finishedAt ? ` finished ${r.finishedAt}` : ''}\n`);
      if (r.reportPath) io.stdout(`    report: ${r.reportPath}\n`);
      if (r.summary) io.stdout(`    summary: ${JSON.stringify(r.summary)}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

function cmdExplain(configPath: string, args: string[], io: CliIO): number {
  const flags = parseFlags(args, [], []);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  const emailId = flags.positionals[0];
  if (!emailId || flags.positionals.length > 1) {
    io.stderr('usage: unburdened explain <email-id>\n');
    return 2;
  }
  const config = loadValidated(configPath, io);
  const store = openStore(config);
  try {
    io.stdout(explainEmail(store, config, emailId) + '\n');
    return 0;
  } finally {
    store.close();
  }
}

// ---------- snoozes / followups ----------

const SNOOZE_STATUSES: SnoozeStatus[] = ['pending', 'firing', 'returned', 'cancelled', 'gone'];
const FOLLOWUP_STATUSES: FollowUpStatus[] = ['pending', 'firing', 'notified', 'cancelled-reply', 'cancelled-optout', 'cancelled', 'gone'];

function parseLimit(flags: ParsedFlags, fallback: number): number | string {
  const raw = flags.values.get('limit');
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return '--limit must be a positive integer';
  return Number(raw);
}

function cmdSnoozes(configPath: string, args: string[], io: CliIO): number {
  const flags = parseFlags(args, [], ['status', 'limit']);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const statusRaw = flags.values.get('status');
  if (statusRaw !== undefined && !SNOOZE_STATUSES.includes(statusRaw as SnoozeStatus)) {
    io.stderr(`error: --status must be one of ${SNOOZE_STATUSES.join(', ')}\n`);
    return 2;
  }
  const limit = parseLimit(flags, 100);
  if (typeof limit === 'string') {
    io.stderr(`error: ${limit}\n`);
    return 2;
  }
  const config = loadValidated(configPath, io);
  const store = openStore(config);
  try {
    const rows = store.listSnoozes({ ...(statusRaw !== undefined ? { status: statusRaw as SnoozeStatus } : {}), limit });
    if (rows.length === 0) {
      io.stdout('No snoozes recorded.\n');
      return 0;
    }
    io.stdout(`Snoozes (${rows.length}):\n`);
    for (const s of rows) {
      io.stdout(
        `  #${s.id} ${s.status} email=${s.emailId} option=${s.optionId} wakeAt=${new Date(s.wakeAt).toISOString()} mailbox=${s.mailboxId}${s.subject ? ` subject="${s.subject.replace(/\s+/g, ' ').slice(0, 80)}"` : ''}\n`,
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

function cmdFollowups(configPath: string, args: string[], io: CliIO): number {
  const flags = parseFlags(args, [], ['status', 'limit']);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const statusRaw = flags.values.get('status');
  if (statusRaw !== undefined && !FOLLOWUP_STATUSES.includes(statusRaw as FollowUpStatus)) {
    io.stderr(`error: --status must be one of ${FOLLOWUP_STATUSES.join(', ')}\n`);
    return 2;
  }
  const limit = parseLimit(flags, 100);
  if (typeof limit === 'string') {
    io.stderr(`error: ${limit}\n`);
    return 2;
  }
  const config = loadValidated(configPath, io);
  const store = openStore(config);
  try {
    const rows = store.listFollowUps({ ...(statusRaw !== undefined ? { status: statusRaw as FollowUpStatus } : {}), limit });
    if (rows.length === 0) {
      io.stdout('No follow-ups recorded.\n');
      return 0;
    }
    io.stdout(`Follow-ups (${rows.length}):\n`);
    for (const f of rows) {
      const bits = [
        `#${f.id}`,
        f.status,
        `email=${f.emailId}`,
        `dueAt=${new Date(f.dueAt).toISOString()}`,
        `asks=${f.asks ? 'yes' : 'no'}`,
        ...(f.confidence !== null ? [`confidence=${f.confidence}`] : []),
        ...(f.toText ? [`to=${f.toText}`] : []),
        ...(f.subject ? [`subject="${f.subject.replace(/\s+/g, ' ').slice(0, 80)}"`] : []),
        ...(f.reason ? [`reason="${f.reason.replace(/\s+/g, ' ').slice(0, 120)}"`] : []),
      ];
      io.stdout(`  ${bits.join(' ')}\n`);
    }
    return 0;
  } finally {
    store.close();
  }
}

// ---------- briefing ----------

async function cmdBriefing(configPath: string, args: string[], io: CliIO): Promise<number> {
  const flags = parseFlags(args, ['now', 'dry-run'], []);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (!flags.bool.has('now') || flags.positionals.length > 0) {
    io.stderr('usage: unburdened briefing --now [--dry-run]\n');
    return 2;
  }
  const config = loadValidated(configPath, io);
  const ctx = openContext(config, io);
  try {
    const res = await runBriefing(ctx, { dryRun: flags.bool.has('dry-run') });
    if (res.status === 'skipped') {
      io.stdout(`Briefing skipped for ${res.localDate}: ${res.error ?? 'disabled in config'}.\n`);
      return 0;
    }
    if (res.status === 'failed') {
      io.stderr(`Briefing failed for ${res.localDate}: ${res.error ?? 'unknown error'}\n`);
      return 1;
    }
    if (res.status === 'dry-run') {
      io.stdout(`Briefing for ${res.localDate} (dry run; nothing was created)\n`);
      io.stdout(`Subject: ${res.subject ?? ''}\n`);
      io.stdout('\n' + (res.content ?? ''));
      return 0;
    }
    io.stdout(`Briefing for ${res.localDate} [${res.status}]\n`);
    if (res.emailId) io.stdout(`  email: ${res.emailId}\n`);
    if (res.subject) io.stdout(`  subject: ${res.subject}\n`);
    return 0;
  } finally {
    await closeContext(ctx);
  }
}

// ---------- archive-rules ----------

function cmdArchiveRules(configPath: string, args: string[], io: CliIO): number {
  const flags = parseFlags(args, [], []);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const config = loadValidated(configPath, io);
  const store = openStore(config);
  try {
    const aa = config.autoArchive;
    if (aa.rules.length === 0) {
      io.stdout('No auto-archive rules configured.\n');
      return 0;
    }
    io.stdout(`Auto-archive: ${aa.enabled ? 'enabled' : 'disabled in config (no rule will act)'}\n`);
    const mailboxes = store.listMailboxes();
    const inbox = mailboxes.find((m) => m.role === 'inbox') ?? null;
    const inboxId = inbox ? inbox.id : null;
    const mirrors = store.listMirrors(1000000);
    const importantKw = priorityKeyword(config, 'important');
    for (const rule of aa.rules) {
      io.stdout(`\nRule "${rule.id}" [${rule.approved ? 'APPROVED' : 'NOT APPROVED - logs only'}]`);
      if (rule.labels.length > 0) io.stdout(` labels=${rule.labels.join(', ')}`);
      if (rule.rules.length > 0) io.stdout(` rules=${rule.rules.join(', ')}`);
      if (rule.note) io.stdout(` note="${rule.note.replace(/\s+/g, ' ')}"`);
      io.stdout('\n');
      const matched: { m: (typeof mirrors)[number]; via: string[] }[] = [];
      const skipped: { m: (typeof mirrors)[number]; reason: string }[] = [];
      for (const m of mirrors) {
        const decision = store.getDecision(m.emailId);
        const decisionRuleIds = decision && Array.isArray(decision.payload.ruleMatches)
          ? (decision.payload.ruleMatches as { ruleId?: string }[]).map((r) => r.ruleId).filter((r): r is string => typeof r === 'string')
          : [];
        const via: string[] = [];
        for (const label of rule.labels) {
          if (m.keywords.includes(labelKeyword(config, label))) via.push(`label ${label}`);
        }
        for (const id of rule.rules) {
          if (decisionRuleIds.includes(id)) via.push(`rule ${id}`);
        }
        if (via.length === 0) continue;
        const priority = store.getPriority(m.emailId);
        if (priority?.priority === 'important' || m.keywords.includes(importantKw)) {
          skipped.push({ m, reason: 'important' });
          continue;
        }
        if (hasArchiveCorrection(store, m.emailId)) {
          skipped.push({ m, reason: 'moved back to Inbox by user after auto-archive' });
          continue;
        }
        if (inboxId !== null && !m.mailboxIds.includes(inboxId)) {
          skipped.push({ m, reason: 'not in Inbox' });
          continue;
        }
        matched.push({ m, via });
      }
      if (matched.length === 0) {
        io.stdout('  would archive nothing\n');
      } else {
        io.stdout(`  ${rule.approved ? 'would archive' : 'would archive (log only)'} ${matched.length} email(s):\n`);
        for (const { m, via } of matched.slice(0, 50)) {
          io.stdout(`    - [${m.emailId}] "${(m.subject ?? '(no subject)').replace(/\s+/g, ' ').slice(0, 100)}" from ${m.fromText ?? '(unknown)'} (${via.join(', ')})\n`);
        }
        if (matched.length > 50) io.stdout(`    ... and ${matched.length - 50} more\n`);
      }
      for (const { m, reason } of skipped.slice(0, 20)) {
        io.stdout(`  skipped [${m.emailId}] "${(m.subject ?? '(no subject)').replace(/\s+/g, ' ').slice(0, 100)}": ${reason}\n`);
      }
    }
    return 0;
  } finally {
    store.close();
  }
}

// ---------- serve / agent-api / agent-mcp ----------

type ServerKind = 'api' | 'mcp';

/** Start the listed servers on one shared runtime, so they see the same pending actions. */
async function cmdAgentServer(
  kinds: ServerKind[],
  configPath: string,
  args: string[],
  io: CliIO,
  withWorker = false,
  opts: { host?: string | null; notice?: string } = {},
): Promise<number> {
  const flags = parseFlags(args);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const config = loadValidated(configPath, io);
  if (config.imap) {
    io.stderr('error: the agent servers need a JMAP backend; they do not support IMAP yet\n');
    return 1;
  }
  // Every token is checked before anything is opened.
  const wanted = kinds.map((kind) => ({ kind, token: resolveApiToken(config[kind].tokenEnv, io.env) }));
  const runtime = createRuntimeFromConfig(config, { env: io.env, ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}) });
  const servers: { url: string; close: () => Promise<void> }[] = [];
  // `serve` also runs the background worker in the same process when worker.enabled is set.
  // Its log lines go to stderr so stdout stays the list of server URLs.
  let workerCtx: WorkerContext | null = null;
  let worker: { stop: () => Promise<void> } | null = null;
  try {
    for (const { kind, token } of wanted) {
      servers.push(
        kind === 'api'
          ? await startApiServer({ runtime, token, host: opts.host ?? config.api.host, port: config.api.port, maxBodyBytes: config.api.maxBodyBytes })
          : await startMcpHttpServer({
              runtime,
              token,
              host: opts.host ?? config.mcp.host,
              port: config.mcp.port,
              path: config.mcp.path,
              maxBodyBytes: config.mcp.maxBodyBytes,
            }),
      );
    }
    let onStop = (): void => {};
    const stopped = new Promise<void>((resolveWait) => {
      onStop = () => resolveWait();
    });
    process.once('SIGINT', onStop);
    process.once('SIGTERM', onStop);
    io.stopSignal?.addEventListener('abort', onStop, { once: true });
    if (io.stopSignal?.aborted) onStop();
    if (withWorker && config.worker.enabled) {
      workerCtx = openContext(config, io);
      worker = startWorker(workerCtx, { onLog: (m) => io.stderr(`[${new Date().toISOString()}] worker: ${m}\n`) });
    }
    for (const server of servers) io.stdout(`${server.url}\n`);
    if (opts.notice) io.stderr(opts.notice);
    await stopped;
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
    io.stopSignal?.removeEventListener('abort', onStop);
    return 0;
  } finally {
    if (worker) await worker.stop();
    if (workerCtx) await closeContext(workerCtx);
    // Also reached when the second server cannot start, so the first one is not left listening.
    await Promise.all(servers.map((server) => server.close()));
    runtime.close();
    runtime.store.close();
    await closeMailStore(runtime.mail);
  }
}

// ---------- serve (with the web dashboard) ----------

/** UNBURDENED_AGENT_HOST: bind address for the agent API and MCP server (Docker sets 0.0.0.0). */
function agentHostFromEnv(env: EnvMap): string | null {
  const v = env.UNBURDENED_AGENT_HOST;
  if (typeof v !== 'string' || v.trim() === '') return null;
  if (!isBindHost(v.trim())) throw new Error('UNBURDENED_AGENT_HOST must be an IP address or host name');
  return v.trim();
}

function openSecrets(dataDir: string, io: CliIO): { store: SecretStore | null; problem: string | null } {
  const key = io.env.UNBURDENED_SECRET_KEY;
  if (typeof key !== 'string' || key.length === 0) return { store: null, problem: 'UNBURDENED_SECRET_KEY is not set' };
  try {
    return { store: SecretStore.open(join(dataDir, SECRETS_FILE_NAME), key), problem: null };
  } catch (err) {
    if (!(err instanceof SecretStoreError)) throw err;
    io.stderr(`warning: ${err.message}; using environment variables only\n`);
    return { store: null, problem: err.message };
  }
}

/** Other commands also see the secrets the dashboard saved (the real environment wins). */
function withSavedSecrets(io: CliIO, dataDir: string): CliIO {
  if (!io.env.UNBURDENED_SECRET_KEY) return io;
  const { store } = openSecrets(dataDir, io);
  return store && store.names().length > 0 ? { ...io, env: mergeSecretsIntoEnv(io.env, store) } : io;
}

async function cmdServe(configPath: string, args: string[], io: CliIO, dataDir: string): Promise<number> {
  const flags = parseFlags(args);
  if (flags.error) {
    io.stderr(`error: ${flags.error}\n`);
    return 2;
  }
  if (flags.positionals.length > 0) {
    io.stderr(`error: unexpected argument "${flags.positionals[0]}"\n`);
    return 2;
  }
  const agentHost = agentHostFromEnv(io.env);
  const adminPassword = io.env.UNBURDENED_ADMIN_PASSWORD;
  const { store, problem } = openSecrets(dataDir, io);
  const env = mergeSecretsIntoEnv(io.env, store);
  if (typeof adminPassword !== 'string' || adminPassword.length === 0 || !store) {
    const why = typeof adminPassword !== 'string' || adminPassword.length === 0 ? 'UNBURDENED_ADMIN_PASSWORD is not set' : problem;
    return cmdAgentServer(['api', 'mcp'], configPath, args, { ...io, env }, true, {
      host: agentHost,
      notice: `dashboard: not started: ${why}\n`,
    });
  }
  return serveWithDashboard({
    configPath,
    env: io.env,
    secrets: store,
    adminPassword,
    agentHost,
    stdout: io.stdout,
    stderr: io.stderr,
    ...(io.fetchImpl ? { fetchImpl: io.fetchImpl } : {}),
    ...(io.stopSignal ? { stopSignal: io.stopSignal } : {}),
  });
}

// ---------- entry ----------

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  try {
    let configPath: string | null = null;
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === '--config') {
        const v = argv[++i];
        if (v === undefined || v === '') throw new Error('--config requires a path');
        configPath = v;
      } else if (a.startsWith('--config=')) {
        configPath = a.slice('--config='.length);
        if (configPath === '') throw new Error('--config requires a path');
      } else {
        rest.push(a);
      }
    }
    const cwd = io.cwd ?? process.cwd();
    const dataDirEnv = typeof io.env.UNBURDENED_DATA_DIR === 'string' && io.env.UNBURDENED_DATA_DIR !== '' ? resolve(cwd, io.env.UNBURDENED_DATA_DIR) : null;
    const chosen = configPath ?? io.env.UNBURDENED_CONFIG ?? (dataDirEnv ? join(dataDirEnv, 'config.json') : 'unburdened.config.json');
    const configFullPath = isAbsolute(chosen) ? chosen : resolve(cwd, chosen);
    // The data dir holds the encrypted secrets file; it defaults to the config file's folder.
    const dataDir = dataDirEnv ?? dirname(configFullPath);
    const command = rest[0];
    if (!command || command === 'help' || rest.includes('--help') || rest.includes('-h')) {
      io.stdout(USAGE + '\n');
      return 0;
    }
    const cmdArgs = rest.slice(1);
    if (command === 'serve') return await cmdServe(configFullPath, cmdArgs, io, dataDir);
    io = withSavedSecrets(io, dataDir);
    switch (command) {
      case 'check-config':
        return cmdCheckConfig(configFullPath, io);
      case 'sync':
        return await cmdSync(configFullPath, cmdArgs, io);
      case 'backfill':
        return await cmdBackfill(configFullPath, cmdArgs, io);
      case 'undo':
        return await cmdUndo(configFullPath, cmdArgs, io);
      case 'runs':
        return cmdRuns(configFullPath, cmdArgs, io);
      case 'explain':
        return cmdExplain(configFullPath, cmdArgs, io);
      case 'snoozes':
        return cmdSnoozes(configFullPath, cmdArgs, io);
      case 'followups':
        return cmdFollowups(configFullPath, cmdArgs, io);
      case 'briefing':
        return await cmdBriefing(configFullPath, cmdArgs, io);
      case 'archive-rules':
        return cmdArchiveRules(configFullPath, cmdArgs, io);
      case 'agent-api':
        return await cmdAgentServer(['api'], configFullPath, cmdArgs, io, false, { host: agentHostFromEnv(io.env) });
      case 'agent-mcp':
        return await cmdAgentServer(['mcp'], configFullPath, cmdArgs, io, false, { host: agentHostFromEnv(io.env) });
      default:
        io.stderr(`error: unknown command "${command}"\n\n`);
        io.stderr(USAGE + '\n');
        return 2;
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      io.stderr(err.message + '\n');
      return 1;
    }
    io.stderr(`error: ${(err as Error).message}\n`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
    env: process.env,
  })
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`fatal: ${(err as Error).message}\n`);
      process.exitCode = 1;
    });
}
