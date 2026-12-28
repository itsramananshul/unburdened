// bulk_apply: run one action over every email matching a search (same filters as search_emails).
// Runs in batches, returns counts + a sample, and records ONE audit entry with one undo id
// so the whole batch can be reverted in a single undo.

import { formatAddress } from '../../mail/email.ts';
import { ToolError } from '../errors.ts';
import {
  applyStateTransition,
  fetchEmailsByIds,
  findRoleMailbox,
  loadMailboxes,
  optionalInteger,
  optionalString,
  requireSpecialMailbox,
  resolveLabelKeyword,
  resolveMailboxRef,
  resolveSearchArgs,
  stateFromMeta,
  syncBulwarkTags,
  tagFromInput,
  type EmailState,
  type StateTransition,
} from './common.ts';
import { SEARCH_PROPERTIES } from './read.ts';
import type { AgentTool, AgentToolContext, AgentToolOutcome } from './types.ts';

const BULK_ACTIONS = [
  'move',
  'archive',
  'trash',
  'mark_spam',
  'not_spam',
  'mark_read',
  'mark_unread',
  'flag',
  'unflag',
  'add_label',
  'remove_label',
  'add_tag',
  'remove_tag',
] as const;

type BulkActionType = (typeof BULK_ACTIONS)[number];

interface ResolvedAction {
  type: BulkActionType;
  folder?: { id: string; name: string };
  label?: { id: string; keyword: string };
  tag?: { id: string; keyword: string };
}

function transitionFor(action: ResolvedAction, before: EmailState): StateTransition {
  switch (action.type) {
    case 'move':
      return { mailboxes: { add: [action.folder!.id], remove: before.mailboxIds.filter((id) => id !== action.folder!.id) } };
    case 'archive':
      return { mailboxes: { add: [action.folder!.id], remove: before.mailboxIds.filter((id) => id !== action.folder!.id) } };
    case 'trash':
      return { mailboxes: { add: [action.folder!.id], remove: before.mailboxIds.filter((id) => id !== action.folder!.id) } };
    case 'mark_spam':
      return {
        keywords: { add: ['$junk'], remove: ['$notjunk'] },
        mailboxes: { add: [action.folder!.id], remove: before.mailboxIds.filter((id) => id !== action.folder!.id) },
      };
    case 'not_spam':
      return {
        keywords: { remove: ['$junk'], ...(before.keywords.includes('$junk') ? { add: ['$notjunk'] } : {}) },
        mailboxes: { add: [action.folder!.id], remove: before.mailboxIds.filter((id) => id !== action.folder!.id) },
      };
    case 'mark_read':
      return { keywords: { add: ['$seen'] } };
    case 'mark_unread':
      return { keywords: { remove: ['$seen'] } };
    case 'flag':
      return { keywords: { add: ['$flagged'] } };
    case 'unflag':
      return { keywords: { remove: ['$flagged'] } };
    case 'add_label':
      return { keywords: { add: [action.label!.keyword] } };
    case 'remove_label':
      return { keywords: { remove: [action.label!.keyword] } };
    case 'add_tag':
      return { keywords: { add: [action.tag!.keyword] } };
    case 'remove_tag':
      return { keywords: { remove: [action.tag!.keyword] } };
  }
}

