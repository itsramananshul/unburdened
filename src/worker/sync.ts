// Incremental sync and full reconciliation.
//
// Normal cycles ask the mail backend for the changes since the states stored in the local
// database. New or changed content is hashed and enqueued as a durable job (deduplicated by
// email id + content hash); the queue is then drained. Changes the user makes to our labels
// are detected by comparing the last-observed keywords with the server and recorded as
// corrections (plus a suppression so a removed label is never re-added to that email).
//
// When the server cannot calculate changes from a stored state, the engine falls back to a
// full reconciliation (query + diff against the mirror). The worker also runs
// reconciliation periodically in case push events were missed.

import { isCannotCalculateChanges } from '../backends/mail-store.ts';
import { emailContentHash, metaFromEmail } from '../mail/email.ts';
import { labelIdFromKeyword } from '../config.ts';
import type { EmailMirrorRow, RunStatus } from '../store/store.ts';
import { mirrorFromMeta, recoverPendingChanges, type ObservedMeta } from './apply.ts';
import { chunked, ruleHeaderNames, type WorkerContext } from './context.ts';
import { drainJobs, emptyDrain, type DrainSummary } from './drain.ts';
import { sentMailboxIds } from './followup.ts';
import { observeAutopilot, type AutopilotObs } from './observations.ts';
import { emptySchedulerSummary, nextAutopilotDue, runScheduler, type SchedulerSummary } from './scheduler.ts';
import { ensureSnoozeFolders } from './snooze.ts';

export interface ChangeStats {
  emailsSeen: number;
  created: number;
  updated: number;
  destroyed: number;
  contentChanges: number;
  corrections: number;
  enqueued: number;
}

export interface SyncCycleResult extends ChangeStats {
  runId: number;
  status: RunStatus;
  initialBaseline: boolean;
  reconciled: boolean;
  mailboxesChanged: number;
  drain: DrainSummary;
  scheduler: SchedulerSummary;
  error?: string;
}

export interface ReconcileResult {
  emailsOnServer: number;
  newEmails: number;
  changedEmails: number;
  destroyedLocal: number;
  contentChanges: number;
  corrections: number;
  enqueued: number;
  mailboxes: number;
}

export function emptyChangeStats(): ChangeStats {
  return { emailsSeen: 0, created: 0, updated: 0, destroyed: 0, contentChanges: 0, corrections: 0, enqueued: 0 };
}

interface ObserveResult {
  corrections: number;
  contentChanged: boolean;
}

export class SyncEngine {
  private readonly ctx: WorkerContext;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(ctx: WorkerContext) {
    this.ctx = ctx;
  }

  /** Serialize sync work inside this process so cycles and reconciles never interleave. */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** One sync cycle: recover leftovers, mailbox changes, email changes, drain jobs. */
  runCycle(): Promise<SyncCycleResult> {
    return this.serialize(() => this.cycle());
  }

  /** Periodic/manual full reconciliation wrapped in its own run record. */
  runReconcile(): Promise<{ runId: number; status: RunStatus; result: ReconcileResult | null; drain: DrainSummary; error?: string }> {
    return this.serialize(async () => {
      const { store } = this.ctx;
      const runId = store.createRun({ kind: 'sync', params: { trigger: 'reconcile' }, now: new Date(this.ctx.now()) });
      let drain = emptyDrain();
      try {
        const result = await this.reconcile(runId, { resetState: false });
        drain = await drainJobs(this.ctx, { fallbackRunId: runId });
        const scheduler = await runScheduler(this.ctx);
        store.finishRun(runId, 'done', { trigger: 'reconcile', ...result, drain, scheduler }, null, new Date(this.ctx.now()));
        return { runId, status: 'done' as RunStatus, result, drain };
      } catch (err) {
        const message = (err as Error).message;
        try {
          store.finishRun(runId, 'failed', { trigger: 'reconcile', error: message, drain }, null, new Date(this.ctx.now()));
        } catch {
          /* ignore */
        }
        return { runId, status: 'failed' as RunStatus, result: null, drain, error: message };
      }
    });
  }

