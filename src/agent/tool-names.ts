// Canonical list of agent tool names and categories.
//
// The agent covers what a full webmail client (Bulwark on JMAP) can do: reading,
// organizing, folders, tags, bulk actions, sending, contacts, unsubscribe and calendar.
// Safety comes from the approval policy (see config.ts / intent.ts / runtime.ts), not
// from withholding tools.

export type ToolCategory = 'read' | 'reversible' | 'draft' | 'send' | 'destructive';

export const READ_TOOL_NAMES = [
  'search_emails',
  'get_email',
  'get_thread',
  'summarize_thread',
  'list_labels',
  'list_mailboxes',
  'find_needs_reply',
  'resolve_contact',
  'list_tags',
  'list_events',
  'find_free_time',
] as const;

export const REVERSIBLE_TOOL_NAMES = [
  'add_label',
  'remove_label',
  'archive',
  'move_to_inbox',
  'mark_read',
  'mark_unread',
  'flag',
  'unflag',
  'trash',
  'mark_spam',
  'not_spam',
  'add_tag',
  'remove_tag',
  'create_tag',
  'create_folder',
  'rename_folder',
  'move_folder',
  'delete_folder',
  'bulk_apply',
  'unsubscribe',
  'undo',
] as const;

export const DRAFT_TOOL_NAMES = ['create_draft_reply', 'create_draft'] as const;

export const SEND_TOOL_NAMES = ['send_email', 'reply', 'reply_all', 'forward', 'cancel_send'] as const;

export const DESTRUCTIVE_TOOL_NAMES = ['empty_trash', 'delete_permanently'] as const;

export const ALL_TOOL_NAMES = [
  ...READ_TOOL_NAMES,
  ...REVERSIBLE_TOOL_NAMES,
  ...DRAFT_TOOL_NAMES,
  ...SEND_TOOL_NAMES,
  ...DESTRUCTIVE_TOOL_NAMES,
] as const;

export type AgentToolName = (typeof ALL_TOOL_NAMES)[number];

export const TOOL_CATEGORY: Record<AgentToolName, ToolCategory> = {
  search_emails: 'read',
  get_email: 'read',
  get_thread: 'read',
  summarize_thread: 'read',
  list_labels: 'read',
  list_mailboxes: 'read',
  find_needs_reply: 'read',
  resolve_contact: 'read',
  list_tags: 'read',
  list_events: 'read',
  find_free_time: 'read',
  add_label: 'reversible',
  remove_label: 'reversible',
  archive: 'reversible',
  move_to_inbox: 'reversible',
  mark_read: 'reversible',
  mark_unread: 'reversible',
  flag: 'reversible',
  unflag: 'reversible',
  trash: 'reversible',
  mark_spam: 'reversible',
  not_spam: 'reversible',
  add_tag: 'reversible',
  remove_tag: 'reversible',
  create_tag: 'reversible',
  create_folder: 'reversible',
  rename_folder: 'reversible',
  move_folder: 'reversible',
  delete_folder: 'reversible',
  bulk_apply: 'reversible',
  unsubscribe: 'reversible',
  undo: 'reversible',
  create_draft_reply: 'draft',
  create_draft: 'draft',
  send_email: 'send',
  reply: 'send',
  reply_all: 'send',
  forward: 'send',
  cancel_send: 'send',
  empty_trash: 'destructive',
  delete_permanently: 'destructive',
};

/** Tools that can only ever run after an explicit human approval of a pending action. */
export const ALWAYS_APPROVAL_TOOLS: ReadonlySet<string> = new Set<string>(DESTRUCTIVE_TOOL_NAMES);

/** Tools that run without needing a user directive (read-only tools and cancelling a held send). */
export const ALWAYS_ALLOWED_TOOLS: ReadonlySet<string> = new Set<string>([...READ_TOOL_NAMES, 'cancel_send']);

/** Tools that actually send mail (through the undo-send window). */
export const OUTBOUND_TOOL_NAMES: ReadonlySet<string> = new Set<string>(['send_email', 'reply', 'reply_all', 'forward']);

export function isAgentToolName(name: string): name is AgentToolName {
  return (ALL_TOOL_NAMES as readonly string[]).includes(name);
}

/** Bulwark shows a tag for every JMAP keyword "$label:<id>". */
export const TAG_KEYWORD_PREFIX = '$label:';
