// Reversible single-email mailbox actions. Each records an audit entry with the email's
// previous and new keywords/mailboxes so it can be undone.

import { ToolError } from '../errors.ts';
import {
  fetchMetaOrThrow,
  findRoleMailbox,
  loadMailboxes,
  mutateEmail,
  requireSpecialMailbox,
  resolveLabelKeyword,
  stateFromMeta,
} from './common.ts';
import type { AgentTool, AgentToolOutcome } from './types.ts';

const EMAIL_ID_SCHEMA = { type: 'string', minLength: 1, maxLength: 256 } as const;

function emailIdArg(args: Record<string, unknown>): string {
  const v = args.email_id;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 256) throw new ToolError('email_id must be a non-empty string');
  return v.trim();
}

async function oneShot(
  ctx: Parameters<AgentTool['execute']>[0],
  toolName: string,
  emailId: string,
  keywords: { add?: string[]; remove?: string[] } | undefined,
  mailboxes: { add?: string[]; remove?: string[] } | undefined,
  extra?: Record<string, unknown>,
): Promise<AgentToolOutcome> {
  return mutateEmail(ctx, { toolName, emailId, ...(keywords ? { keywords } : {}), ...(mailboxes ? { mailboxes } : {}), ...(extra ? { extra } : {}) });
}

export const addLabelTool: AgentTool = {
  name: 'add_label',
  description: 'Add one of the configured labels (from list_labels) to an email. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: { email_id: EMAIL_ID_SCHEMA, label: { type: 'string', minLength: 1, maxLength: 200 } },
    required: ['email_id', 'label'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const ref = typeof args.label === 'string' ? args.label : '';
    const { id, keyword } = resolveLabelKeyword(ctx, ref);
    return oneShot(ctx, 'add_label', emailId, { add: [keyword] }, undefined, { label: id, keyword });
  },
};

export const removeLabelTool: AgentTool = {
  name: 'remove_label',
  description: 'Remove one of the configured labels (from list_labels) from an email. Reversible.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: { email_id: EMAIL_ID_SCHEMA, label: { type: 'string', minLength: 1, maxLength: 200 } },
    required: ['email_id', 'label'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const ref = typeof args.label === 'string' ? args.label : '';
    const { id, keyword } = resolveLabelKeyword(ctx, ref);
    return oneShot(ctx, 'remove_label', emailId, { remove: [keyword] }, undefined, { label: id, keyword });
  },
};

export const archiveTool: AgentTool = {
  name: 'archive',
  description: 'Archive an email: add it to the Archive folder and remove it from Inbox. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const mailboxes = await loadMailboxes(ctx);
    const archive = findRoleMailbox(mailboxes, ['archive'], ['Archive']);
    if (!archive) throw new ToolError('No Archive folder is available on this mail server.');
    const inbox = findRoleMailbox(mailboxes, ['inbox'], ['Inbox']);
    return oneShot(ctx, 'archive', emailId, undefined, { add: [archive.id], ...(inbox ? { remove: [inbox.id] } : {}) }, { archive_folder: archive.name });
  },
};

export const moveToInboxTool: AgentTool = {
  name: 'move_to_inbox',
  description: 'Move an email back to the Inbox folder. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const mailboxes = await loadMailboxes(ctx);
    const inbox = requireSpecialMailbox(mailboxes, ['inbox'], ['Inbox'], 'Inbox');
    return oneShot(ctx, 'move_to_inbox', emailId, undefined, { add: [inbox.id] });
  },
};

export const markReadTool: AgentTool = {
  name: 'mark_read',
  description: 'Mark an email as read. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    return oneShot(ctx, 'mark_read', emailIdArg(args), { add: ['$seen'] }, undefined);
  },
};

export const markUnreadTool: AgentTool = {
  name: 'mark_unread',
  description: 'Mark an email as unread. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    return oneShot(ctx, 'mark_unread', emailIdArg(args), { remove: ['$seen'] }, undefined);
  },
};

export const flagTool: AgentTool = {
  name: 'flag',
  description: 'Flag/star an email. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    return oneShot(ctx, 'flag', emailIdArg(args), { add: ['$flagged'] }, undefined);
  },
};

export const unflagTool: AgentTool = {
  name: 'unflag',
  description: 'Remove the flag/star from an email. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    return oneShot(ctx, 'unflag', emailIdArg(args), { remove: ['$flagged'] }, undefined);
  },
};

export const trashTool: AgentTool = {
  name: 'trash',
  description: 'Move an email to the Trash folder. Reversible (undo restores its folders).',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const mailboxes = await loadMailboxes(ctx);
    const trash = requireSpecialMailbox(mailboxes, ['trash'], ['Trash'], 'Trash');
    const before = stateFromMeta(await fetchMetaOrThrow(ctx, emailId));
    return oneShot(ctx, 'trash', emailId, undefined, { add: [trash.id], remove: before.mailboxIds.filter((id) => id !== trash.id) });
  },
};

export const markSpamTool: AgentTool = {
  name: 'mark_spam',
  description: 'Mark an email as spam/junk: move it to the Junk folder and add the $junk keyword. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const mailboxes = await loadMailboxes(ctx);
    const junk = requireSpecialMailbox(mailboxes, ['junk', 'spam'], ['Junk', 'Spam'], 'Junk/Spam');
    const before = stateFromMeta(await fetchMetaOrThrow(ctx, emailId));
    return oneShot(
      ctx,
      'mark_spam',
      emailId,
      { add: ['$junk'], remove: ['$notjunk'] },
      { add: [junk.id], remove: before.mailboxIds.filter((id) => id !== junk.id) },
    );
  },
};

export const notSpamTool: AgentTool = {
  name: 'not_spam',
  description: 'Mark an email as not spam: move it out of Junk into the Inbox and remove $junk. Reversible.',
  category: 'reversible',
  parameters: { type: 'object', properties: { email_id: EMAIL_ID_SCHEMA }, required: ['email_id'], additionalProperties: false },
  async execute(ctx, args) {
    const emailId = emailIdArg(args);
    const mailboxes = await loadMailboxes(ctx);
    const inbox = requireSpecialMailbox(mailboxes, ['inbox'], ['Inbox'], 'Inbox');
    const junk = findRoleMailbox(mailboxes, ['junk', 'spam'], ['Junk', 'Spam']);
    const before = stateFromMeta(await fetchMetaOrThrow(ctx, emailId));
    const hadJunkKeyword = before.keywords.includes('$junk');
    return oneShot(
      ctx,
      'not_spam',
      emailId,
      { remove: ['$junk'], ...(hadJunkKeyword ? { add: ['$notjunk'] } : {}) },
      { add: [inbox.id], ...(junk && junk.id !== inbox.id ? { remove: [junk.id] } : {}) },
    );
  },
};

export const mutateTools: AgentTool[] = [
  addLabelTool,
  removeLabelTool,
  archiveTool,
  moveToInboxTool,
  markReadTool,
  markUnreadTool,
  flagTool,
  unflagTool,
  trashTool,
  markSpamTool,
  notSpamTool,
];
