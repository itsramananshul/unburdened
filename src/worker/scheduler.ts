// One durable scheduler for snoozes, follow-up reminders, reply reminders and the daily briefing.
//
// Due rows are claimed in a SQLite transaction (status 'firing') before any server call,
// so a crash can neither lose a reminder nor fire it twice: after a restart, rows left in
// 'firing' are resumed and each action checks the server state before patching, then marks
// the row done only after the change is verified. Failures put the row back to 'pending'
// so the next tick retries.

import type { WorkerContext } from './context.ts';
import { briefingIsDue, briefingTimeToday, nextBriefingWake, runBriefing } from './briefing.ts';
import { fireFollowUp, sentMailboxIds } from './followup.ts';
import { fireReminder } from './reminders.ts';
import { fireSnooze } from './snooze.ts';
import { localDateKey } from './time.ts';

export interface SchedulerSummary {
  snoozesClaimed: number;
  snoozesReturned: number;
  snoozesCancelled: number;
  snoozesFailed: number;
  followUpsClaimed: number;
  followUpsNotified: number;
  followUpsCancelled: number;
  followUpsFailed: number;
  remindersClaimed: number;
  remindersNotified: number;
  remindersCancelled: number;
  remindersFailed: number;
  briefing: 'created' | 'exists' | 'failed' | null;
}

export function emptySchedulerSummary(): SchedulerSummary {
  return {
    snoozesClaimed: 0,
    snoozesReturned: 0,
    snoozesCancelled: 0,
    snoozesFailed: 0,
    followUpsClaimed: 0,
    followUpsNotified: 0,
    followUpsCancelled: 0,
    followUpsFailed: 0,
    remindersClaimed: 0,
    remindersNotified: 0,
    remindersCancelled: 0,
    remindersFailed: 0,
    briefing: null,
  };
}

const BRIEFING_RETRY_DELAY_MS = 60_000;

export async function runScheduler(ctx: WorkerContext): Promise<SchedulerSummary> {
  const { store, config } = ctx;
  const summary = emptySchedulerSummary();
  const now = ctx.now();

  if (config.snooze.enabled) {
    const claimed = store.claimDueSnoozes(now);
    summary.snoozesClaimed = claimed.length;
    const byId = new Map<number, (typeof claimed)[number]>();
    for (const r of store.listFiringSnoozes()) byId.set(r.id, r);
    for (const r of claimed) byId.set(r.id, r);
    const rows = [...byId.values()].sort((a, b) => a.wakeAt - b.wakeAt || a.id - b.id);
    for (const row of rows) {
      try {
        const res = await fireSnooze(ctx, row);
        if (res === 'returned') summary.snoozesReturned++;
        else if (res === 'cancelled') summary.snoozesCancelled++;
        else summary.snoozesCancelled++;
      } catch (err) {
        summary.snoozesFailed++;
        try {
          store.markSnoozeStatus(row.id, 'pending', ctx.now());
        } catch {
          /* ignore */
        }
        ctx.log(`scheduler: snooze ${row.id} failed: ${(err as Error).message}`);
      }
    }
  }

  if (config.followUps.enabled) {
    const claimed = store.claimDueFollowUps(now);
    summary.followUpsClaimed = claimed.length;
    const byId = new Map<number, (typeof claimed)[number]>();
    for (const r of store.listFiringFollowUps()) byId.set(r.id, r);
    for (const r of claimed) byId.set(r.id, r);
    const rows = [...byId.values()].sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
    for (const row of rows) {
      try {
        const res = await fireFollowUp(ctx, row);
        if (res === 'notified') summary.followUpsNotified++;
        else summary.followUpsCancelled++;
      } catch (err) {
        summary.followUpsFailed++;
        try {
          store.markFollowUpStatus(row.id, 'pending', ctx.now());
        } catch {
          /* ignore */
        }
        ctx.log(`scheduler: follow-up ${row.id} failed: ${(err as Error).message}`);
      }
    }
  }

  if (config.reminders.enabled) {
    const claimed = store.claimDueReminders(now);
    summary.remindersClaimed = claimed.length;
    const byId = new Map<number, (typeof claimed)[number]>();
    for (const r of store.listFiringReminders()) byId.set(r.id, r);
    for (const r of claimed) byId.set(r.id, r);
    const rows = [...byId.values()].sort((a, b) => a.dueAt - b.dueAt || a.id - b.id);
    const sentIds = rows.length > 0 ? await sentMailboxIds(ctx) : new Set<string>();
    for (const row of rows) {
      try {
        const res = await fireReminder(ctx, row, sentIds);
        if (res === 'notified') summary.remindersNotified++;
        else summary.remindersCancelled++;
      } catch (err) {
        summary.remindersFailed++;
        try {
          store.markReminderStatus(row.id, 'pending', ctx.now());
        } catch {
          /* ignore */
        }
        ctx.log(`scheduler: reminder ${row.id} failed: ${(err as Error).message}`);
      }
    }
  }

  if (config.briefing.enabled && briefingIsDue(now, config.briefing, config.timezone)) {
    const localDate = localDateKey(now, config.timezone);
    const existing = store.getBriefing(localDate);
    const retryTooSoon = existing?.status === 'failed' && now < existing.updatedAt + BRIEFING_RETRY_DELAY_MS;
    if (existing?.status !== 'created' && !retryTooSoon) {
      const res = await runBriefing(ctx);
      if (res.status === 'created') summary.briefing = 'created';
      else if (res.status === 'exists') summary.briefing = 'exists';
      else if (res.status === 'failed') summary.briefing = 'failed';
    }
  }

  return summary;
}

/**
 * Earliest time (ms) at which the scheduler has something to do, or null when nothing is
 * scheduled. Used by the long-running worker to wake up on time without polling.
 */
export function nextAutopilotDue(ctx: WorkerContext): number | null {
  const { store, config } = ctx;
  const now = ctx.now();
  const targets: number[] = [];
  if (config.snooze.enabled) {
    const next = store.nextSnoozeDue();
    if (next !== null) targets.push(next);
    if (store.listFiringSnoozes().length > 0) targets.push(now);
  }
  if (config.followUps.enabled) {
    const next = store.nextFollowUpDue();
    if (next !== null) targets.push(next);
    if (store.listFiringFollowUps().length > 0) targets.push(now);
  }
  if (config.reminders.enabled) {
    const next = store.nextReminderDue();
    if (next !== null) targets.push(next);
    if (store.listFiringReminders().length > 0) targets.push(now);
  }
  if (config.briefing.enabled) {
    const localDate = localDateKey(now, config.timezone);
    const row = store.getBriefing(localDate);
    if (row?.status === 'created') {
      targets.push(nextBriefingWake(now, config.briefing, config.timezone));
    } else if (row?.status === 'failed') {
      targets.push(Math.max(now, row.updatedAt + BRIEFING_RETRY_DELAY_MS));
    } else {
      const due = briefingTimeToday(now, config.briefing, config.timezone);
      targets.push(due > now ? due : now);
    }
  }
  return targets.length > 0 ? Math.min(...targets) : null;
}
