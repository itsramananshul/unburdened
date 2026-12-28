// Draft tools: save a draft in the Drafts mailbox only. Nothing is sent.

import { ToolError } from '../errors.ts';
import {
  auditNonEmail,
  fetchEmailOrThrow,
  requireString,
  stringArray,
  validateEmailList,
} from './common.ts';
import type { AgentTool, AgentToolOutcome } from './types.ts';

export const createDraftReplyTool: AgentTool = {
  name: 'create_draft_reply',
  description:
    'Save a reply draft for an email in the Drafts mailbox (threaded with In-Reply-To/References, addressed to the original sender). Never sends anything; the owner reviews and sends it later.',
  category: 'draft',
  parameters: {
    type: 'object',
    properties: {
      email_id: { type: 'string', minLength: 1, maxLength: 256 },
      body: { type: 'string', minLength: 1, maxLength: 50000, description: 'Plain-text reply body.' },
    },
    required: ['email_id', 'body'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const emailId = requireString(args, 'email_id', { max: 256 });
    const body = requireString(args, 'body', { min: 1, max: 50000, trim: false });
    const email = await fetchEmailOrThrow(ctx, emailId);
    const to = validateEmailList(
      email.from.map((a) => a.email).filter((e): e is string => typeof e === 'string' && e.length > 0),
      'original sender',
    );
    if (to.length === 0) throw new ToolError('The original email has no sender address to reply to.');
    const originalSubject = email.subject ?? '';
    const subject = /^re:/i.test(originalSubject.trim()) ? originalSubject : `Re: ${originalSubject}`;
    const messageIds = email.messageId.filter((m) => typeof m === 'string' && m.length > 0 && m.length <= 900);
    const draft = await ctx.mail.createDraft({
      to,
      subject,
      textBody: body,
      ...(messageIds.length > 0 ? { inReplyTo: messageIds, references: messageIds } : {}),
    });
    const auditId = auditNonEmail(ctx, {
      toolName: 'create_draft_reply',
      emailId,
      previousState: null,
      newState: {
        draft_id: draft.id,
        thread_id: draft.threadId,
        mailbox: 'Drafts',
        to,
        subject,
        in_reply_to: messageIds,
        references: messageIds,
      },
      undoable: false,
    });
    return {
      data: {
        status: 'draft_created',
        draft_id: draft.id,
        thread_id: draft.threadId,
        mailbox: 'Drafts',
        to,
        subject,
        in_reply_to: messageIds,
        references: messageIds,
        audit_id: auditId,
        note: 'Saved to Drafts only; nothing was sent.',
      },
      emailIds: [emailId],
      auditId,
    };
  },
};

export const createDraftTool: AgentTool = {
  name: 'create_draft',
  description: 'Save a new plain-text draft in the Drafts mailbox. Never sends anything.',
  category: 'draft',
  parameters: {
    type: 'object',
    properties: {
      to: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, minItems: 1, maxItems: 20 },
      cc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      bcc: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 320 }, maxItems: 20 },
      subject: { type: 'string', minLength: 1, maxLength: 500 },
      body: { type: 'string', minLength: 1, maxLength: 50000 },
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
    const draft = await ctx.mail.createDraft({
      to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(bcc.length > 0 ? { bcc } : {}),
      subject,
      textBody: body,
    });
    const auditId = auditNonEmail(ctx, {
      toolName: 'create_draft',
      previousState: null,
      newState: { draft_id: draft.id, thread_id: draft.threadId, mailbox: 'Drafts', to, cc, bcc, subject },
      undoable: false,
    });
    return {
      data: {
        status: 'draft_created',
        draft_id: draft.id,
        thread_id: draft.threadId,
        mailbox: 'Drafts',
        to,
        cc,
        bcc,
        subject,
        audit_id: auditId,
        note: 'Saved to Drafts only; nothing was sent.',
      },
      auditId,
    };
  },
};

export const draftTools: AgentTool[] = [createDraftReplyTool, createDraftTool];
