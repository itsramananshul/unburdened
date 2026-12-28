// Irreversible tools. Both always require explicit approval (agent approval policy):
// delete_permanently only acts on mail already in Trash; empty_trash deletes everything in Trash.

import { ToolError } from '../errors.ts';
import { auditNonEmail, fetchMetaOrThrow, loadMailboxes, requireSpecialMailbox, requireString, stateFromMeta } from './common.ts';
import type { AgentTool, AgentToolContext, AgentToolOutcome } from './types.ts';

export const deletePermanentlyTool: AgentTool = {
  name: 'delete_permanently',
  description:
    'Permanently delete one email that is ALREADY in the Trash folder. Irreversible; always requires the mailbox owner\'s explicit approval. Emails not in Trash are refused (move them to Trash first).',
  category: 'destructive',
  parameters: {
    type: 'object',
    properties: { email_id: { type: 'string', minLength: 1, maxLength: 256 } },
    required: ['email_id'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const emailId = requireString(args, 'email_id', { max: 256 });
    const mailboxes = await loadMailboxes(ctx);
    const trash = requireSpecialMailbox(mailboxes, ['trash'], ['Trash'], 'Trash');
    const meta = await fetchMetaOrThrow(ctx, emailId);
    if (!meta.mailboxIds.includes(trash.id)) {
      throw new ToolError('Only emails already in Trash can be permanently deleted. Move it to Trash first.');
    }
    const before = stateFromMeta(meta);
    await ctx.mail.deleteEmail(emailId);
    const auditId = auditNonEmail(ctx, {
      toolName: 'delete_permanently',
      emailId,
      previousState: { ...before, subject: meta.subject },
      newState: null,
      undoable: false,
    });
    return {
      data: {
        status: 'deleted_permanently',
        email_id: emailId,
        subject: meta.subject,
        audit_id: auditId,
        note: 'The email was permanently deleted from Trash. This cannot be undone.',
      },
      emailIds: [emailId],
      summary: `permanently delete email "${meta.subject}" (${emailId})`,
      auditId,
    };
  },
};

async function emptyTrashExecute(ctx: AgentToolContext): Promise<AgentToolOutcome> {
  const mailboxes = await loadMailboxes(ctx);
  const trash = requireSpecialMailbox(mailboxes, ['trash'], ['Trash'], 'Trash');
  const MAX = 2000;
  const PAGE = 200;
  const ids: string[] = [];
  const seen = new Set<string>();
  let position = 0;
  while (ids.length < MAX) {
    const res = await ctx.mail.searchEmails({ inMailbox: trash.id, limit: PAGE, position });
    const page = Array.isArray(res.ids) ? res.ids : [];
    for (const id of page) {
      if (typeof id === 'string' && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    if (page.length < PAGE) break;
    position += page.length;
  }
  let deleted = 0;
  let failed = 0;
  const sample: Array<{ id: string; subject: string }> = [];
  const failures: Array<{ id: string; error: string }> = [];
  const auditIds: number[] = [];
  const BATCH = 25;
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    let metas: Map<string, Awaited<ReturnType<typeof fetchMetaOrThrow>>>;
    try {
      metas = await ctx.mail.getEmailMeta(batch);
    } catch {
      metas = new Map();
    }
    for (const id of batch) {
      const meta = metas.get(id);
      try {
        await ctx.mail.deleteEmail(id);
        deleted += 1;
        if (sample.length < 10) sample.push({ id, subject: meta?.subject ?? '' });
        auditIds.push(
          auditNonEmail(ctx, {
            toolName: 'empty_trash',
            emailId: id,
            previousState: meta ? { ...stateFromMeta(meta), subject: meta.subject } : null,
            newState: null,
            undoable: false,
          }),
        );
      } catch (err) {
        failed += 1;
        if (failures.length < 20) failures.push({ id, error: err instanceof Error ? err.message : 'delete failed' });
      }
    }
  }
  return {
    data: {
      status: 'emptied',
      folder: trash.name,
      matched: ids.length,
      deleted,
      failed,
      sample,
      ...(failures.length > 0 ? { failures } : {}),
      audit_ids: auditIds.slice(0, 50),
      note: 'Trash was permanently emptied. This cannot be undone.',
    },
    emailIds: sample.map((s) => s.id),
    summary: `empty Trash (${deleted} email(s), permanent)`,
    auditId: auditIds[0],
  };
}

export const emptyTrashTool: AgentTool = {
  name: 'empty_trash',
  description: 'Permanently delete every email in the Trash folder. Irreversible; always requires the mailbox owner\'s explicit approval.',
  category: 'destructive',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  async execute(ctx) {
    return emptyTrashExecute(ctx);
  },
};

export const destructiveTools: AgentTool[] = [deletePermanentlyTool, emptyTrashTool];