async function resolveBulkAction(ctx: AgentToolContext, args: Record<string, unknown>): Promise<ResolvedAction> {
  const raw = args.action;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('action must be an object with a "type"');
  const a = raw as Record<string, unknown>;
  const type = a.type;
  if (typeof type !== 'string' || !(BULK_ACTIONS as readonly string[]).includes(type)) {
    throw new ToolError(`action.type must be one of: ${BULK_ACTIONS.join(', ')}`);
  }
  const resolved: ResolvedAction = { type: type as BulkActionType };
  const needFolder = async (ref: string) => {
    const mb = await resolveMailboxRef(ctx, ref);
    resolved.folder = { id: mb.id, name: mb.name };
  };
  if (type === 'move') {
    const folder = optionalString(a, 'folder', { max: 320 });
    if (folder === undefined) throw new ToolError('action.folder is required for a move');
    await needFolder(folder);
  } else if (type === 'archive' || type === 'trash' || type === 'not_spam') {
    const mailboxes = await loadMailboxes(ctx);
    const mb =
      type === 'archive'
        ? requireSpecialMailbox(mailboxes, ['archive'], ['Archive'], 'Archive')
        : type === 'trash'
          ? requireSpecialMailbox(mailboxes, ['trash'], ['Trash'], 'Trash')
          : requireSpecialMailbox(mailboxes, ['inbox'], ['Inbox'], 'Inbox');
    resolved.folder = { id: mb.id, name: mb.name };
  } else if (type === 'mark_spam') {
    const mailboxes = await loadMailboxes(ctx);
    const mb = requireSpecialMailbox(mailboxes, ['junk', 'spam'], ['Junk', 'Spam'], 'Junk/Spam');
    resolved.folder = { id: mb.id, name: mb.name };
  } else if (type === 'add_label' || type === 'remove_label') {
    const label = optionalString(a, 'label', { max: 200 });
    if (label === undefined) throw new ToolError(`action.label is required for ${type}`);
    resolved.label = resolveLabelKeyword(ctx, label);
  } else if (type === 'add_tag' || type === 'remove_tag') {
    const tag = optionalString(a, 'tag', { max: 200 });
    if (tag === undefined) throw new ToolError(`action.tag is required for ${type}`);
    resolved.tag = tagFromInput(tag);
    if (type === 'add_tag') ctx.store.registerTag(resolved.tag.id, ctx.now());
  }
  return resolved;
}

function describeAction(action: ResolvedAction): string {
  switch (action.type) {
    case 'move':
      return `move to folder "${action.folder!.name}"`;
    case 'archive':
      return 'archive';
    case 'trash':
      return 'move to Trash';
    case 'mark_spam':
      return 'mark as spam';
    case 'not_spam':
      return 'mark as not spam';
    case 'mark_read':
      return 'mark as read';
    case 'mark_unread':
      return 'mark as unread';
    case 'flag':
      return 'flag';
    case 'unflag':
      return 'unflag';
    case 'add_label':
      return `add label "${action.label!.id}"`;
    case 'remove_label':
      return `remove label "${action.label!.id}"`;
    case 'add_tag':
      return `add tag "${action.tag!.id}"`;
    case 'remove_tag':
      return `remove tag "${action.tag!.id}"`;
  }
}

