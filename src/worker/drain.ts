// Drains queued classification jobs. Each job is claimed atomically, processed, and
// either completed or failed (retried with exponential backoff, then dead-lettered).
// Waits for retries that fall due within maxWaitMs; jobs further out stay queued for
// the next sync pass, worker tick or run.

import type { WorkerContext } from './context.ts';
import { processJob } from './processor.ts';

export interface DrainSummary {
  processed: number;
  applied: number;
  unchanged: number;
  gone: number;
  duplicate: number;
  failed: number;
  dead: number;
}

export function emptyDrain(): DrainSummary {
  return { processed: 0, applied: 0, unchanged: 0, gone: 0, duplicate: 0, failed: 0, dead: 0 };
}

/** Add one drain pass's counts into a running total (e.g. across backfill batches). */
export function mergeDrain(into: DrainSummary, add: DrainSummary): DrainSummary {
  into.processed += add.processed;
  into.applied += add.applied;
  into.unchanged += add.unchanged;
  into.gone += add.gone;
  into.duplicate += add.duplicate;
  into.failed += add.failed;
  into.dead += add.dead;
  return into;
}

export interface DrainOptions {
  /** Run id used for jobs that have no run id of their own (e.g. push-triggered jobs). */
  fallbackRunId: number;
  /** How long to wait for a retry that is not due yet. 0 means: process only what is due now. */
  maxWaitMs?: number;
  maxJobs?: number;
  /** Stop claiming new jobs once aborted (the current job still finishes). */
  signal?: AbortSignal;
}

export async function drainJobs(ctx: WorkerContext, opts: DrainOptions): Promise<DrainSummary> {
  const { store, config } = ctx;
  const summary = emptyDrain();
  const maxWaitMs = opts.maxWaitMs ?? 120000;
  const maxJobs = opts.maxJobs ?? 100000;

  while (summary.processed < maxJobs) {
    if (opts.signal?.aborted) break;
    const now = ctx.now();
    const job = store.claimNextJob(now);
    if (!job) {
      const next = store.earliestQueuedJobTime();
      if (next === null) break;
      const wait = next - now;
      if (wait > maxWaitMs) break;
      if (wait > 0) await ctx.sleep(wait);
      continue;
    }
    const runId = job.runId ?? opts.fallbackRunId;
    try {
      const outcome = await processJob(ctx, job, runId);
      summary.processed++;
      if (outcome.status === 'applied') summary.applied++;
      else if (outcome.status === 'unchanged') summary.unchanged++;
      else if (outcome.status === 'email-gone') summary.gone++;
      else summary.duplicate++;
    } catch (err) {
      summary.processed++;
      summary.failed++;
      const updated = store.failJob(job.id, (err as Error).message, {
        now: ctx.now(),
        retryBaseMs: config.worker.retryBaseMs,
        retryMaxMs: config.worker.retryMaxMs,
      });
      if (updated.status === 'dead') summary.dead++;
    }
  }
  return summary;
}
