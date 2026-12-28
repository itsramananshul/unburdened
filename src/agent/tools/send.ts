// Send tools: send_email, reply, reply_all, forward and cancel_send.
//
// Nothing here talks to SMTP. Each send is handed to the runtime's undo-send window
// (SendService), which holds it locally for agent.undoSendSeconds and then submits it
// through the mail server (JMAP EmailSubmission). cancel_send cancels a held message.

import type { ClassificationEmail } from '../../mail/email.ts';
import { formatAddress } from '../../mail/email.ts';
import type { AgentIdentity } from '../mail-access.ts';
import { ToolError } from '../errors.ts';
import { requireString, stringArray, validateEmailList } from './common.ts';
import type { AgentTool, AgentToolContext, AgentToolOutcome } from './types.ts';
import type { SendRow } from '../store.ts';

function parseSendAtArg(ctx: AgentToolContext, args: Record<string, unknown>): string | undefined {
  const v = args.send_at;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 64) throw new ToolError('send_at must be an ISO 8601 timestamp');
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(v.trim())) throw new ToolError('send_at must include a timezone, e.g. 2026-06-01T09:00:00Z');
  const ts = Date.parse(v.trim());
  if (Number.isNaN(ts)) throw new ToolError('send_at must be a valid ISO 8601 timestamp');
  if (ts <= ctx.now()) throw new ToolError('send_at must be in the future');
  return new Date(ts).toISOString();
}

async function requireSendCapability(ctx: AgentToolContext): Promise<{ identities: AgentIdentity[] }> {
  const caps = await ctx.mail.capabilities();
  if (!caps.send) throw new ToolError('This mail server does not support sending (no JMAP submission capability).');
  const identities = await ctx.mail.listIdentities();
  if (identities.length === 0) throw new ToolError('No sending identity is configured for this account.');
  return { identities };
}

function ownAddresses(identities: AgentIdentity[]): Set<string> {
  const out = new Set<string>();
  for (const id of identities) {
    out.add(id.email.toLowerCase());
    for (const r of id.replyTo ?? []) out.add(r.toLowerCase());
  }
  return out;
}

function uniq(list: string[]): string[] {
  const out: string[] = [];
  for (const s of list) if (!out.includes(s.toLowerCase())) out.push(s.toLowerCase());
  return out;
}

function parseReferencesHeader(email: ClassificationEmail): string[] {
  const raw = email.headers['references'] ?? email.headers['References'] ?? '';
  const found = raw.match(/<[^<>]+>/g);
  if (found) return found.map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 900).slice(-20);
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 900)
    .slice(-20);
}

function replySubject(original: string): string {
  const s = original ?? '';
  return /^re:/i.test(s.trim()) ? s : `Re: ${s}`;
}

export function forwardSubject(original: string): string {
  const s = original ?? '';
  return /^fwd?:/i.test(s.trim()) ? s : `Fwd: ${s}`;
}

export interface ReplyTargets {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  inReplyTo: string[];
  references: string[];
}

export function buildReplyTargets(
  email: ClassificationEmail,
  mode: 'reply' | 'reply_all',
  identities: AgentIdentity[],
  extraCc: string[],
  extraBcc: string[],
): ReplyTargets {
  const own = ownAddresses(identities);
  const fromAddrs = validateEmailList(
    email.from.map((a) => a.email).filter((e): e is string => typeof e === 'string' && e.length > 0),
    'original sender',
  ).filter((a) => !own.has(a));
  // Replying to a message we sent ourselves goes to its original recipients.
  let primary: string[] = fromAddrs;
  if (primary.length === 0) {
    primary = validateEmailList(
      [...email.to, ...email.cc].map((a) => a.email).filter((e): e is string => typeof e === 'string' && e.length > 0),
      'original recipients',
    ).filter((a) => !own.has(a));
  }
  // A note to self (from one of our addresses to only our addresses): the reply goes back to it.
  if (primary.length === 0) {
    primary = validateEmailList(
      email.to.map((a) => a.email).filter((e): e is string => typeof e === 'string' && e.length > 0),
      'original recipients',
    ).filter((a) => own.has(a));
  }
  if (primary.length === 0) throw new ToolError('The original email has no participants to reply to.');
  if (mode === 'reply_all') {
    const extra = validateEmailList(
      [...email.to, ...email.cc].map((a) => a.email).filter((e): e is string => typeof e === 'string' && e.length > 0),
      'thread participants',
    ).filter((a) => !own.has(a) && !primary.includes(a));
    const cc = uniq([...extra, ...extraCc.filter((a) => !primary.includes(a) && !own.has(a))]);
    const bcc = uniq(extraBcc.filter((a) => !primary.includes(a) && !cc.includes(a)));
    return {
      to: primary,
      cc,
      bcc,
      subject: replySubject(email.subject),
      inReplyTo: email.messageId.length > 0 ? [email.messageId[email.messageId.length - 1]] : [],
      references: uniq([...parseReferencesHeader(email), ...email.messageId]).slice(-20),
    };
  }
  const cc = uniq(extraCc.filter((a) => !primary.includes(a) && !own.has(a)));
  const bcc = uniq(extraBcc.filter((a) => !primary.includes(a) && !cc.includes(a)));
  return {
    to: primary,
    cc,
    bcc,
    subject: replySubject(email.subject),
    inReplyTo: email.messageId.length > 0 ? [email.messageId[email.messageId.length - 1]] : [],
    references: uniq([...parseReferencesHeader(email), ...email.messageId]).slice(-20),
  };
}

