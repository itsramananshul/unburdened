// Backfill: classify older mail in batches.
//
// --dry-run classifies every email locally (the model is called, model outputs are stored
// with the run id) and writes a JSON report with counts per label and a sample list, but
// never touches the server state, the job queue or the mirror.
//
// A real run gets a run id, enqueues durable jobs (deduplicated by email + content hash,
// so re-running skips what is already done), drains them in batches, and records every
// server change in the audit log under that run id so `undo <run-id>` can restore it.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { classifyEmail } from '../classify/classifier.ts';
import { emailContentHash, formatAddress, metaFromEmail } from '../mail/email.ts';
import type { RunStatus } from '../store/store.ts';
import { mirrorFromMeta, planLabelChanges, recoverPendingChanges } from './apply.ts';
import { chunked, ruleHeaderNames, type WorkerContext } from './context.ts';
import { previewSuppressions, recordCorrections } from './corrections.ts';
import { resolveMailboxPath } from './mailboxes.ts';
import { drainJobs, emptyDrain, mergeDrain, type DrainSummary } from './drain.ts';

export interface BackfillOptions {
  dryRun: boolean;
  since?: string | null;
  limit?: number | null;
}

export interface PlannedLabel {
  label: string;
  source: 'rule' | 'model';
  confidence: number;
  ruleId?: string;
  reason?: string;
}

export interface PlannedChange {
  emailId: string;
  subject: string;
  from: string;
  addLabels: PlannedLabel[];
  addKeywords: string[];
  addMailboxPaths: string[];
}

export interface BackfillSample {
  emailId: string;
  subject: string;
  from: string;
  labels: PlannedLabel[];
  mailboxPaths: string[];
}

export interface DryRunReport {
  runId: number;
  dryRun: true;
  generatedAt: string;
  since: string | null;
  limit: number | null;
  totalMatched: number;
  emailsScanned: number;
  alreadyClassified: number;
  pendingJobs: number;
  wouldChange: number;
  alreadyLabeled: number;
  noLabels: number;
  errors: number;
  labelCounts: Record<string, number>;
  samples: Record<string, BackfillSample[]>;
  plannedChanges: PlannedChange[];
  errorList: { emailId: string; error: string }[];
}

export interface BackfillSummary {
  dryRun: boolean;
  since: string | null;
  limit: number | null;
  totalMatched: number;
  emailsScanned: number;
  alreadyClassified: number;
  pendingJobs?: number;
  // dry run only
  wouldChange?: number;
  alreadyLabeled?: number;
  noLabels?: number;
  errors?: number;
  reportPath?: string | null;
  // real run only
  enqueued?: number;
  changesApplied?: number;
  emailsChanged?: number;
  failedChanges?: number;
  deadJobs?: number;
  remainingQueued?: number;
  labelCounts?: Record<string, number>;
  drain?: DrainSummary;
}

export interface BackfillResult {
  runId: number;
  status: RunStatus;
  summary: BackfillSummary;
  reportPath: string | null;
  report: DryRunReport | null;
}

