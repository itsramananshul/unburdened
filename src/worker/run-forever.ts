// Long-running worker loop: sync on change notifications from the mail backend (if it
// supports them), retry due jobs on their backoff schedule, and run a full reconciliation
// periodically (also the safety net for missed notifications or broken watch streams).

import type { WorkerContext } from './context.ts';
import { nextAutopilotDue } from './scheduler.ts';
import type { SchedulerSummary } from './scheduler.ts';
import { SyncEngine } from './sync.ts';

function schedulerLog(s: SchedulerSummary): string | null {
  const parts: string[] = [];
  if (s.snoozesClaimed > 0) parts.push(`snoozes=${s.snoozesReturned + s.snoozesCancelled}/${s.snoozesClaimed}`);
  if (s.followUpsClaimed > 0) parts.push(`followups=${s.followUpsNotified + s.followUpsCancelled}/${s.followUpsClaimed}`);
  if (s.remindersClaimed > 0) parts.push(`reminders=${s.remindersNotified + s.remindersCancelled}/${s.remindersClaimed}`);
  if (s.briefing !== null) parts.push(`briefing=${s.briefing}`);
  return parts.length > 0 ? `scheduler: ${parts.join(' ')}` : null;
}

export interface WorkerHandle {
  engine: SyncEngine;
  stop: () => Promise<void>;
  done: Promise<void>;
}

export interface StartWorkerOptions {
  onLog?: (message: string) => void;
  reconcileIntervalMs?: number;
}

export function startWorker(ctx: WorkerContext, opts: StartWorkerOptions = {}): WorkerHandle {
  const log = opts.onLog ?? (() => undefined);
  const interval = Math.max(50, opts.reconcileIntervalMs ?? ctx.config.jmap.reconcileIntervalMs);
  const engine = new SyncEngine(ctx);
  const abort = new AbortController();
  let pushDirty = false;
  let wake: (() => void) | null = null;
  let nextReconcile = ctx.now() + interval;

  const wakeUp = () => {
    const w = wake;
    wake = null;
    if (w) w();
  };

  const push = ctx.mail.watchChanges({
    onChange: () => {
      pushDirty = true;
      wakeUp();
    },
    onStatus: (s) => log(s.connected ? 'push: connected' : `push: disconnected${s.error ? ` (${s.error})` : ''}`),
  });

  const waitUntil = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (abort.signal.aborted) {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
      const t = setTimeout(() => {
        abort.signal.removeEventListener('abort', onAbort);
        wake = null;
        resolve();
      }, Math.max(0, ms));
      wake = () => {
        clearTimeout(t);
        abort.signal.removeEventListener('abort', onAbort);
        resolve();
      };
      abort.signal.addEventListener('abort', onAbort, { once: true });
    });

  const loop = async (): Promise<void> => {
    try {
      const first = await engine.runCycle();
      log(
        `sync: run ${first.runId} ${first.status}${first.initialBaseline ? ' (initial baseline)' : ''} created=${first.created} updated=${first.updated} corrections=${first.corrections} enqueued=${first.enqueued} applied=${first.drain.applied}${first.error ? ` error=${first.error}` : ''}`,
      );
    } catch (err) {
      log(`sync: initial cycle failed: ${(err as Error).message}`);
    }
    if (abort.signal.aborted) return;
    push.start();
    await push.waitUntilConnected(5000).catch(() => undefined);

    while (!abort.signal.aborted) {
      try {
        if (pushDirty) {
          // Brief debounce so a burst of push events becomes one sync cycle: clear the flag,
          // wait 50ms of quiet, and only run once no further event arrived during the wait.
          pushDirty = false;
          await waitUntil(50);
          if (abort.signal.aborted) break;
          if (pushDirty) continue;
          const r = await engine.runCycle();
          log(
            `sync: run ${r.runId} ${r.status} created=${r.created} updated=${r.updated} destroyed=${r.destroyed} corrections=${r.corrections} enqueued=${r.enqueued} applied=${r.drain.applied}${r.error ? ` error=${r.error}` : ''}`,
          );
          continue;
        }
        const due = await engine.runDueJobs();
        if (due) {
          if (due.processed > 0) log(`retry: processed=${due.processed} applied=${due.applied} failed=${due.failed} dead=${due.dead}`);
          continue;
        }
        const sched = await engine.runSchedulerIfDue();
        if (sched) {
          const line = schedulerLog(sched);
          if (line) log(line);
          continue;
        }
        if (ctx.now() >= nextReconcile) {
          nextReconcile = ctx.now() + interval;
          const r = await engine.runReconcile();
          log(`reconcile: run ${r.runId} ${r.status}${r.error ? ` error=${r.error}` : ''}`);
          continue;
        }
      } catch (err) {
        log(`worker error: ${(err as Error).message}`);
        if (abort.signal.aborted) break;
      }
      const targets = [nextReconcile];
      const nextJob = ctx.store.earliestQueuedJobTime();
      if (nextJob !== null) targets.push(nextJob);
      const nextAutopilot = nextAutopilotDue(ctx);
      if (nextAutopilot !== null) targets.push(nextAutopilot);
      if (pushDirty) targets.push(ctx.now());
      const wait = Math.min(Math.max(0, Math.min(...targets) - ctx.now()), 5000);
      await waitUntil(wait);
    }
  };

  const done = loop()
    .catch((err) => {
      log(`worker stopped with error: ${(err as Error).message}`);
    })
    .finally(async () => {
      await push.stop().catch(() => undefined);
    });

  return {
    engine,
    done,
    stop: async () => {
      abort.abort();
      wakeUp();
      await done;
    },
  };
}