function sendOutcome(ctx: AgentToolContext, res: { send: SendRow; mode: 'held' | 'scheduled' | 'sent' }, info: Record<string, unknown>, emailId?: string | null): AgentToolOutcome {
  const s = res.send;
  const releaseIso = new Date(s.releaseAt).toISOString();
  let note: string;
  if (s.status === 'sent') note = 'Message sent.';
  else if (s.status === 'scheduled') note = `Message is scheduled for ${releaseIso}. Cancel with cancel_send (send_id) before then.`;
  else note = `Message is held for the undo window and will be sent at ${releaseIso} unless cancelled. Cancel with cancel_send (send_id) or POST /v1/sends/${s.id}/cancel.`;
  return {
    data: {
      status: s.status,
      send_id: s.id,
      release_at: releaseIso,
      send_at: s.sendAt,
      sent_at: s.sentAt !== null ? new Date(s.sentAt).toISOString() : null,
      undo_send_seconds: ctx.agent.undoSendSeconds,
      ...info,
      note,
    },
    emailIds: emailId ? [emailId] : undefined,
  };
}

export const sendEmailTool: AgentTool = {
  name: 'send_email',
  description:
    'Send a new plain-text email. It is held for the undo-send window (agent.undoSendSeconds) and can be cancelled with cancel_send before it goes out. Only recipients the user typed, or contacts resolved for a name the user typed, are allowed without approval.',
  category: 'send',
  parameters: {
    type: 'object',
    properties: {
      to: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, minItems: 1, maxItems: 20 },
      cc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      bcc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      subject: { type: 'string', minLength: 1, maxLength: 500 },
      body: { type: 'string', minLength: 1, maxLength: 50000 },
      send_at: { type: 'string', maxLength: 64, description: 'Optional ISO 8601 time with timezone to schedule the send.' },
    },
    required: ['to', 'subject', 'body'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const to = validateEmailList(stringArray(args, 'to', { required: true, min: 1, max: 20 }), 'to');
    const cc = validateEmailList(stringArray(args, 'cc', { max: 20 }), 'cc');
    const bcc = validateEmailList(stringArray(args, 'bcc', { max: 20 }), 'bcc');
    const subject = requireString(args, 'subject', { max: 500 });
    const body = requireString(args, 'body', { min: 1, max: 50000, trim: false });
    const sendAt = parseSendAtArg(ctx, args);
    await requireSendCapability(ctx);
    const res = await ctx.sends.enqueue({
      toolName: 'send_email',
      kind: 'send_email',
      conversationId: ctx.conversationId,
      emailId: null,
      payload: { to, ...(cc.length > 0 ? { cc } : {}), ...(bcc.length > 0 ? { bcc } : {}), subject, textBody: body },
      sendAt: sendAt ?? null,
    });
    return sendOutcome(ctx, res, { kind: 'send_email', to, cc, bcc, subject }, null);
  },
};

async function replyExecute(mode: 'reply' | 'reply_all', ctx: AgentToolContext, args: Record<string, unknown>): Promise<AgentToolOutcome> {
  const emailId = requireString(args, 'email_id', { max: 256 });
  const body = requireString(args, 'body', { min: 1, max: 50000, trim: false });
  const extraCc = validateEmailList(stringArray(args, 'cc', { max: 20 }), 'cc');
  const extraBcc = validateEmailList(stringArray(args, 'bcc', { max: 20 }), 'bcc');
  const sendAt = parseSendAtArg(ctx, args);
  const { identities } = await requireSendCapability(ctx);
  const res = await ctx.mail.getEmails([emailId]);
  const email = res.emails.find((e) => e.id === emailId) ?? res.emails[0];
  if (!email) throw new ToolError(`Email not found: ${emailId}`);
  const targets = buildReplyTargets(email, mode, identities, extraCc, extraBcc);
  const enq = await ctx.sends.enqueue({
    toolName: mode,
    kind: mode,
    conversationId: ctx.conversationId,
    emailId,
    payload: {
      to: targets.to,
      ...(targets.cc.length > 0 ? { cc: targets.cc } : {}),
      ...(targets.bcc.length > 0 ? { bcc: targets.bcc } : {}),
      subject: targets.subject,
      textBody: body,
      ...(targets.inReplyTo.length > 0 ? { inReplyTo: targets.inReplyTo } : {}),
      ...(targets.references.length > 0 ? { references: targets.references } : {}),
    },
    sendAt: sendAt ?? null,
  });
  return sendOutcome(
    ctx,
    enq,
    {
      kind: mode,
      in_reply_to_email_id: emailId,
      to: targets.to,
      cc: targets.cc,
      bcc: targets.bcc,
      subject: targets.subject,
      in_reply_to: targets.inReplyTo,
      references: targets.references,
    },
    emailId,
  );
}