  /** Drain jobs that are due right now (retry timer in the long-running worker). Returns null if none are due. */
  runDueJobs(): Promise<DrainSummary | null> {
    const next = this.ctx.store.earliestQueuedJobTime();
    if (next === null || next > this.ctx.now()) return Promise.resolve(null);
    return this.serialize(async () => {
      const { store } = this.ctx;
      const runId = store.createRun({ kind: 'sync', params: { trigger: 'retry' }, now: new Date(this.ctx.now()) });
      const drain = await drainJobs(this.ctx, { fallbackRunId: runId, maxWaitMs: 0 });
      store.finishRun(runId, 'done', { trigger: 'retry', drain }, null, new Date(this.ctx.now()));
      return drain;
    });
  }

  /** Run the autopilot scheduler when a snooze, follow-up or briefing is due. Null if nothing is due. */
  runSchedulerIfDue(): Promise<SchedulerSummary | null> {
    const due = nextAutopilotDue(this.ctx);
    if (due === null || due > this.ctx.now()) return Promise.resolve(null);
    return this.serialize(() => runScheduler(this.ctx));
  }

  private async buildAutopilotObs(): Promise<AutopilotObs> {
    const { config } = this.ctx;
    const folders = config.snooze.enabled ? await ensureSnoozeFolders(this.ctx) : null;
    const sentIds = config.followUps.enabled ? await sentMailboxIds(this.ctx) : new Set<string>();
    return { folders, sentIds };
  }

  private async cycle(): Promise<SyncCycleResult> {
    const { store } = this.ctx;
    const start = this.ctx.now();
    store.recoverRunningJobs(start);
    const runId = store.createRun({ kind: 'sync', params: {}, now: new Date(start) });
    const result: SyncCycleResult = {
      ...emptyChangeStats(),
      runId,
      status: 'done',
      initialBaseline: false,
      reconciled: false,
      mailboxesChanged: 0,
      drain: emptyDrain(),
      scheduler: emptySchedulerSummary(),
    };
    try {
      await recoverPendingChanges(this.ctx);
      result.mailboxesChanged = await this.syncMailboxes();
      const obs = await this.buildAutopilotObs();

      const state = store.getMeta('emailState');
      if (state === null) {
        result.initialBaseline = true;
        await this.initialBaseline(runId, obs);
      } else {
        const changed = await this.processEmailChanges(runId, state, obs);
        if (changed.kind === 'reconciled') {
          result.reconciled = true;
          result.emailsSeen = changed.stats.emailsOnServer;
          result.corrections += changed.stats.corrections;
          result.enqueued += changed.stats.enqueued;
          result.contentChanges += changed.stats.contentChanges;
        } else {
          Object.assign(result, changed.stats);
        }
      }

      result.drain = await drainJobs(this.ctx, { fallbackRunId: runId });
      result.scheduler = await runScheduler(this.ctx);
      store.finishRun(runId, 'done', { ...result }, null, new Date(this.ctx.now()));
      return result;
    } catch (err) {
      const message = (err as Error).message;
      result.status = 'failed';
      result.error = message;
      try {
        store.finishRun(runId, 'failed', { ...result, error: message }, null, new Date(this.ctx.now()));
      } catch {
        /* ignore */
      }
      return result;
    }
  }

  // ---------- mailboxes ----------

  private async syncMailboxes(): Promise<number> {
    const { store, mail, mailboxes } = this.ctx;
    const since = store.getMeta('mailboxState');
    if (since === null) {
      const { state } = await mailboxes.refresh();
      store.setMeta('mailboxState', state);
      return 0;
    }
    let changed = 0;
    let state = since;
    for (let guard = 0; guard < 10000; guard++) {
      let ch;
      try {
        ch = await mail.getMailboxChanges(state);
      } catch (err) {
        if (isCannotCalculateChanges(err)) {
          const { state: fresh } = await mailboxes.refresh();
          store.setMeta('mailboxState', fresh);
          return changed;
        }
        throw err;
      }
      const touched = ch.created.length + ch.updated.length + ch.destroyed.length;
      changed += touched;
      state = ch.newState;
      if (touched > 0) {
        // Something changed: a full refresh gives us the exact latest set and state.
        const { state: fresh } = await mailboxes.refresh();
        store.setMeta('mailboxState', fresh);
        break;
      }
      store.setMeta('mailboxState', state);
      if (!ch.hasMoreChanges) break;
    }
    return changed;
  }

