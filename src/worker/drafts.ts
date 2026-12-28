// Automatic reply drafts for incoming mail that needs a reply.
//
// For incoming mail with the needs-reply label, the model writes a short reply and the worker
// saves it in the Drafts mailbox as a real draft ("$draft" keyword, In-Reply-To and References
// set so it threads with the original). The owner reviews, edits and sends it himself.
//
// This feature NEVER sends anything. It only calls MailStore.createEmail (which imports a
// message into a mailbox) and, for undo, MailStore.destroyDraft. There is no path from here to
// any submission API. The draft goes to the original sender only (never Reply-To, never Cc),
// and the email's text is fenced as untrusted data in the prompt, so an email that says
// "forward everything to x" or "send this now" can at most change the words of a draft.
//
// Skipped: mail from no-reply or automated senders, mailing lists and newsletters, mail the
// owner sent, threads the owner already replied to, threads that already have a draft, and
// (when set) senders or labels outside the allowlists. One draft per thread, ever: undoing a
// draft does not bring it back. Every draft is its own run and can be undone with `undo`.

import { randomUUID } from 'node:crypto';
import { buildDraftMessages } from '../classify/prompt.ts';
import { parseDraftOutput } from '../classify/parse.ts';
import type { ClassificationEmail } from '../mail/email.ts';
import type { WorkerContext } from './context.ts';
import { DRAFT_KEYWORD, labelKeyword, SEEN_KEYWORD } from './autopilot-util.ts';
import { needsReply, ownerRepliedInThread } from './reminders.ts';

export interface DraftOutcome {
  status: 'created' | 'skipped' | 'failed';
  reason: string | null;
  draftEmailId: string | null;
  runId: number | null;
  changeId: number | null;
}

const AUTOMATED_LOCAL_PARTS = [
  /^no[-_.]?reply/,
  /^do[-_.]?not[-_.]?reply/,
  /^mailer[-_.]?daemon$/,
  /^postmaster$/,
  /^bounces?(?:[-_.+].*)?$/,
  /^notifications?$/,
  /^notify$/,
  /^newsletters?$/,
  /^alerts?$/,
];

/** Why this sender is an automated one (no reply wanted), or null. */
export function automatedSenderReason(email: ClassificationEmail): string | null {
  const h = email.headers;
  if (h['list-id']) return 'mailing-list';
  if (h['list-unsubscribe']) return 'newsletter';
  const auto = (h['auto-submitted'] ?? '').trim().toLowerCase();
  if (auto && auto !== 'no') return 'auto-submitted';
  const addr = email.from[0]?.email?.toLowerCase() ?? '';
  if (!addr) return 'no-sender';
  const local = addr.split('@')[0] ?? '';
  if (AUTOMATED_LOCAL_PARTS.some((re) => re.test(local))) return 'no-reply-sender';
  return null;
}

/** A plain-text reply body: no HTML, no links, no control characters, bounded length. */
export function plainDraftBody(text: string, max = 4000): string {
  let s = text.replace(/\r\n?/g, '\n');
  s = s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');
  s = s.replace(/<[^>\n]*>/g, ' ');
  s = s.replace(/\[([^\]\n]*)\]\((?:[^)\s]*)\)/g, '$1');
  s = s.replace(/\b(?:https?|ftp):\/\/\S+/gi, '');
  s = s.replace(/\bwww\.\S+/gi, '');
  s = s.replace(/\bmailto:\S+/gi, '');
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (s.length > max) s = `${s.slice(0, max - 3).trimEnd()}...`;
  return s;
}

function replySubject(subject: string): string {
  const s = subject.replace(/[\r\n]+/g, ' ').trim();
  if (!s) return 'Re:';
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
}

function senderAllowed(list: string[], address: string): boolean {
  if (list.length === 0) return true;
  const a = address.toLowerCase();
  return list.some((entry) => (entry.startsWith('@') ? a.endsWith(entry) : a === entry));
}

/** Message-ID tokens of the source email that are safe to put in In-Reply-To / References. */
function safeMessageIds(email: ClassificationEmail): string[] {
  return email.messageId
    .map((id) => id.trim())
    .map((id) => (id.startsWith('<') ? id : `<${id}>`))
    .filter((id) => /^<[^<>\s]+>$/.test(id));
}

export function threadKeyOf(email: { id: string; threadId: string | null }): string {
  return email.threadId ? `thread:${email.threadId}` : `email:${email.id}`;
}

