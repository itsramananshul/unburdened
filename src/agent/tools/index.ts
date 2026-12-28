// Tool registry: assembles every agent tool and provides the model-facing tool specs
// and short human descriptions for pending-approval prompts.

import type { AgentToolSpec } from '../provider.ts';
import type { AgentToolName } from '../tool-names.ts';
import { bulkApplyTool } from './bulk.ts';
import { calendarTools } from './calendar.ts';
import { destructiveTools } from './destructive.ts';
import { draftTools } from './draft.ts';
import { folderTools } from './folders.ts';
import { mutateTools } from './mutate.ts';
import {
  findFreeTimeTool,
  findNeedsReplyTool,
  getEmailTool,
  getThreadTool,
  listEventsTool,
  listLabelsTool,
  listMailboxesTool,
  listTagsTool,
  resolveContactTool,
  searchEmailsTool,
  summarizeThreadTool,
} from './read.ts';
import { sendTools } from './send.ts';
import { tagTools } from './tags.ts';
import type { AgentTool } from './types.ts';
import { unsubscribeTool } from './unsubscribe.ts';
import { undoTool } from './undo.ts';

export const READ_TOOLS: AgentTool[] = [
  searchEmailsTool,
  getEmailTool,
  getThreadTool,
  summarizeThreadTool,
  listLabelsTool,
  listMailboxesTool,
  findNeedsReplyTool,
  resolveContactTool,
  listTagsTool,
  listEventsTool,
  findFreeTimeTool,
];

export const ALL_AGENT_TOOLS: AgentTool[] = [
  ...READ_TOOLS,
  ...mutateTools,
  ...draftTools,
  ...tagTools,
  ...folderTools,
  bulkApplyTool,
  unsubscribeTool,
  undoTool,
  ...sendTools,
  ...destructiveTools,
  ...calendarTools,
];

const BY_NAME = new Map<string, AgentTool>(ALL_AGENT_TOOLS.map((t) => [t.name, t]));

export function getAgentTool(name: string): AgentTool | undefined {
  return BY_NAME.get(name);
}

export function toolSpecs(): AgentToolSpec[] {
  return ALL_AGENT_TOOLS.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function clip(value: unknown, max = 60): string {
  const s = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 3) + '...' : flat;
}

function addrList(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value
    .slice(0, 5)
    .map((v) => clip(v, 80))
    .join(', ');
}

function searchText(search: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['text', 'from', 'to', 'subject', 'folder', 'mailbox', 'label', 'tag', 'after', 'before', 'unread']) {
    if (search[key] !== undefined && search[key] !== null && search[key] !== '') parts.push(`${key}: ${clip(search[key], 40)}`);
  }
  return parts.length > 0 ? parts.join(', ') : 'all mail';
}

/**
 * One-line, human-readable description of a tool call (no email content, arguments clipped).
 * Used as the summary of pending actions and in audit/log lines.
 */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
  const id = () => clip(args.email_id ?? args.folder_pin ?? '', 80);
  switch (name) {
    case 'search_emails':
      return `search emails (${searchText(args)})`;
    case 'get_email':
      return `read email ${id()}`;
    case 'get_thread':
    case 'summarize_thread':
      return `${name === 'get_thread' ? 'read' : 'summarize'} thread ${clip(args.thread_id ?? args.email_id ?? '', 80)}`;
    case 'list_labels':
      return 'list labels';
    case 'list_mailboxes':
      return 'list folders';
    case 'find_needs_reply':
      return 'find emails that need a reply';
    case 'resolve_contact':
      return `resolve contact "${clip(args.name, 60)}"`;
    case 'list_tags':
      return 'list tags';
    case 'list_events':
      return `list calendar events from ${clip(args.from ?? '(now)', 30)} to ${clip(args.to ?? '(default)', 30)}`;
    case 'find_free_time':
      return `find free time (${clip(args.duration_minutes ?? 30, 8)} min between ${clip(args.from, 30)} and ${clip(args.to, 30)})`;
    case 'add_label':
    case 'remove_label':
      return `${name === 'add_label' ? 'add' : 'remove'} label "${clip(args.label, 40)}" on email ${id()}`;
    case 'archive':
      return `archive email ${id()}`;
    case 'move_to_inbox':
      return `move email ${id()} to Inbox`;
    case 'mark_read':
      return `mark email ${id()} read`;
    case 'mark_unread':
      return `mark email ${id()} unread`;
    case 'flag':
      return `flag email ${id()}`;
    case 'unflag':
      return `unflag email ${id()}`;
    case 'trash':
      return `move email ${id()} to Trash`;
    case 'mark_spam':
      return `mark email ${id()} as spam`;
    case 'not_spam':
      return `mark email ${id()} as not spam`;
    case 'create_draft_reply':
      return `create draft reply to email ${id()}`;
    case 'create_draft':
      return `create draft to ${clip(addrList(args.to), 80)} (subject: "${clip(args.subject, 60)}")`;
    case 'add_tag':
    case 'remove_tag':
      return `${name === 'add_tag' ? 'add' : 'remove'} tag "${clip(args.tag, 60)}" on email ${id()}`;
    case 'create_tag':
      return `create tag "${clip(args.tag ?? args.name, 60)}"`;
    case 'create_folder':
      return `create folder "${clip(args.name, 60)}"`;
    case 'rename_folder':
      return `rename folder ${clip(args.folder, 60)} to "${clip(args.new_name, 60)}"`;
    case 'move_folder':
      return `move folder ${clip(args.folder, 60)} to ${clip(args.parent ?? args.parent_id ?? 'top level', 60)}`;
    case 'delete_folder':
      return `delete folder ${clip(args.folder, 60)}${args.move_mail_to ? ` (moving its mail to ${clip(args.move_mail_to, 60)})` : ''}`;
    case 'bulk_apply': {
      const action = (args.action && typeof args.action === 'object' ? args.action : {}) as Record<string, unknown>;
      const search = (args.search && typeof args.search === 'object' ? args.search : {}) as Record<string, unknown>;
      const target = action.folder ?? action.label ?? action.tag;
      return `bulk ${clip(action.type, 20)}${target ? ` "${clip(target, 40)}"` : ''} on emails matching (${searchText(search)})`;
    }
    case 'unsubscribe':
      return `unsubscribe using email ${id()}`;
    case 'undo':
      return args.audit_id !== undefined ? `undo change #${clip(args.audit_id, 20)}` : 'undo the most recent change';
    case 'send_email':
      return `send email to ${clip(addrList(args.to), 120)} (subject: "${clip(args.subject, 60)}")${args.send_at ? ` scheduled ${clip(args.send_at, 30)}` : ''}`;
    case 'reply':
      return `reply to email ${id()} (subject: "${clip(args.subject, 60)}")`;
    case 'reply_all':
      return `reply all to email ${id()}`;
    case 'forward':
      return `forward email ${id()} to ${clip(addrList(args.to), 120)}`;
    case 'cancel_send':
      return `cancel held send ${clip(args.send_id, 60)}`;
    case 'delete_permanently':
      return `PERMANENTLY delete email ${id()} from Trash`;
    case 'empty_trash':
      return 'PERMANENTLY empty the Trash folder';
    case 'create_event':
      return `create calendar event "${clip(args.title, 60)}" ${clip(args.start, 30)} - ${clip(args.end, 30)}`;
    default:
      return name;
  }
}

export function toolNamesList(): AgentToolName[] {
  return ALL_AGENT_TOOLS.map((t) => t.name);
}
