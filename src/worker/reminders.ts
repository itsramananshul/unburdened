// Reminders for incoming mail that needs a reply.
//
// When incoming mail is marked as needing a reply (the configured label, set by a rule, the
// model or the owner) and the owner sends no reply in that thread within `reminders.hours`,
// the scheduler puts it back in front of him: the email is added to Inbox if it left it and
// gets the keywords "$label:reminder" (configured prefix) and "$flagged". A reply from the
// owner (a message of the thread in the Sent mailbox) cancels the reminder. Removing the
// reminder keyword opts that thread out. Every step is audited and the change is undoable.

import type { ClassificationEmail } from '../mail/email.ts';
import { formatAddress } from '../mail/email.ts';
import type { ReminderRow } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { FLAGGED_KEYWORD, iso, labelKeyword, plainLine, reminderKeyword } from './autopilot-util.ts';

function timeOf(text: string | null | undefined): number | null {
  if (!text) return null;
  const t = Date.parse(text);
  return Number.isFinite(t) ? t : null;
}

/** True when the email carries the needs-reply label (from this decision or already as a keyword). */
export function needsReply(ctx: WorkerContext, label: string, acceptedLabels: string[], keywords: string[]): boolean {
  return acceptedLabels.includes(label) || keywords.includes(labelKeyword(ctx.config, label));
}

/** True when the thread has a message from the owner (in Sent) at or after `afterMs`. */
export function ownerRepliedInThread(ctx: WorkerContext, threadId: string | null, afterMs: number | null, sentIds: Set<string>, excludeEmailId?: string): boolean {
  if (!threadId || sentIds.size === 0) return false;
  for (const m of ctx.store.listMirrorsByThread(threadId)) {
    if (m.emailId === excludeEmailId) continue;
    if (!m.mailboxIds.some((id) => sentIds.has(id))) continue;
    const t = timeOf(m.receivedAt);
    if (afterMs === null || t === null || t >= afterMs) return true;
  }
  return false;
}

export interface ReminderScheduleOutcome {
  status: 'scheduled' | 'skipped';
  reminderId: number | null;
  reason: string;
}

export function scheduleReminder(ctx: WorkerContext, input: { email: ClassificationEmail; acceptedLabels: string[]; sentIds: Set<string> }): ReminderScheduleOutcome {
  const { store, config } = ctx;
  const email = input.email;
  const label = config.reminders.label;
  if (!needsReply(ctx, label, input.acceptedLabels, email.keywords)) return { status: 'skipped', reminderId: null, reason: 'no reply needed' };
  if (store.getReminderByEmail(email.id)) return { status: 'skipped', reminderId: null, reason: 'already scheduled' };
  const now = ctx.now();
  if (store.isReminderOptedOut(email.id, email.threadId)) {
    store.addAuditEvent({ kind: 'reminder-skipped', emailId: email.id, threadId: email.threadId, subject: email.subject, detail: { reason: 'opted-out' }, now });
    return { status: 'skipped', reminderId: null, reason: 'opted out' };
  }
  const receivedAt = timeOf(email.receivedAt);
  if (ownerRepliedInThread(ctx, email.threadId, receivedAt, input.sentIds, email.id)) {
    store.addAuditEvent({ kind: 'reminder-skipped', emailId: email.id, threadId: email.threadId, subject: email.subject, detail: { reason: 'owner-already-replied' }, now });
    return { status: 'skipped', reminderId: null, reason: 'owner already replied' };
  }
  const base = receivedAt !== null && receivedAt <= now ? receivedAt : now;
  const dueAt = base + Math.round(config.reminders.hours * 60 * 60 * 1000);
  const fromText = plainLine(email.from.map((a) => formatAddress(a)).join(', '), 300) || null;
  const id = store.insertReminder({ emailId: email.id, threadId: email.threadId, subject: email.subject || null, fromText, receivedAt, dueAt, now });
  store.addAuditEvent({
    kind: 'reminder-scheduled',
    emailId: email.id,
    threadId: email.threadId,
    subject: email.subject,
    detail: { reminderId: id, dueAt: iso(dueAt), hours: config.reminders.hours, label },
    now,
  });
  ctx.log(`reminder: scheduled for ${email.id} at ${iso(dueAt)}`);
  return { status: 'scheduled', reminderId: id, reason: `needs a reply (${label})` };
}