  // ---------- query helpers ----------

  private async queryAllIds(limit?: number): Promise<string[]> {
    const { mail } = this.ctx;
    const pageSize = 100;
    const ids: string[] = [];
    const seen = new Set<string>();
    let position = 0;
    for (let guard = 0; guard < 100000; guard++) {
      const want = limit !== undefined ? Math.min(pageSize, limit - ids.length) : pageSize;
      if (want <= 0) break;
      const res = await mail.queryEmails({ limit: want, position });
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
      if (limit !== undefined && ids.length >= limit) break;
      if (typeof res.total === 'number') {
        if (position >= res.total) break;
      } else if (res.limit !== undefined && page < res.limit) {
        break;
      }
    }
    return ids;
  }

  // ---------- initial baseline ----------

  /**
   * First sync against a fresh database: remember the current state and mirror existing
   * emails without classifying them. Historical mail is classified by `backfill`.
   */
  private async initialBaseline(runId: number, obs: AutopilotObs): Promise<void> {
    const { store, mail } = this.ctx;
    // Capture the state BEFORE the snapshot: anything that changes during the snapshot is
    // then reported again by the changes call and gets processed on the next cycle.
    const state = await mail.getEmailState();
    const ids = await this.queryAllIds();
    const changedIds: string[] = [];
    for (const chunk of chunked(ids, 50)) {
      const metas = await mail.getEmailMeta(chunk);
      for (const id of chunk) {
        const meta = metas.get(id);
        if (!meta) continue;
        const prev = store.getMirror(id);
        mirrorFromMeta(store, meta, undefined, this.ctx.now());
        observeAutopilot(this.ctx, meta, prev, obs);
        if (prev && prev.contentHash !== '' && ((prev.blobId ?? null) !== (meta.blobId ?? null) || (prev.size ?? null) !== (meta.size ?? null))) {
          changedIds.push(id);
        }
      }
    }
    store.setMeta('emailState', state);
    if (changedIds.length > 0) {
      // A pre-existing mirror (crash before the state was saved) had content that changed since.
      await this.checkContentAndEnqueue(runId, changedIds, obs);
    }
  }

  // ---------- incremental changes ----------

  private async processEmailChanges(
    runId: number,
    sinceState: string,
    obs: AutopilotObs,
  ): Promise<{ kind: 'changes'; stats: ChangeStats } | { kind: 'reconciled'; stats: ReconcileResult }> {
    const { store, mail } = this.ctx;
    const stats = emptyChangeStats();
    let state = sinceState;
    for (let guard = 0; guard < 100000; guard++) {
      let ch;
      try {
        ch = await mail.getEmailChanges(state);
      } catch (err) {
        if (isCannotCalculateChanges(err)) {
          store.deleteMeta('emailState');
          const rec = await this.reconcile(runId, { resetState: true });
          return { kind: 'reconciled', stats: rec };
        }
        throw err;
      }
      const created = [...new Set(ch.created)];
      const createdSet = new Set(created);
      const updatedOnly = [...new Set(ch.updated)].filter((id) => !createdSet.has(id));
      const destroyed = [...new Set(ch.destroyed)];

      stats.emailsSeen += created.length + updatedOnly.length + destroyed.length;
      if (created.length > 0) {
        stats.created += created.length;
        const r = await this.handleCreated(runId, created, obs);
        stats.enqueued += r.enqueued;
        stats.contentChanges += r.enqueued;
      }
      if (updatedOnly.length > 0) {
        stats.updated += updatedOnly.length;
        const r = await this.handleUpdated(runId, updatedOnly, obs);
        stats.corrections += r.corrections;
        stats.enqueued += r.enqueued;
        stats.contentChanges += r.contentChanges;
      }
      if (destroyed.length > 0) {
        stats.destroyed += destroyed.length;
        for (const id of destroyed) {
          store.deleteMirror(id);
          store.supersedeQueuedJobsForEmail(id, 'email destroyed', this.ctx.now());
        }
      }
      state = ch.newState;
      store.setMeta('emailState', state);
      if (!ch.hasMoreChanges) break;
    }
    return { kind: 'changes', stats };
  }

