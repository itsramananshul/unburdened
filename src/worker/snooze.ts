// Snooze through ordinary mail folders.
//
// When snooze is enabled the worker makes sure the configured folders exist, e.g.
// Snoozed/Later Today, Snoozed/Tomorrow, ... When the user moves an email into one of
// them (in any client) the move is observed during sync and a wake time is recorded in
// SQLite. At that time the scheduler moves the email back to Inbox (adding Inbox and
// removing it from the Snoozed folder), removes "$seen" so it shows as unread, and adds
// the keyword "$label:snoozed" (using the configured keyword prefix). Moving the email out of the Snoozed folder before
// the wake time cancels the snooze. Snoozes live in SQLite, so they survive restarts.

import type { AppConfig, SnoozeOptionConfig } from '../config.ts';
import type { EmailMeta } from '../mail/email.ts';
import type { SnoozeRow } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { iso, returnedSnoozeKeyword, SEEN_KEYWORD } from './autopilot-util.ts';
import { computeSnoozeWakeAt } from './time.ts';

export interface SnoozeFolders {
  byMailboxId: Map<string, SnoozeOptionConfig>;
  byOptionId: Map<string, { option: SnoozeOptionConfig; mailboxId: string }>;
}

function snoozePath(config: AppConfig, option: SnoozeOptionConfig): string[] {
  return [config.snooze.parent, option.name];
}

/** Ensure the Snoozed parent and one folder per configured option exist; return id mappings. */
export async function ensureSnoozeFolders(ctx: WorkerContext): Promise<SnoozeFolders> {
  const folders: SnoozeFolders = { byMailboxId: new Map(), byOptionId: new Map() };
  if (!ctx.config.snooze.enabled) return folders;
  for (const option of ctx.config.snooze.options) {
    const mailboxId = await ctx.mailboxes.ensurePath(snoozePath(ctx.config, option));
    folders.byMailboxId.set(mailboxId, option);
    folders.byOptionId.set(option.id, { option, mailboxId });
  }
  return folders;
}

export interface SnoozeObservation {
  emailId: string;
  subject: string | null;
  mailboxIds: string[];
}

/**
 * Watch one observed email state: moving into a Snoozed folder records (or reschedules)
 * a snooze; moving out of all Snoozed folders cancels a pending snooze.
 */
export function observeSnoozeState(ctx: WorkerContext, obs: SnoozeObservation, folders: SnoozeFolders): void {
  const { store, config } = ctx;
  if (!config.snooze.enabled) return;
  const now = ctx.now();
  let hit: { mailboxId: string; option: SnoozeOptionConfig } | null = null;
  for (const id of obs.mailboxIds) {
    const option = folders.byMailboxId.get(id);
    if (option) {
      hit = { mailboxId: id, option };
      break;
    }
  }
  const pending = store.getPendingSnoozeForEmail(obs.emailId);
  if (hit) {
    if (pending && pending.mailboxId === hit.mailboxId && pending.optionId === hit.option.id) return;
    const wakeAt = computeSnoozeWakeAt(hit.option, now, config.timezone);
    if (pending) {
      store.rescheduleSnooze(pending.id, { mailboxId: hit.mailboxId, optionId: hit.option.id, wakeAt, subject: obs.subject ?? null, now });
      store.addAuditEvent({
        kind: 'snooze-rescheduled',
        emailId: obs.emailId,
        subject: obs.subject,
        detail: { snoozeId: pending.id, optionId: hit.option.id, previousOptionId: pending.optionId, mailboxId: hit.mailboxId, wakeAt: iso(wakeAt) },
        now,
      });
    } else {
      const id = store.insertSnooze({ emailId: obs.emailId, mailboxId: hit.mailboxId, optionId: hit.option.id, wakeAt, subject: obs.subject ?? null, now });
      store.addAuditEvent({
        kind: 'snoozed',
        emailId: obs.emailId,
        subject: obs.subject,
        detail: { snoozeId: id, optionId: hit.option.id, mailboxId: hit.mailboxId, wakeAt: iso(wakeAt) },
        now,
      });
    }
    return;
  }
  if (pending) {
    store.cancelSnooze(pending.id, now);
    store.addAuditEvent({
      kind: 'snooze-cancelled',
      emailId: obs.emailId,
      subject: obs.subject,
      detail: { snoozeId: pending.id, optionId: pending.optionId, reason: 'moved-out-early' },
      now,
    });
  }
}

export type SnoozeFireResult = 'returned' | 'cancelled' | 'gone';

