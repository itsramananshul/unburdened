// Follow-up reminders.
//
// Sent mail (anything filed in the mailbox with role "sent") is checked by rules and,
// when no rule matches, by the model to decide whether it asks a question or makes a
// request that expects a reply. If so, and no reply arrives in the same thread within
// the configured number of business days, the scheduler puts the sent email back in
// front of the user by adding it to Inbox with the keyword "$label:follow-up" (using the configured keyword prefix). A reply
// cancels the pending reminder. Removing that keyword in any client opts the thread out.
// Every decision and action is audited.

import type { ClassificationEmail } from '../mail/email.ts';
import { formatAddress } from '../mail/email.ts';
import { buildFollowUpMessages } from '../classify/prompt.ts';
import { parseFollowUpOutput } from '../classify/parse.ts';
import { matchesRuleMatch } from '../classify/rules.ts';
import type { FollowUpRow } from '../store/store.ts';
import { mirrorFromMeta } from './apply.ts';
import type { WorkerContext } from './context.ts';
import { followUpKeyword, iso, plainLine } from './autopilot-util.ts';
import { addBusinessDays } from './time.ts';

export async function sentMailboxIds(ctx: WorkerContext): Promise<Set<string>> {
  const sent = await ctx.mailboxes.findByRole('sent');
  return sent ? new Set([sent.id]) : new Set<string>();
}

export function replyInThreadExists(ctx: WorkerContext, threadId: string | null, excludeEmailId: string, sentIds: Set<string>): boolean {
  if (!threadId || sentIds.size === 0) return false;
  for (const m of ctx.store.listMirrorsByThread(threadId)) {
    if (m.emailId === excludeEmailId) continue;
    const isSent = m.mailboxIds.some((id) => sentIds.has(id));
    if (!isSent) return true;
  }
  return false;
}

export interface FollowUpObservation {
  emailId: string;
  threadId: string | null;
  subject: string | null;
  keywords: string[];
  mailboxIds: string[];
}

/**
 * Observe one email state for follow-up purposes: a non-sent email appearing in a
 * thread cancels pending follow-ups; removing our follow-up keyword opts the thread out.
 */
export function observeFollowUpState(
  ctx: WorkerContext,
  meta: FollowUpObservation,
  prevKeywords: string[] | null,
  sentIds: Set<string>,
): void {
  const { store, config } = ctx;
  if (!config.followUps.enabled) return;
  const now = ctx.now();

  if (meta.threadId && sentIds.size > 0 && !meta.mailboxIds.some((id) => sentIds.has(id))) {
    const cancelled = store.cancelPendingFollowUpsForThread(meta.threadId, 'cancelled-reply', now);
    if (cancelled > 0) {
      store.addAuditEvent({
        kind: 'followup-cancelled',
        emailId: meta.emailId,
        threadId: meta.threadId,
        subject: meta.subject,
        detail: { reason: 'reply-received', cancelled, replyEmailId: meta.emailId },
        now,
      });
      ctx.log(`follow-up: cancelled ${cancelled} reminder(s) in thread ${meta.threadId}: reply received`);
    }
  }

  if (prevKeywords) {
    const kw = followUpKeyword(config);
    if (prevKeywords.includes(kw) && !meta.keywords.includes(kw)) {
      store.addFollowUpOptout({ emailId: meta.emailId, threadId: meta.threadId, now });
      const cancelledByEmail = store.cancelPendingFollowUpForEmail(meta.emailId, 'cancelled-optout', now);
      const cancelledByThread = meta.threadId ? store.cancelPendingFollowUpsForThread(meta.threadId, 'cancelled-optout', now) : 0;
      store.addAuditEvent({
        kind: 'followup-optout',
        emailId: meta.emailId,
        threadId: meta.threadId,
        subject: meta.subject,
        detail: { keyword: kw, cancelled: cancelledByEmail + cancelledByThread, reason: 'keyword-removed' },
        now,
      });
      ctx.log(`follow-up: opted out of reminders for thread ${meta.threadId ?? meta.emailId}: user removed ${kw}`);
    }
  }
}

export interface FollowUpEvalOutcome {
  status: 'scheduled' | 'skipped' | 'not-sent';
  followUpId: number | null;
  reason: string;
}