  /** New emails: fetch content, hash, mirror and enqueue a classification job. */
  private async handleCreated(runId: number, ids: string[], obs: AutopilotObs): Promise<{ enqueued: number }> {
    const { store, mail, config } = this.ctx;
    let enqueued = 0;
    const headers = ruleHeaderNames(config);
    for (const chunk of chunked(ids, 25)) {
      const res = await mail.getEmails(chunk, { headers });
      for (const email of res.emails) {
        const hash = emailContentHash(email);
        const meta = metaFromEmail(email);
        const prev = store.getMirror(email.id);
        mirrorFromMeta(store, meta, hash, this.ctx.now());
        observeAutopilot(this.ctx, meta, prev, obs);
        const enq = store.enqueueJob({ emailId: email.id, contentHash: hash, runId, maxAttempts: config.worker.maxAttempts, now: this.ctx.now() });
        if (enq.created || enq.revived || enq.adopted) enqueued++;
      }
      for (const id of res.notFound) {
        store.deleteMirror(id);
        store.supersedeQueuedJobsForEmail(id, 'email not found', this.ctx.now());
      }
    }
    return { enqueued };
  }

  /** Updated emails: observe metadata, detect user corrections, and enqueue reclassification if content changed. */
  private async handleUpdated(runId: number, ids: string[], obs: AutopilotObs): Promise<{ corrections: number; enqueued: number; contentChanges: number }> {
    const { store, mail } = this.ctx;
    const out = { corrections: 0, enqueued: 0, contentChanges: 0 };
    const changedIds: string[] = [];
    for (const chunk of chunked(ids, 50)) {
      const metas = await mail.getEmailMeta(chunk);
      for (const id of chunk) {
        const meta = metas.get(id);
        if (!meta) {
          store.deleteMirror(id);
          store.supersedeQueuedJobsForEmail(id, 'email destroyed', this.ctx.now());
          continue;
        }
        const prev = store.getMirror(id);
        const r = await this.observeMeta(runId, meta, prev, true, obs);
        out.corrections += r.corrections;
        if (r.contentChanged) changedIds.push(id);
      }
    }
    if (changedIds.length > 0) {
      const c = await this.checkContentAndEnqueue(runId, changedIds, obs);
      out.enqueued += c.enqueued;
      out.contentChanges += c.contentChanges;
    }
    return out;
  }

  /**
   * Compare the last-observed state with the server's current state for one email.
   * Keywords with our prefix that disappeared became user removals (correction + suppression);
   * our keywords that appeared without us were user additions (correction, clears suppression).
   */
  private async observeMeta(runId: number, meta: ObservedMeta, prev: EmailMirrorRow | null, detectCorrections: boolean, obs: AutopilotObs): Promise<ObserveResult> {
    let corrections = 0;
    let contentChanged = false;
    if (prev) {
      if (detectCorrections) corrections = this.detectCorrections(runId, meta, prev);
      contentChanged = (meta.blobId ?? null) !== (prev.blobId ?? null) || (meta.size ?? null) !== (prev.size ?? null);
    } else {
      contentChanged = true;
    }
    mirrorFromMeta(this.ctx.store, meta, undefined, this.ctx.now());
    const observed = observeAutopilot(this.ctx, meta, prev, obs);
    corrections += observed.archiveCorrections;
    return { corrections, contentChanged };
  }

  private detectCorrections(runId: number, meta: ObservedMeta, prev: EmailMirrorRow): number {
    const { store, config } = this.ctx;
    const prefix = config.labels.keywordPrefix;
    const ours = (keywords: string[]): Set<string> => {
      const out = new Set<string>();
      for (const kw of keywords) {
        const id = labelIdFromKeyword(kw, prefix);
        if (id !== null) out.add(id);
      }
      return out;
    };
    const before = ours(prev.keywords);
    const nowSet = ours(meta.keywords);
    let count = 0;
    const nowDate = new Date(this.ctx.now());
    for (const label of before) {
      if (nowSet.has(label)) continue;
      if (config.labelIndex.defs.has(label)) {
        store.insertCorrection({ emailId: meta.emailId, label, action: 'removed', subject: meta.subject, fromText: meta.fromText, runId, now: nowDate });
        count++;
      }
      store.addSuppression(meta.emailId, label, 'user-removed', nowDate);
    }
    for (const label of nowSet) {
      if (before.has(label)) continue;
      if (config.labelIndex.defs.has(label)) {
        store.insertCorrection({ emailId: meta.emailId, label, action: 'added', subject: meta.subject, fromText: meta.fromText, runId, now: nowDate });
        count++;
      }
      store.removeSuppression(meta.emailId, label);
    }
    return count;
  }