/** Bring a due snooze (status 'firing') back to Inbox. Safe to call again after a crash. */
export async function fireSnooze(ctx: WorkerContext, row: SnoozeRow): Promise<SnoozeFireResult> {
  const { mail, store, config } = ctx;
  const now = ctx.now();
  const meta = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
  if (!meta) {
    store.markSnoozeStatus(row.id, 'gone', now);
    store.addAuditEvent({ kind: 'snooze-gone', emailId: row.emailId, subject: row.subject, detail: { snoozeId: row.id, optionId: row.optionId }, now });
    return 'gone';
  }

  // Which mailboxes count as snooze folders right now (ids may differ if folders were recreated).
  const snoozeIds = new Set<string>([row.mailboxId]);
  for (const option of config.snooze.options) {
    const id = await ctx.mailboxes.findPath(snoozePath(config, option));
    if (id) snoozeIds.add(id);
  }
  const stillInSnooze = meta.mailboxIds.filter((id) => snoozeIds.has(id));
  if (stillInSnooze.length === 0) {
    store.markSnoozeStatus(row.id, 'cancelled', now);
    store.addAuditEvent({
      kind: 'snooze-cancelled',
      emailId: row.emailId,
      subject: meta.subject,
      detail: { snoozeId: row.id, optionId: row.optionId, reason: 'moved-out-early' },
      now,
    });
    return 'cancelled';
  }

  const inbox = await ctx.mailboxes.findByRole('inbox');
  const inboxId = inbox ? inbox.id : await ctx.mailboxes.ensurePath(['Inbox']);
  const kwReturned = returnedSnoozeKeyword(config);
  const curKw = meta.keywords;
  const addInbox = !meta.mailboxIds.includes(inboxId);
  const removeMailboxes = stillInSnooze.filter((id) => id !== inboxId);
  const addKeyword = !curKw.includes(kwReturned);
  const removeKeywords = curKw.includes(SEEN_KEYWORD) ? [SEEN_KEYWORD] : [];

  const runId = store.createRun({ kind: 'snooze', params: { snoozeId: row.id, emailId: row.emailId, optionId: row.optionId }, now: new Date(now) });

  if (!addInbox && removeMailboxes.length === 0 && !addKeyword && removeKeywords.length === 0) {
    // Already in the returned state (e.g. recovered after a crash between patch and bookkeeping).
    store.markSnoozeReturned(row.id, now);
    mirrorFromMeta(store, meta, undefined, now);
    store.addAuditEvent({
      kind: 'snooze-returned',
      emailId: row.emailId,
      subject: meta.subject,
      detail: { snoozeId: row.id, optionId: row.optionId, wakeAt: iso(row.wakeAt), runId, recovered: true },
      now,
    });
    store.finishRun(runId, 'done', { snoozeId: row.id, emailId: row.emailId, optionId: row.optionId, changeId: null, recovered: true }, null, new Date(now));
    return 'returned';
  }

  const afterKeywords = [...new Set([...curKw.filter((k) => !removeKeywords.includes(k)), ...(addKeyword ? [kwReturned] : [])])];
  const afterMailboxIds = [...new Set([...meta.mailboxIds.filter((id) => !removeMailboxes.includes(id)), ...(addInbox ? [inboxId] : [])])];

  try {
    const changeId = store.insertPendingChange({
      runId,
      emailId: row.emailId,
      op: 'snooze',
      beforeKeywords: meta.keywords,
      beforeMailboxIds: meta.mailboxIds,
      afterKeywords,
      afterMailboxIds,
      addedLabels: [],
      addedKeywords: addKeyword ? [kwReturned] : [],
      addedMailboxIds: addInbox ? [inboxId] : [],
      removedKeywords: removeKeywords,
      removedMailboxIds: removeMailboxes,
      reason: {
        source: 'snooze',
        snoozeId: row.id,
        optionId: row.optionId,
        wakeAt: iso(row.wakeAt),
        mailboxId: row.mailboxId,
        inboxMailboxId: inboxId,
      },
      now,
    });

    try {
      // Add Inbox before leaving the Snoozed folder so the email is never in zero mailboxes.
      if (addInbox) await mail.addToMailboxes(row.emailId, [inboxId]);
      if (removeMailboxes.length > 0) await mail.removeFromMailboxes(row.emailId, removeMailboxes);
      if (addKeyword || removeKeywords.length > 0) {
        await mail.setKeywords(row.emailId, {
          ...(addKeyword ? { add: [kwReturned] } : {}),
          ...(removeKeywords.length > 0 ? { remove: removeKeywords } : {}),
        });
      }
    } catch (err) {
      store.markChangeStatus(changeId, 'failed', (err as Error).message);
      throw err;
    }

    let fresh: EmailMeta | undefined;
    try {
      fresh = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
    } catch (err) {
      throw new Error(`snooze return was sent but could not be verified: ${(err as Error).message}`);
    }
    if (!fresh) {
      store.markChangeStatus(changeId, 'conflict', 'email disappeared after the snooze patch');
      store.finishRun(runId, 'failed', { snoozeId: row.id, emailId: row.emailId, error: 'email disappeared' }, null, new Date(ctx.now()));
      store.markSnoozeStatus(row.id, 'gone', ctx.now());
      return 'gone';
    }
    const missing: string[] = [];
    if (addInbox && !fresh.mailboxIds.includes(inboxId)) missing.push(inboxId);
    if (addKeyword && !fresh.keywords.includes(kwReturned)) missing.push(kwReturned);
    for (const id of removeMailboxes) if (fresh.mailboxIds.includes(id)) missing.push(`still in ${id}`);
    for (const k of removeKeywords) if (fresh.keywords.includes(k)) missing.push(`still has ${k}`);
    store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
    mirrorFromMeta(store, fresh, undefined, ctx.now());
    store.addAuditEvent({
      kind: 'snooze-returned',
      emailId: row.emailId,
      subject: fresh.subject,
      detail: { snoozeId: row.id, optionId: row.optionId, wakeAt: iso(row.wakeAt), runId, changeId, inboxMailboxId: inboxId },
      now: ctx.now(),
    });
    store.markSnoozeReturned(row.id, ctx.now());
    store.finishRun(runId, 'done', { snoozeId: row.id, emailId: row.emailId, optionId: row.optionId, changeId }, null, new Date(ctx.now()));
    ctx.log(`snooze: returned ${row.emailId} to Inbox (${row.optionId}, wake ${iso(row.wakeAt)})`);
    return 'returned';
  } catch (err) {
    try {
      store.finishRun(runId, 'failed', { snoozeId: row.id, emailId: row.emailId, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}