/**
 * Observe one email state: a message of the thread filed in Sent cancels pending reminders for
 * mail received before it; removing the reminder keyword opts the thread out.
 */
export function observeReminderState(
  ctx: WorkerContext,
  meta: { emailId: string; threadId: string | null; subject: string | null; keywords: string[]; mailboxIds: string[]; receivedAt?: string | null },
  prevKeywords: string[] | null,
  sentIds: Set<string>,
): void {
  const { store, config } = ctx;
  if (!config.reminders.enabled) return;
  const now = ctx.now();
  if (meta.threadId && meta.mailboxIds.some((id) => sentIds.has(id))) {
    const cancelled = store.cancelPendingRemindersForThread(meta.threadId, timeOf(meta.receivedAt ?? null), 'cancelled-reply', now);
    if (cancelled > 0) {
      store.addAuditEvent({
        kind: 'reminder-cancelled',
        emailId: meta.emailId,
        threadId: meta.threadId,
        subject: meta.subject,
        detail: { reason: 'owner-replied', cancelled, replyEmailId: meta.emailId },
        now,
      });
      ctx.log(`reminder: cancelled ${cancelled} reminder(s) in thread ${meta.threadId}: the owner replied`);
    }
  }
  if (prevKeywords) {
    const kw = reminderKeyword(config);
    if (prevKeywords.includes(kw) && !meta.keywords.includes(kw)) {
      // The opt-out is kept as a reminder row in state cancelled-optout (one per email).
      let row = store.getReminderByEmail(meta.emailId);
      if (!row) {
        store.insertReminder({ emailId: meta.emailId, threadId: meta.threadId, subject: meta.subject, fromText: null, receivedAt: null, dueAt: now, now });
        row = store.getReminderByEmail(meta.emailId);
      }
      if (row) store.markReminderStatus(row.id, 'cancelled-optout', now);
      const cancelled = meta.threadId ? store.cancelPendingRemindersForThread(meta.threadId, null, 'cancelled-optout', now) : 0;
      store.addAuditEvent({
        kind: 'reminder-optout',
        emailId: meta.emailId,
        threadId: meta.threadId,
        subject: meta.subject,
        detail: { keyword: kw, cancelled, reason: 'keyword-removed' },
        now,
      });
      ctx.log(`reminder: opted out of reminders for thread ${meta.threadId ?? meta.emailId}: ${kw} was removed`);
    }
  }
}

export type ReminderFireResult = 'notified' | 'cancelled' | 'gone';