export async function evaluateFollowUp(
  ctx: WorkerContext,
  input: { email: ClassificationEmail; contentHash: string; sentIds: Set<string> },
): Promise<FollowUpEvalOutcome> {
  const { store, config } = ctx;
  const email = input.email;
  if (!config.followUps.enabled) return { status: 'skipped', followUpId: null, reason: 'follow-ups disabled' };
  if (!email.mailboxIds.some((id) => input.sentIds.has(id))) return { status: 'skipped', followUpId: null, reason: 'not in sent mailbox' };
  if (store.getFollowUpByEmail(email.id)) return { status: 'skipped', followUpId: null, reason: 'already evaluated' };
  const now = ctx.now();

  if (store.isFollowUpOptedOut(email.id, email.threadId)) {
    store.addAuditEvent({
      kind: 'followup-evaluated',
      emailId: email.id,
      threadId: email.threadId,
      subject: email.subject,
      detail: { asks: false, source: 'optout', reason: 'thread or email opted out' },
      now,
    });
    return { status: 'skipped', followUpId: null, reason: 'opted out' };
  }

  let asks = false;
  let confidence = 0;
  let reason = '';
  let source: 'rule' | 'model' | 'default' = 'model';
  let ruleId: string | null = null;
  let matchedRule = false;
  for (const rule of config.followUps.rules) {
    if (!matchesRuleMatch(rule.match, email)) continue;
    matchedRule = true;
    asks = rule.asks;
    confidence = 1;
    source = 'rule';
    ruleId = rule.id;
    reason = plainLine(rule.reason ?? `matched follow-up rule ${rule.id}`, 300);
    break;
  }
  if (!matchedRule) {
    const messages = buildFollowUpMessages(email, config.ai.maxBodyChars);
    const res = await ctx.provider.classify({ task: 'followup', email, messages, allowedLabelIds: [] });
    const parsed = parseFollowUpOutput(res.raw);
    if (!parsed.ok) throw new Error(`follow-up model output was invalid: ${parsed.error}`);
    if (parsed.confidence < config.followUps.minConfidence) {
      asks = false;
      confidence = parsed.confidence;
      source = 'default';
      reason = `below confidence threshold (${parsed.confidence} < ${config.followUps.minConfidence})`;
    } else {
      asks = parsed.asks;
      confidence = parsed.confidence;
      reason = plainLine(parsed.reason, 300) || (parsed.asks ? 'asks a question or makes a request' : 'does not ask for a reply');
    }
  }

  if (!asks) {
    store.addAuditEvent({
      kind: 'followup-evaluated',
      emailId: email.id,
      threadId: email.threadId,
      subject: email.subject,
      detail: { asks: false, confidence, source, reason, ruleId },
      now,
    });
    return { status: 'skipped', followUpId: null, reason };
  }

  if (replyInThreadExists(ctx, email.threadId, email.id, input.sentIds)) {
    store.addAuditEvent({
      kind: 'followup-evaluated',
      emailId: email.id,
      threadId: email.threadId,
      subject: email.subject,
      detail: { asks: true, confidence, source, reason, ruleId, scheduled: false, skipReason: 'reply-already-arrived' },
      now,
    });
    return { status: 'skipped', followUpId: null, reason: 'reply already arrived' };
  }

  const baseText = email.sentAt ?? email.receivedAt;
  const parsedBase = baseText ? Date.parse(baseText) : NaN;
  const baseMs = Number.isFinite(parsedBase) ? parsedBase : now;
  const dueAt = addBusinessDays(baseMs, config.followUps.businessDays, config.timezone);
  const toText = plainLine(email.to.map((a) => formatAddress(a)).join(', '), 500) || null;
  const id = store.insertFollowUp({
    emailId: email.id,
    threadId: email.threadId,
    contentHash: input.contentHash,
    subject: email.subject || null,
    toText,
    asks: true,
    confidence,
    reason,
    dueAt,
    now,
  });
  store.addAuditEvent({
    kind: 'followup-scheduled',
    emailId: email.id,
    threadId: email.threadId,
    subject: email.subject,
    detail: { followUpId: id, dueAt: iso(dueAt), businessDays: config.followUps.businessDays, confidence, source, reason, ruleId },
    now,
  });
  ctx.log(`follow-up: scheduled reminder for ${email.id} at ${iso(dueAt)} (${reason})`);
  return { status: 'scheduled', followUpId: id, reason };
}

export type FollowUpFireResult = 'notified' | 'cancelled' | 'gone';