export const bulkApplyTool: AgentTool = {
  name: 'bulk_apply',
  description:
    'Apply one action (move, archive, trash, mark_spam, not_spam, mark_read, mark_unread, flag, unflag, add_label, remove_label, add_tag, remove_tag) to every email matching a search (same filters as search_emails). Runs in batches, returns counts and a sample, and records ONE undo id for the whole batch. Reversible except trash is recoverable via undo too; nothing here is permanent.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: {
      search: {
        type: 'object',
        properties: { ...SEARCH_PROPERTIES },
        additionalProperties: false,
        description: 'Same filters as search_emails; all given filters are combined with AND.',
      },
      action: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: [...BULK_ACTIONS] },
          folder: { type: 'string', maxLength: 320, description: 'Target folder for action.type = move.' },
          label: { type: 'string', maxLength: 200, description: 'Configured label id for add_label / remove_label.' },
          tag: { type: 'string', maxLength: 200, description: 'Tag id such as "work/clients" for add_tag / remove_tag.' },
        },
        required: ['type'],
        additionalProperties: false,
      },
      max_emails: { type: 'integer', minimum: 1, maximum: 5000, description: 'Cap on emails processed in this call (also capped by agent.maxBulkEmails).' },
    },
    required: ['search', 'action'],
    additionalProperties: false,
  },
  async execute(ctx, args): Promise<AgentToolOutcome> {
    const searchRaw = args.search;
    if (searchRaw === null || typeof searchRaw !== 'object' || Array.isArray(searchRaw)) throw new ToolError('search must be an object of search filters');
    const search = searchRaw as Record<string, unknown>;
    const { filter, description } = await resolveSearchArgs(ctx, search);
    const action = await resolveBulkAction(ctx, args);

    const cap = Math.min(optionalInteger(args, 'max_emails', 1, 5000) ?? ctx.agent.maxBulkEmails, ctx.agent.maxBulkEmails);
    const PAGE = 200;
    const ids: string[] = [];
    let total: number | undefined;
    let position = 0;
    while (ids.length < cap) {
      const want = Math.min(PAGE, cap - ids.length);
      const res = await ctx.mail.searchEmails({ ...filter, limit: want, position });
      const pageIds = Array.isArray(res.ids) ? res.ids : [];
      if (typeof res.total === 'number') total = res.total;
      ids.push(...pageIds);
      if (pageIds.length < want) break;
      position += pageIds.length;
    }
    const seen = new Set<string>();
    const uniqueIds = ids.filter((id) => {
      if (typeof id !== 'string' || seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    const sample: Array<Record<string, unknown>> = [];
    const failures: Array<{ id: string; error: string }> = [];
    const prevItems: Array<Record<string, unknown>> = [];
    const nextItems: Array<Record<string, unknown>> = [];
    const changedIds: string[] = [];
    let unchanged = 0;
    let failed = 0;
    const BATCH = 25;

    for (let i = 0; i < uniqueIds.length; i += BATCH) {
      const batchIds = uniqueIds.slice(i, i + BATCH);
      let emails: Awaited<ReturnType<typeof fetchEmailsByIds>> = [];
      try {
        emails = await fetchEmailsByIds(ctx, batchIds);
      } catch {
        // Fall through: every id in this batch is reported as failed below.
      }
      const byId = new Map(emails.map((e) => [e.id, e]));
      for (const id of batchIds) {
        const email = byId.get(id);
        if (!email) {
          failed += 1;
          if (failures.length < 20) failures.push({ id, error: 'email not found' });
          continue;
        }
        try {
          const before: EmailState = { keywords: [...email.keywords].sort(), mailboxIds: [...email.mailboxIds].sort() };
          const t = transitionFor(action, before);
          const res = await applyStateTransition(ctx, id, before, t);
          if (!res.changed) {
            unchanged += 1;
            continue;
          }
          changedIds.push(id);
          prevItems.push({ emailId: id, ...res.before });
          nextItems.push({ emailId: id, ...res.after });
          if (sample.length < 10) {
            sample.push({
              id,
              subject: email.subject,
              from: email.from.map((a) => formatAddress(a)),
              date: email.receivedAt ?? email.sentAt ?? null,
              keywords: res.after.keywords,
              mailbox_ids: res.after.mailboxIds,
            });
          }
        } catch (err) {
          failed += 1;
          if (failures.length < 20) failures.push({ id, error: err instanceof Error ? err.message : 'action failed' });
        }
      }
    }

    const undoable = changedIds.length > 0;
    const undoId = undoable
      ? ctx.store.insertAudit({
          actionId: ctx.actionId,
          toolName: 'bulk_apply',
          emailId: null,
          previousState: { action: describeAction(action), items: prevItems },
          newState: { action: describeAction(action), items: nextItems },
          undoable: true,
          createdAt: ctx.now(),
        })
      : null;

    const matched = total ?? uniqueIds.length;
    const capped = matched > uniqueIds.length;
    const addedKeyword = action.type === 'add_tag' ? action.tag?.keyword : action.type === 'add_label' ? action.label?.keyword : undefined;
    const bulwark = changedIds.length > 0 ? await syncBulwarkTags(ctx, addedKeyword ? [addedKeyword] : undefined) : undefined;
    return {
      data: {
        status: 'done',
        action: action.type,
        action_description: describeAction(action),
        search: description,
        matched,
        processed: uniqueIds.length,
        capped,
        succeeded: changedIds.length,
        ...(bulwark !== undefined ? { bulwark } : {}),
        unchanged,
        failed,
        sample,
        ...(failures.length > 0 ? { failures } : {}),
        undo_id: undoId,
        note: capped
          ? `Only ${uniqueIds.length} of ${matched} matching emails were processed (cap ${cap}); run again or raise agent.maxBulkEmails.`
          : undoable
            ? `One undo id (${undoId}) reverses all ${changedIds.length} changed emails.`
            : 'Nothing needed to change.',
      },
      emailIds: changedIds.slice(0, 100),
      summary: `bulk ${describeAction(action)} on ${changedIds.length} of ${uniqueIds.length} matching emails (${description})`,
      auditId: undoId ?? undefined,
    };
  },
};