function truncate(text: string, max: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function normalizeSince(since: string | null | undefined): string | null {
  if (since === null || since === undefined || since.trim() === '') return null;
  const t = Date.parse(since);
  if (Number.isNaN(t)) throw new Error(`--since is not a valid date: "${since}" (use ISO 8601, e.g. 2026-01-01)`);
  return new Date(t).toISOString();
}

function normalizeLimit(limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined) return null;
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer (got ${limit})`);
  return limit;
}

async function queryBackfillIds(ctx: WorkerContext, since: string | null, limit: number | null): Promise<string[]> {
  const { mail } = ctx;
  const pageSize = 100;
  const ids: string[] = [];
  const seen = new Set<string>();
  let position = 0;
  for (let guard = 0; guard < 100000; guard++) {
    const want = limit !== null ? Math.min(pageSize, limit - ids.length) : pageSize;
    if (want <= 0) break;
    const res = await mail.queryEmails({
      ...(since !== null ? { since } : {}),
      limit: want,
      position,
    });
    const page = res.ids.length;
    let added = 0;
    for (const id of res.ids) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
        added++;
      }
    }
    position += page;
    if (page === 0 || added === 0) break;
    if (limit !== null && ids.length >= limit) break;
    if (typeof res.total === 'number') {
      if (position >= res.total) break;
    } else if (res.limit !== undefined && page < res.limit) {
      break;
    }
  }
  return limit !== null ? ids.slice(0, limit) : ids;
}

export async function runBackfill(ctx: WorkerContext, options: BackfillOptions): Promise<BackfillResult> {
  const { store, mail, config, provider } = ctx;
  const since = normalizeSince(options.since);
  const limit = normalizeLimit(options.limit);
  const effectiveLimit = limit ?? config.backfill.defaultLimit ?? null;
  const dryRun = options.dryRun;

  const runId = store.createRun({
    kind: 'backfill',
    dryRun,
    params: { dryRun, since, limit: effectiveLimit },
    now: new Date(ctx.now()),
  });

  try {
    if (!dryRun) {
      store.recoverRunningJobs(ctx.now());
      await recoverPendingChanges(ctx);
    }
    const ids = await queryBackfillIds(ctx, since, effectiveLimit);
    const headers = ruleHeaderNames(config);

    if (dryRun) {
      // Use a read-only snapshot so a preview never updates the mailbox cache.
      const folders = config.apply.mirrorMailboxes ? (await mail.listMailboxes()).mailboxes : [];
      const report: DryRunReport = {
        runId,
        dryRun: true,
        generatedAt: new Date(ctx.now()).toISOString(),
        since,
        limit: effectiveLimit,
        totalMatched: ids.length,
        emailsScanned: 0,
        alreadyClassified: 0,
        pendingJobs: 0,
        wouldChange: 0,
        alreadyLabeled: 0,
        noLabels: 0,
        errors: 0,
        labelCounts: {},
        samples: {},
        plannedChanges: [],
        errorList: [],
      };
      for (const batch of chunked(ids, config.backfill.batchSize)) {
        const res = await mail.getEmails(batch, { headers });
        for (const email of res.emails) {
          report.emailsScanned++;
          const hash = emailContentHash(email);
          const existing = store.findJob(email.id, hash);
          if (existing && existing.status === 'done') {
            report.alreadyClassified++;
            continue;
          }
          if (existing && (existing.status === 'queued' || existing.status === 'running')) {
            report.pendingJobs++;
            continue;
          }
          const meta = metaFromEmail(email);
          const suppressed = previewSuppressions(ctx, meta);
          const corrections = store.recentCorrections(config.corrections.fewShotLimit);
          const decision = await classifyEmail(email, { config, provider, corrections, suppressedLabels: suppressed });
          if (decision.model.called) {
            store.insertModelOutput({
              emailId: email.id,
              contentHash: hash,
              runId,
              provider: decision.model.provider ?? provider.name,
              model: decision.model.model ?? provider.model,
              promptVersion: decision.model.promptVersion,
              rawOutput: decision.model.raw,
              parsedOutput: decision.model.parsed,
              acceptedLabels: decision.accepted.map((a) => a.label),
              rejectedLabels: decision.rejected,
              now: new Date(ctx.now()),
            });
          }
          if (decision.error) {
            report.errors++;
            report.errorList.push({ emailId: email.id, error: decision.error });
            continue;
          }
          const changes = await planLabelChanges(config, meta, decision, suppressed, async path => resolveMailboxPath(folders, path));
          const toAdd = changes.map(c => c.accepted);
          if (toAdd.length === 0) {
            if (decision.accepted.length > 0) report.alreadyLabeled++;
            else report.noLabels++;
            continue;
          }
          report.wouldChange++;
          const from = email.from.map(formatAddress).join(', ');
          const addLabels: PlannedLabel[] = toAdd.map((a) => ({
            label: a.label,
            source: a.source,
            confidence: a.confidence,
            ...(a.ruleId ? { ruleId: a.ruleId } : {}),
            ...(a.reason ? { reason: a.reason } : {}),
          }));
          const addKeywords = changes.filter(c => c.addKeyword).map(c => c.def.keyword);
          const addMailboxPaths = [...new Set(changes.filter(c => c.addMailbox).map(c => c.def.mailboxPath.join('/')))];
          const subject = truncate(email.subject, 120);
          report.plannedChanges.push({ emailId: email.id, subject, from, addLabels, addKeywords, addMailboxPaths });
          for (const a of toAdd) {
            report.labelCounts[a.label] = (report.labelCounts[a.label] ?? 0) + 1;
            const samples = (report.samples[a.label] ??= []);
            if (samples.length < config.backfill.sampleSize) {
              samples.push({ emailId: email.id, subject, from, labels: addLabels, mailboxPaths: addMailboxPaths });
            }
          }
        }
      }
      const reportPath = join(config.backfill.reportDir, `backfill-dryrun-${runId}.json`);
      mkdirSync(dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      const status: RunStatus = report.errors > 0 ? 'completed_with_errors' : 'done';
      const summary: BackfillSummary = {
        dryRun: true,
        since,
        limit: effectiveLimit,
        totalMatched: report.totalMatched,
        emailsScanned: report.emailsScanned,
        alreadyClassified: report.alreadyClassified,
        pendingJobs: report.pendingJobs,
        wouldChange: report.wouldChange,
        alreadyLabeled: report.alreadyLabeled,
        noLabels: report.noLabels,
        errors: report.errors,
        reportPath,
      };
      store.finishRun(runId, status, { ...summary }, reportPath, new Date(ctx.now()));
      return { runId, status, summary, reportPath, report };
    }

    // ---- real run ----
    const summary: BackfillSummary = {
      dryRun: false,
      since,
      limit: effectiveLimit,
      totalMatched: ids.length,
      emailsScanned: 0,
      alreadyClassified: 0,
      enqueued: 0,
      changesApplied: 0,
      emailsChanged: 0,
      failedChanges: 0,
      deadJobs: 0,
      remainingQueued: 0,
      labelCounts: {},
      drain: emptyDrain(),
    };
    for (const batch of chunked(ids, config.backfill.batchSize)) {
      // Full fetch for hashing; the content and headers match classification so the hashes agree.
      const full = await mail.getEmails(batch, { headers });
      for (const id of full.notFound) {
        store.deleteMirror(id);
        store.supersedeQueuedJobsForEmail(id, 'email not found', ctx.now());
      }
      for (const email of full.emails) {
        summary.emailsScanned++;
        const hash = emailContentHash(email);
        const meta = metaFromEmail(email);
        recordCorrections(ctx, runId, meta, store.getMirror(email.id));
        const existing = store.findJob(email.id, hash);
        if (existing && existing.status === 'done') {
          summary.alreadyClassified++;
          mirrorFromMeta(store, meta, undefined, ctx.now());
          continue;
        }
        mirrorFromMeta(store, meta, undefined, ctx.now());
        const enq = store.enqueueJob({
          emailId: email.id,
          contentHash: hash,
          runId,
          maxAttempts: config.worker.maxAttempts,
          now: ctx.now(),
        });
        if (enq.created || enq.revived || enq.adopted) summary.enqueued = (summary.enqueued ?? 0) + 1;
      }
      mergeDrain(summary.drain!, await drainJobs(ctx, { fallbackRunId: runId }));
    }
    mergeDrain(summary.drain!, await drainJobs(ctx, { fallbackRunId: runId }));

    const changes = store.listChangesByRun(runId).filter((c) => c.op === 'label');
    const appliedRows = changes.filter((c) => c.status === 'applied');
    summary.changesApplied = appliedRows.length;
    summary.failedChanges = changes.filter((c) => c.status === 'failed' || c.status === 'conflict').length;
    summary.emailsChanged = new Set(appliedRows.map((c) => c.emailId)).size;
    const counts: Record<string, number> = {};
    for (const c of appliedRows) for (const label of c.addedLabels) counts[label] = (counts[label] ?? 0) + 1;
    summary.labelCounts = counts;
    const jobs = store.listJobs().filter((j) => j.runId === runId && j.kind === 'classify');
    summary.deadJobs = jobs.filter((j) => j.status === 'dead').length;
    summary.remainingQueued = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length;

    const status: RunStatus = summary.deadJobs > 0 || summary.failedChanges > 0 ? 'completed_with_errors' : 'done';
    store.finishRun(runId, status, { ...summary }, null, new Date(ctx.now()));
    return { runId, status, summary, reportPath: null, report: null };
  } catch (err) {
    const message = (err as Error).message;
    try {
      store.finishRun(runId, 'failed', { dryRun, error: message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}