/** Put a due reminder back in front of the owner. Safe to call again after a crash. */
export async function fireReminder(ctx: WorkerContext, row: ReminderRow, sentIds: Set<string>): Promise<ReminderFireResult> {
  const { mail, store, config } = ctx;
  const now = ctx.now();
  const meta = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
  if (!meta) {
    store.markReminderStatus(row.id, 'gone', now);
    store.addAuditEvent({ kind: 'reminder-gone', emailId: row.emailId, threadId: row.threadId, subject: row.subject, detail: { reminderId: row.id }, now });
    return 'gone';
  }
  const threadId = row.threadId ?? meta.threadId;
  if (store.isReminderOptedOut(row.emailId, threadId)) {
    store.markReminderStatus(row.id, 'cancelled-optout', now);
    store.addAuditEvent({ kind: 'reminder-cancelled', emailId: row.emailId, threadId, subject: meta.subject, detail: { reminderId: row.id, reason: 'optout' }, now });
    return 'cancelled';
  }
  if (ownerRepliedInThread(ctx, threadId, row.receivedAt, sentIds, row.emailId)) {
    store.markReminderStatus(row.id, 'cancelled-reply', now);
    store.addAuditEvent({ kind: 'reminder-cancelled', emailId: row.emailId, threadId, subject: meta.subject, detail: { reminderId: row.id, reason: 'owner-replied' }, now });
    return 'cancelled';
  }

  const inbox = await ctx.mailboxes.findByRole('inbox');
  const inboxId = inbox ? inbox.id : await ctx.mailboxes.ensurePath(['Inbox']);
  const kw = reminderKeyword(config);
  const addKeywords = [kw, FLAGGED_KEYWORD].filter((k) => !meta.keywords.includes(k));
  const addInbox = !meta.mailboxIds.includes(inboxId);
  const runId = store.createRun({ kind: 'reminder', params: { reminderId: row.id, emailId: row.emailId }, now: new Date(now) });

  if (addKeywords.length === 0 && !addInbox) {
    store.markReminderNotified(row.id, now);
    mirrorFromMeta(store, meta, undefined, now);
    store.addAuditEvent({ kind: 'reminder-notified', emailId: row.emailId, threadId, subject: meta.subject, detail: { reminderId: row.id, runId, recovered: true }, now });
    store.finishRun(runId, 'done', { reminderId: row.id, emailId: row.emailId, changeId: null, recovered: true }, null, new Date(now));
    return 'notified';
  }

  try {
    const changeId = store.insertPendingChange({
      runId,
      emailId: row.emailId,
      op: 'reminder',
      beforeKeywords: meta.keywords,
      beforeMailboxIds: meta.mailboxIds,
      afterKeywords: [...meta.keywords, ...addKeywords],
      afterMailboxIds: addInbox ? [...meta.mailboxIds, inboxId] : meta.mailboxIds,
      addedLabels: [],
      addedKeywords: addKeywords,
      addedMailboxIds: addInbox ? [inboxId] : [],
      reason: { source: 'reminder', reminderId: row.id, dueAt: iso(row.dueAt), keyword: kw, inboxMailboxId: inboxId, threadId, from: row.fromText },
      now,
    });
    try {
      if (addKeywords.length > 0) await mail.setKeywords(row.emailId, { add: addKeywords });
      if (addInbox) await mail.addToMailboxes(row.emailId, [inboxId]);
    } catch (err) {
      store.markChangeStatus(changeId, 'failed', (err as Error).message);
      throw err;
    }
    let fresh;
    try {
      fresh = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
    } catch (err) {
      throw new Error(`reminder was sent but could not be verified: ${(err as Error).message}`);
    }
    if (!fresh) {
      store.markChangeStatus(changeId, 'conflict', 'email disappeared after the reminder patch');
      store.finishRun(runId, 'failed', { reminderId: row.id, emailId: row.emailId, error: 'email disappeared' }, null, new Date(ctx.now()));
      store.markReminderStatus(row.id, 'gone', ctx.now());
      return 'gone';
    }
    const missing = [...addKeywords.filter((k) => !fresh.keywords.includes(k)), ...(addInbox && !fresh.mailboxIds.includes(inboxId) ? [inboxId] : [])];
    store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
    mirrorFromMeta(store, fresh, undefined, ctx.now());
    store.addAuditEvent({
      kind: 'reminder-notified',
      emailId: row.emailId,
      threadId,
      subject: fresh.subject,
      detail: { reminderId: row.id, dueAt: iso(row.dueAt), runId, changeId, keywords: addKeywords, inboxMailboxId: inboxId },
      now: ctx.now(),
    });
    store.markReminderNotified(row.id, ctx.now());
    store.finishRun(runId, 'done', { reminderId: row.id, emailId: row.emailId, changeId }, null, new Date(ctx.now()));
    ctx.log(`reminder: ${row.emailId} put back in Inbox with ${kw}`);
    return 'notified';
  } catch (err) {
    try {
      store.finishRun(runId, 'failed', { reminderId: row.id, emailId: row.emailId, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}