export const replyTool: AgentTool = {
  name: 'reply',
  description:
    'Reply to an email: addressed to its sender, same thread (In-Reply-To/References), subject prefixed with Re:. Held for the undo-send window and cancellable with cancel_send.',
  category: 'send',
  parameters: {
    type: 'object',
    properties: {
      email_id: { type: 'string', minLength: 1, maxLength: 256 },
      body: { type: 'string', minLength: 1, maxLength: 50000 },
      cc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      bcc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      send_at: { type: 'string', maxLength: 64 },
    },
    required: ['email_id', 'body'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    return replyExecute('reply', ctx, args);
  },
};

export const replyAllTool: AgentTool = {
  name: 'reply_all',
  description:
    'Reply to all participants of an email (sender in To, other thread participants in Cc), same thread. Held for the undo-send window and cancellable with cancel_send.',
  category: 'send',
  parameters: {
    type: 'object',
    properties: {
      email_id: { type: 'string', minLength: 1, maxLength: 256 },
      body: { type: 'string', minLength: 1, maxLength: 50000 },
      cc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      bcc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      send_at: { type: 'string', maxLength: 64 },
    },
    required: ['email_id', 'body'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    return replyExecute('reply_all', ctx, args);
  },
};

export const forwardTool: AgentTool = {
  name: 'forward',
  description:
    'Forward an email to new recipients, optionally with a short note above the quoted original. Held for the undo-send window and cancellable with cancel_send.',
  category: 'send',
  parameters: {
    type: 'object',
    properties: {
      email_id: { type: 'string', minLength: 1, maxLength: 256 },
      to: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, minItems: 1, maxItems: 20 },
      cc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      bcc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      note: { type: 'string', maxLength: 5000, description: 'Optional note to put above the forwarded message.' },
      send_at: { type: 'string', maxLength: 64 },
    },
    required: ['email_id', 'to'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const emailId = requireString(args, 'email_id', { max: 256 });
    const to = validateEmailList(stringArray(args, 'to', { required: true, min: 1, max: 20 }), 'to');
    const cc = validateEmailList(stringArray(args, 'cc', { max: 20 }), 'cc');
    const bcc = validateEmailList(stringArray(args, 'bcc', { max: 20 }), 'bcc');
    const note = typeof args.note === 'string' && args.note.trim().length > 0 ? args.note.trim().slice(0, 5000) : undefined;
    const sendAt = parseSendAtArg(ctx, args);
    await requireSendCapability(ctx);
    const res = await ctx.mail.getEmails([emailId]);
    const email = res.emails.find((e) => e.id === emailId) ?? res.emails[0];
    if (!email) throw new ToolError(`Email not found: ${emailId}`);
    const originalBody = email.textBody || email.preview || '';
    const clipped = originalBody.length > ctx.agent.maxBodyChars ? originalBody.slice(0, ctx.agent.maxBodyChars) + '\n[... original truncated ...]' : originalBody;
    const headerLines = [
      '---------- Forwarded message ----------',
      `From: ${email.from.map((a) => formatAddress(a)).join(', ')}`,
      `Date: ${email.receivedAt ?? email.sentAt ?? 'unknown'}`,
      `Subject: ${email.subject}`,
      `To: ${email.to.map((a) => formatAddress(a)).join(', ')}`,
      ...(email.cc.length > 0 ? [`Cc: ${email.cc.map((a) => formatAddress(a)).join(', ')}`] : []),
    ].join('\n');
    const body = `${note ? note + '\n\n' : ''}${headerLines}\n\n${clipped}`;
    const subject = forwardSubject(email.subject);
    const enq = await ctx.sends.enqueue({
      toolName: 'forward',
      kind: 'forward',
      conversationId: ctx.conversationId,
      emailId,
      payload: {
        to,
        ...(cc.length > 0 ? { cc } : {}),
        ...(bcc.length > 0 ? { bcc } : {}),
        subject,
        textBody: body,
      },
      sendAt: sendAt ?? null,
    });
    return sendOutcome(ctx, enq, { kind: 'forward', forwarded_email_id: emailId, to, cc, bcc, subject }, emailId);
  },
};

export const cancelSendTool: AgentTool = {
  name: 'cancel_send',
  description: 'Cancel a held or scheduled outgoing message before it goes out (undo-send window). Returns the cancelled send.',
  category: 'send',
  parameters: {
    type: 'object',
    properties: { send_id: { type: 'string', minLength: 1, maxLength: 128 } },
    required: ['send_id'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const sendId = requireString(args, 'send_id', { max: 128 });
    const { send } = await ctx.sends.cancel(sendId);
    return {
      data: {
        status: 'cancelled',
        send_id: send.id,
        cancelled_at: send.cancelledAt !== null ? new Date(send.cancelledAt).toISOString() : null,
        note: 'The held message was cancelled and will not be sent.',
      },
    };
  },
};

export const sendTools: AgentTool[] = [sendEmailTool, replyTool, replyAllTool, forwardTool, cancelSendTool];