/** Put a due follow-up back in front of the user. Safe to call again after a crash. */
export async function fireFollowUp(ctx: WorkerContext, row: FollowUpRow): Promise<FollowUpFireResult> {
  const { mail, store, config } = ctx;
  const now = ctx.now();
  const meta = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
  if (!meta) {
    store.markFollowUpStatus(row.id, 'gone', now);
    store.addAuditEvent({ kind: 'followup-gone', emailId: row.emailId, threadId: row.threadId, subject: row.subject, detail: { followUpId: row.id }, now });
    return 'gone';
  }
  const threadId = row.threadId ?? meta.threadId;
  if (store.isFollowUpOptedOut(row.emailId, threadId)) {
    store.markFollowUpStatus(row.id, 'cancelled-optout', now);
    store.addAuditEvent({ kind: 'followup-cancelled', emailId: row.emailId, threadId, subject: meta.subject, detail: { followUpId: row.id, reason: 'optout' }, now });
    return 'cancelled';
  }
  const sentIds = await sentMailboxIds(ctx);
  if (replyInThreadExists(ctx, threadId, row.emailId, sentIds)) {
    store.markFollowUpStatus(row.id, 'cancelled-reply', now);
    store.addAuditEvent({ kind: 'followup-cancelled', emailId: row.emailId, threadId, subject: meta.subject, detail: { followUpId: row.id, reason: 'reply-received' }, now });
    return 'cancelled';
  }

  const inbox = await ctx.mailboxes.findByRole('inbox');
  const inboxId = inbox ? inbox.id : await ctx.mailboxes.ensurePath(['Inbox']);
  const kw = followUpKeyword(config);
  const addInbox = !meta.mailboxIds.includes(inboxId);
  const addKeyword = !meta.keywords.includes(kw);
  const runId = store.createRun({ kind: 'followup', params: { followUpId: row.id, emailId: row.emailId }, now: new Date(now) });

  if (!addInbox && !addKeyword) {
    // Already in the notified state (e.g. recovered after a crash between patch and bookkeeping).
    store.markFollowUpNotified(row.id, now);
    mirrorFromMeta(store, meta, undefined, now);
    store.addAuditEvent({
      kind: 'followup-notified',
      emailId: row.emailId,
      threadId,
      subject: meta.subject,
      detail: { followUpId: row.id, dueAt: iso(row.dueAt), runId, recovered: true },
      now,
    });
    store.finishRun(runId, 'done', { followUpId: row.id, emailId: row.emailId, changeId: null, recovered: true }, null, new Date(now));
    return 'notified';
  }

  try {
    const changeId = store.insertPendingChange({
      runId,
      emailId: row.emailId,
      op: 'followup',
      beforeKeywords: meta.keywords,
      beforeMailboxIds: meta.mailboxIds,
      afterKeywords: addKeyword ? [...meta.keywords, kw] : meta.keywords,
      afterMailboxIds: addInbox ? [...meta.mailboxIds, inboxId] : meta.mailboxIds,
      addedLabels: [],
      addedKeywords: addKeyword ? [kw] : [],
      addedMailboxIds: addInbox ? [inboxId] : [],
      reason: {
        source: 'followup',
        followUpId: row.id,
        dueAt: iso(row.dueAt),
        confidence: row.confidence,
        reason: row.reason,
        keyword: kw,
        inboxMailboxId: inboxId,
        threadId,
        to: row.toText,
      },
      now,
    });

    try {
      if (addKeyword) await mail.setKeywords(row.emailId, { add: [kw] });
      if (addInbox) await mail.addToMailboxes(row.emailId, [inboxId]);
    } catch (err) {
      store.markChangeStatus(changeId, 'failed', (err as Error).message);
      throw err;
    }

    let fresh;
    try {
      fresh = (await mail.getEmailMeta([row.emailId])).get(row.emailId);
    } catch (err) {
      throw new Error(`follow-up reminder was sent but could not be verified: ${(err as Error).message}`);
    }
    if (!fresh) {
      store.markChangeStatus(changeId, 'conflict', 'email disappeared after the follow-up patch');
      store.finishRun(runId, 'failed', { followUpId: row.id, emailId: row.emailId, error: 'email disappeared' }, null, new Date(ctx.now()));
      store.markFollowUpStatus(row.id, 'gone', ctx.now());
      return 'gone';
    }
    const missing: string[] = [];
    if (addInbox && !fresh.mailboxIds.includes(inboxId)) missing.push(inboxId);
    if (addKeyword && !fresh.keywords.includes(kw)) missing.push(kw);
    store.markChangeApplied(changeId, { keywords: fresh.keywords, mailboxIds: fresh.mailboxIds }, missing.length > 0 ? `not observed after set: ${missing.join(', ')}` : null, ctx.now());
    mirrorFromMeta(store, fresh, undefined, ctx.now());
    store.addAuditEvent({
      kind: 'followup-notified',
      emailId: row.emailId,
      threadId,
      subject: fresh.subject,
      detail: { followUpId: row.id, dueAt: iso(row.dueAt), runId, changeId, keyword: kw, inboxMailboxId: inboxId },
      now: ctx.now(),
    });
    store.markFollowUpNotified(row.id, ctx.now());
    store.finishRun(runId, 'done', { followUpId: row.id, emailId: row.emailId, changeId }, null, new Date(ctx.now()));
    ctx.log(`follow-up: reminder for ${row.emailId} put back in Inbox with ${kw}`);
    return 'notified';
  } catch (err) {
    try {
      store.finishRun(runId, 'failed', { followUpId: row.id, emailId: row.emailId, error: (err as Error).message }, null, new Date(ctx.now()));
    } catch {
      /* ignore */
    }
    throw err;
  }
}