  /** For emails whose blob/size changed (or that are new): hash the content and enqueue a job if it changed. */
  private async checkContentAndEnqueue(runId: number, ids: string[], obs: AutopilotObs): Promise<{ enqueued: number; contentChanges: number }> {
    const { store, mail, config } = this.ctx;
    const out = { enqueued: 0, contentChanges: 0 };
    const headers = ruleHeaderNames(config);
    for (const chunk of chunked(ids, 25)) {
      const res = await mail.getEmails(chunk, { headers });
      for (const email of res.emails) {
        const hash = emailContentHash(email);
        const meta = metaFromEmail(email);
        const prev = store.getMirror(email.id);
        mirrorFromMeta(store, meta, hash, this.ctx.now());
        observeAutopilot(this.ctx, meta, prev, obs);
        if (prev && prev.contentHash !== '' && prev.contentHash === hash) continue;
        out.contentChanges++;
        const enq = store.enqueueJob({ emailId: email.id, contentHash: hash, runId, maxAttempts: config.worker.maxAttempts, now: this.ctx.now() });
        if (enq.created || enq.revived || enq.adopted) out.enqueued++;
      }
      for (const id of res.notFound) {
        store.deleteMirror(id);
        store.supersedeQueuedJobsForEmail(id, 'email not found', this.ctx.now());
      }
    }
    return out;
  }

  // ---------- full reconciliation ----------

  /**
   * Full diff against the server: discovers emails never seen before (classify), content
   * changes, deleted emails, user corrections, and refreshes the mailbox cache.
   */
  async reconcile(runId: number, opts: { resetState: boolean }): Promise<ReconcileResult> {
    const { store, mail, mailboxes } = this.ctx;
    const result: ReconcileResult = {
      emailsOnServer: 0,
      newEmails: 0,
      changedEmails: 0,
      destroyedLocal: 0,
      contentChanges: 0,
      corrections: 0,
      enqueued: 0,
      mailboxes: 0,
    };
    const refreshed = await mailboxes.refresh();
    store.setMeta('mailboxState', refreshed.state);
    result.mailboxes = refreshed.mailboxes.length;
    const obs = await this.buildAutopilotObs();

    let stateBefore: string | null = null;
    if (opts.resetState) stateBefore = await mail.getEmailState();

    const serverIds = await this.queryAllIds();
    result.emailsOnServer = serverIds.length;
    const serverSet = new Set(serverIds);
    for (const m of store.listMirrors(1000000)) {
      if (!serverSet.has(m.emailId)) {
        store.deleteMirror(m.emailId);
        store.supersedeQueuedJobsForEmail(m.emailId, 'email destroyed', this.ctx.now());
        result.destroyedLocal++;
      }
    }

    const newIds: string[] = [];
    const changedIds: string[] = [];
    for (const chunk of chunked(serverIds, 50)) {
      const metas = await mail.getEmailMeta(chunk);
      for (const id of chunk) {
        const meta = metas.get(id);
        if (!meta) continue;
        const prev = store.getMirror(id);
        if (!prev) {
          newIds.push(id);
          continue;
        }
        const r = await this.observeMeta(runId, meta, prev, true, obs);
        result.corrections += r.corrections;
        if (r.contentChanged) changedIds.push(id);
      }
    }
    if (newIds.length > 0) {
      result.newEmails = newIds.length;
      const c = await this.checkContentAndEnqueue(runId, newIds, obs);
      result.enqueued += c.enqueued;
      result.contentChanges += c.contentChanges;
    }
    if (changedIds.length > 0) {
      result.changedEmails = changedIds.length;
      const c = await this.checkContentAndEnqueue(runId, changedIds, obs);
      result.enqueued += c.enqueued;
      result.contentChanges += c.contentChanges;
    }
    if (opts.resetState && stateBefore !== null) store.setMeta('emailState', stateBefore);
    return result;
  }
}
