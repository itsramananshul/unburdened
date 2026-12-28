// Command-line interface for the mail AI worker.
//
//   sync [--once]              run the worker (push + periodic reconcile) or one cycle
//   backfill [--dry-run] [--since <ISO>] [--limit <n>]
//   undo <run-id>              remove exactly what a run added
//   runs [--limit <n>]         list runs
//   explain <email-id>         show why an email got its labels
//   check-config               validate config and report which env vars are set
//
// The config file holds only names of environment variables; secret values are read
// from the process environment and never printed.

import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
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
import type { WorkerContext } from './worker/context.ts';

export const USAGE = `unburdened - background AI mail labeler for JMAP mailboxes

Usage:
  unburdened sync [--once]                    Run the worker (push + periodic reconcile); --once runs a single cycle
  unburdened backfill [--dry-run] [--since <ISO date>] [--limit <n>]
                                           Classify older mail in batches; --dry-run only writes a report
  unburdened undo <run-id>                    Remove exactly the keywords and mailbox memberships a run added
  unburdened runs [--limit <n>]               List runs
  unburdened explain <email-id>               Show why an email got its labels
  unburdened check-config                     Validate the config file and check which env vars are set

Global options:
  --config <path>   Config file (default: $UNBURDENED_CONFIG or ./unburdened.config.json)
  --help            Show this help

Secrets are read only from environment variables named in the config file.`;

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
  const config = loadConfigFile(configPath);
  for (const w of configWarnings(config)) io.stderr(`warning: ${w}\n`);
  return config;
}

function openStore(config: AppConfig): Store {
  return new Store(config.worker.dbPath);
}

// ---------- check-config ----------

function cmdCheckConfig(configPath: string, io: CliIO): number {
  const config = loadConfigFile(configPath); // ConfigError is handled by runCli
  let ok = true;
  for (const w of configWarnings(config)) io.stderr(`warning: ${w}\n`);
  io.stdout(`Config: ${config.configPath}\n`);
  const auth = config.jmap.auth;
  io.stdout(
    `  JMAP: ${config.jmap.baseUrl} (${auth.type === 'basic' ? `basic auth, env ${auth.userEnv} + ${auth.passEnv}` : `bearer token, env ${auth.tokenEnv}`})\n`,
  );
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
  const ctx = buildContext(config, io.env, { fetchImpl: io.fetchImpl });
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
    io.stdout(`worker started against ${config.jmap.baseUrl} (Ctrl+C to stop)\n`);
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
    ctx.store.close();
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
  const ctx = buildContext(config, io.env, { fetchImpl: io.fetchImpl });
  try {
    const res = await runBackfill(ctx, { dryRun: flags.bool.has('dry-run'), since: flags.values.get('since') ?? null, limit });
    printBackfill(res, io);
    return res.status === 'failed' ? 1 : 0;
  } finally {
    ctx.store.close();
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
  const ctx: WorkerContext = buildContext(config, io.env, { fetchImpl: io.fetchImpl });
  try {
    const res = await undoRun(ctx, Number(idRaw));
    io.stdout(`Undo run ${res.runId} of run ${res.undoOf} [${res.status}]\n`);
    io.stdout(`  restored ${res.restored} email(s)${res.alreadyUndone > 0 ? `; ${res.alreadyUndone} change(s) were already undone earlier` : ''}\n`);
    for (const s of res.skipped) io.stdout(`  skipped ${s.emailId} (change #${s.changeId}): ${s.reason}${s.detail ? ` - ${s.detail}` : ''}\n`);
    for (const f of res.failed) io.stdout(`  failed ${f.emailId} (change #${f.changeId}): ${f.error}\n`);
    return res.failed.length > 0 ? 1 : 0;
  } finally {
    ctx.store.close();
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
    const chosen = configPath ?? io.env.UNBURDENED_CONFIG ?? 'unburdened.config.json';
    const configFullPath = isAbsolute(chosen) ? chosen : resolve(cwd, chosen);
    const command = rest[0];
    if (!command || command === 'help' || rest.includes('--help') || rest.includes('-h')) {
      io.stdout(USAGE + '\n');
      return 0;
    }
    const cmdArgs = rest.slice(1);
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