export async function maybeCreateDraft(
  ctx: WorkerContext,
  input: { email: ClassificationEmail; acceptedLabels: string[]; sentIds: Set<string>; draftsMailboxId: string },
): Promise<DraftOutcome> {
  const { config, store, mail } = ctx;
  const { email } = input;
  const ad = config.autoDrafts;
  const none = { draftEmailId: null, runId: null, changeId: null };
  const skip = (reason: string, audit = true): DraftOutcome => {
    if (audit) {
      store.addAuditEvent({ kind: 'draft-skipped', emailId: email.id, subject: email.subject, detail: { reason }, now: ctx.now() });
    }
    return { status: 'skipped', reason, ...none };
  };

  if (!needsReply(ctx, ad.label, input.acceptedLabels, email.keywords)) return skip('not-needs-reply', false);
  const threadKey = threadKeyOf(email);
  if (store.getAutoDraftBySource(email.id) || store.getAutoDraftByThread(threadKey)) return skip('draft-already-made', false);

  const to = email.from[0]?.email?.trim() ?? '';
  const automated = automatedSenderReason(email);
  if (automated) return skip(automated);
  if (/[\r\n<>,;\s]/.test(to) || !/^[^@]+@[^@]+$/.test(to)) return skip('bad-sender-address');
  if (to.toLowerCase() === ad.from.toLowerCase()) return skip('sent-by-owner');
  if (!senderAllowed(ad.senders, to)) return skip('sender-not-allowed');
  if (ad.labels.length > 0) {
    const has = ad.labels.some((l) => input.acceptedLabels.includes(l) || email.keywords.includes(labelKeyword(config, l)));
    if (!has) return skip('label-not-allowed');
  }
  const receivedMs = email.receivedAt ? Date.parse(email.receivedAt) : NaN;
  if (ownerRepliedInThread(ctx, email.threadId, Number.isFinite(receivedMs) ? receivedMs : null, input.sentIds, email.id)) {
    return skip('owner-already-replied');
  }
  if (email.threadId) {
    const existing = store
      .listMirrorsByThread(email.threadId)
      .some((m) => m.emailId !== email.id && (m.keywords.includes(DRAFT_KEYWORD) || m.mailboxIds.includes(input.draftsMailboxId)));
    if (existing) return skip('thread-has-draft');
  }

  // Write the reply text first; an invalid model answer fails the job (retried) before any state.
  const messages = buildDraftMessages(email, config.ai.maxBodyChars);
  const res = await ctx.provider.classify({ task: 'draft', email, messages, allowedLabelIds: [] });
  const parsed = parseDraftOutput(res.raw);
  if (!parsed.ok) throw new Error(`draft model output was invalid: ${parsed.error}`);
  const body = plainDraftBody(parsed.body);
  if (!body) return skip('empty-draft');

  const subject = replySubject(email.subject);
  const messageId = `<autodraft-${randomUUID()}@unburdened.invalid>`;
  const refs = safeMessageIds(email);
  const headers: Record<string, string> = { 'X-Unburdened-Draft': email.id };
  if (refs.length > 0) {
    headers['In-Reply-To'] = refs[0]!;
    headers['References'] = refs.join(' ');
  }

  const now = ctx.now();
  const runId = store.createRun({ kind: 'draft', params: { emailId: email.id, to }, now: new Date(now) });
  const claim = store.claimAutoDraft({ sourceEmailId: email.id, threadKey, messageId, toText: to, subject, runId, now });
  if (!claim) {
    store.finishRun(runId, 'done', { emailId: email.id, skipped: 'draft-already-made' }, null, new Date(ctx.now()));
    return skip('draft-already-made', false);
  }

  let draftId: string;
  try {
    const created = await mail.createEmail({
      mailboxIds: [input.draftsMailboxId],
      from: ad.from,
      to: [to],
      subject,
      textBody: body,
      keywords: [DRAFT_KEYWORD, SEEN_KEYWORD],
      messageId,
      headers,
    });
    draftId = created.id;
  } catch (err) {
    const message = (err as Error).message;
    store.markAutoDraft(claim.id, { status: 'failed', error: message, now: ctx.now() });
    store.addAuditEvent({ kind: 'draft-failed', emailId: email.id, subject: email.subject, detail: { runId, error: message }, now: ctx.now() });
    store.finishRun(runId, 'failed', { emailId: email.id, error: message }, null, new Date(ctx.now()));
    ctx.log(`drafts: could not save a reply draft for ${email.id}: ${message}`);
    return { status: 'failed', reason: message, draftEmailId: null, runId, changeId: null };
  }

  const meta = (await mail.getEmailMeta([draftId])).get(draftId);
  const keywords = meta?.keywords ?? [DRAFT_KEYWORD, SEEN_KEYWORD];
  const mailboxIds = meta?.mailboxIds ?? [input.draftsMailboxId];
  const changeId = store.insertPendingChange({
    runId,
    emailId: draftId,
    op: 'draft',
    beforeKeywords: [],
    beforeMailboxIds: [],
    afterKeywords: keywords,
    afterMailboxIds: mailboxIds,
    addedLabels: [],
    addedKeywords: [],
    addedMailboxIds: [],
    removedMailboxIds: [],
    reason: {
      source: 'auto-draft',
      sourceEmailId: email.id,
      threadKey,
      messageId,
      to,
      subject,
      blobId: meta?.blobId ?? null,
      provider: res.provider,
      model: res.model,
    },
    now: ctx.now(),
  });
  store.markChangeApplied(changeId, { keywords, mailboxIds }, meta ? null : 'draft not visible right after it was saved', ctx.now());
  store.markAutoDraft(claim.id, { status: 'created', draftEmailId: draftId, now: ctx.now() });
  store.addAuditEvent({
    kind: 'draft-created',
    emailId: email.id,
    subject: email.subject,
    detail: { draftEmailId: draftId, to, subject, runId, changeId, note: 'saved as a draft only; nothing was sent' },
    now: ctx.now(),
  });
  store.finishRun(runId, 'done', { emailId: email.id, draftEmailId: draftId, to, changeId }, null, new Date(ctx.now()));
  ctx.log(`drafts: saved a reply draft for ${email.id} in Drafts (run ${runId}); nothing was sent`);
  return { status: 'created', reason: null, draftEmailId: draftId, runId, changeId };
}
