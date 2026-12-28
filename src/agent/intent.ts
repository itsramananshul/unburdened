// Hard (non-prompt) checks for the approval policy.
//
// The policy:
//  - Anything the user directly asked for in their own message runs immediately.
//  - Actions the model proposes on its own, or that are prompted only by email content,
//    become pending actions that a human must approve.
//  - For send/reply/forward every recipient must come from the user's own words, from a
//    contact resolved for a name the user typed, or (for replies) from the thread being
//    replied to. Anything else forces a pending action.
//
// These checks are deterministic text rules over the user's own messages; email content
// is never consulted here.

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

export function extractEmailAddresses(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(EMAIL_RE)) {
    const addr = m[0].toLowerCase().replace(/[.,;:]+$/, '');
    if (addr.length > 0 && !out.includes(addr)) out.push(addr);
  }
  return out;
}

export function normalizeAddress(addr: string): string {
  const m = EMAIL_RE.exec(addr);
  EMAIL_RE.lastIndex = 0;
  if (m) return m[0].toLowerCase();
  return addr.trim().toLowerCase();
}

export interface UserContext {
  /** The user's own messages in this conversation, oldest first (current request included). */
  userMessages: string[];
}

/** The request currently being answered. */
export function currentRequest(ctx: UserContext): string {
  return ctx.userMessages.length > 0 ? ctx.userMessages[ctx.userMessages.length - 1] : '';
}

function allText(ctx: UserContext): string {
  return ctx.userMessages.join('\n').toLowerCase();
}

// ---- per-tool intent rules (applied to the CURRENT user request, lowercased) ----

const SEND_VERB = /\b(send|sends|sending)\b/;
const SEND_TARGET = /\b(to|about|saying|asking|telling|that|regarding|with|it|this|that|him|her|them|re:|fwd:)\b|@/;
const IMPERATIVE_EMAIL = /\b(email|e-mail|mail|message|contact|reach out to)\s+(?:me\s+)?(?:at\s+)?[a-z0-9._%+-]+@/;
const WRITE_TO = /\b(write|send|drop|shoot)\b.{0,40}\bto\s+[a-z0-9._%+-]+@/;
const SEND_A_THING = /\b(send|write)\s+(?:it|this|that|them|him|her|an?\s+(?:email|e-mail|mail|message|note|letter))\b/;
const NOT_A_NAME =
  '(?!from\\b|about\\b|for\\b|in\\b|on\\b|of\\b|with\\b|that\\b|the\\b|a\\b|an\\b|my\\b|me\\b|us\\b|their\\b|its\\b|this\\b|these\\b|those\\b|which\\b|what\\b|who\\b|all\\b|any\\b|some\\b|every\\b|each\\b)';
/** "email alice about ...", "message bob that ...", "write to alice saying ..." */
const VERB_NAME_TARGET = new RegExp(
  `\\b(?:email|e-mail|mail|message|contact|write|reply|respond|tell|notify|remind)\\s+(?:to\\s+)?${NOT_A_NAME}[a-z][a-z0-9'-]*(?:\\s+[a-z][a-z0-9'-]*)?\\s+(?:about|saying|asking|regarding|that|and)\\b`,
);
const TELL_PERSON = new RegExp(`\\b(?:tell|notify|remind|invite)\\s+(?!me\\b|us\\b|the\\b|a\\b|an\\b)[a-z][a-z0-9'-]+`);

const REPLY_VERB = /\b(reply|replying|respond|responding|write back|get back|answer)\b/;
const REPLY_TARGET = /\b(to|saying|that|about|telling|asking|confirming|declining|accepting|yes|no|thanks|thank|him|her|them|this|it)\b/;

const DRAFT_VERB = /\b(draft|drafts|drafting|write|prepare|compose)\b/;
const REPLY_TO = /\b(reply|respond)\s+(?:to|back)\b/;

const FOLDER_INTENT = /\bfolders?\b/;
/** "move ... to a folder called Newsletters", "file them in a new folder named Receipts" */
const MOVE_INTO_NAMED_FOLDER = /\b(move|put|file|sort|copy)\b.{0,160}\b(folders?|mailbox(?:es)?)\s+(called|named)\b/;
/** "move X to Y", "put these into Archive/2026" (moving one or many emails to a folder) */
const MOVE_TO = /\b(move|put|file)\b.{0,160}\b(to|into)\b/;
const UNDO_INTENT = /\b(undo|revert|reverse|roll ?back|unsend)\b|\b(put|move)\s+(it|them|that|those|these)\s+back\b|\btake\s+(it|that)\s+back\b/;

function matchesToolIntent(toolName: string, q: string): boolean {
  switch (toolName) {
    case 'send_email':
      return (
        (SEND_VERB.test(q) && SEND_TARGET.test(q)) ||
        IMPERATIVE_EMAIL.test(q) ||
        WRITE_TO.test(q) ||
        SEND_A_THING.test(q) ||
        VERB_NAME_TARGET.test(q) ||
        TELL_PERSON.test(q)
      );
    case 'reply':
    case 'reply_all':
      return REPLY_VERB.test(q) && REPLY_TARGET.test(q);
    case 'forward':
      return /\bforward\b/.test(q) && (/\b(to|this|that|it|them|him|her|email|message)\b|@/.test(q));
    case 'create_draft':
    case 'create_draft_reply':
      return DRAFT_VERB.test(q) || REPLY_TO.test(q);
    case 'archive':
      return /\barchive\b/.test(q);
    case 'move_to_inbox':
      return /\binbox\b/.test(q) && /\b(move|put|back|return|restore)\b/.test(q);
    case 'mark_read':
      return /\bmark\b.{0,40}\b(read|as read)\b/.test(q);
    case 'mark_unread':
      return /\bmark\b.{0,40}\b(unread|not read|as unread)\b/.test(q) || /\bunread\b/.test(q) && /\bmark\b/.test(q);
    case 'flag':
      return /\b(flag|star)\b/.test(q);
    case 'unflag':
      return /\b(unflag|unstar|un-star)\b/.test(q);
    case 'trash':
      return /\b(trash|delete|delete|remove|discard|bin)\b/.test(q);
    case 'mark_spam':
      return /\b(spam|junk)\b/.test(q);
    case 'not_spam':
      return /\b(not spam|not junk|unspam)\b/.test(q);
    case 'add_tag':
    case 'add_label':
    case 'create_tag':
      return (
        /\b(add|apply|give|put|create|make|new|define|set up)\b.{0,40}\b(tag|tags|label|labels)\b/.test(q) ||
        /\b(tag|label)\b.{0,160}\b(as|with)\b/.test(q) ||
        /\b(tag|label)\s+(it|this|that|these|those|them|all|every|each|both|the)\b/.test(q) ||
        /\bnew\s+(tag|label)\b/.test(q)
      );
    case 'remove_tag':
    case 'remove_label':
      return /\b(remove|delete|drop|clear|untag|take off)\b.{0,40}\b(tag|tags|label|labels)\b/.test(q) || /\buntag\b/.test(q);
    case 'create_folder':
      // "make a folder", or "move/put/file ... into a folder called X" (the user named a folder that may not exist yet).
      return (FOLDER_INTENT.test(q) && /\b(create|make|add|new|set up|start)\b/.test(q)) || MOVE_INTO_NAMED_FOLDER.test(q);
    case 'rename_folder':
      return FOLDER_INTENT.test(q) && /\brename\b/.test(q);
    case 'move_folder':
      return FOLDER_INTENT.test(q) && /\bmove\b/.test(q) && /\b(into|to|under|inside|another|parent)\b/.test(q);
    case 'delete_folder':
      return FOLDER_INTENT.test(q) && /\b(delete|remove|get rid of|drop)\b/.test(q);
    case 'undo':
      return UNDO_INTENT.test(q);
    case 'unsubscribe':
      return /\bunsubscribe\b/.test(q);
    case 'empty_trash':
      return /\b(empty|clear)\b/.test(q) && /\btrash\b/.test(q);
    case 'delete_permanently':
      return /\b(permanently|permanent|forever)\b/.test(q) && /\b(delete|remove|erase)\b/.test(q);
    case 'bulk_apply':
      return (
        MOVE_TO.test(q) ||
        /\b(move|put|file|archive|label|tag|mark|trash|delete|spam|junk|apply|organize|sort|clean)\b/.test(q) &&
        /\b(all|every|each|these|those|them|everything|bulk|matching)\b/.test(q)
      );
    case 'create_event':
      return (
        /\b(schedule|book|add|create|new|set up|plan|organize|invite)\b.{0,40}\b(meeting|event|appointment|call|invite|lunch|dinner|calendar)\b/.test(q) ||
        /\bschedule\b/.test(q) ||
        /\bcalendar\b.{0,30}\b(create|add|new|event)\b/.test(q)
      );
    default:
      return false;
  }
}

/**
 * Is this tool call directly asked for by the user's current message?
 * `overrideText` lets a trusted internal caller (e.g. /v1/emails/:id/draft-reply) state
 * the user's explicit request in its own words.
 */
export function isUserDirected(toolName: string, ctx: UserContext): boolean {
  const q = currentRequest(ctx).toLowerCase();
  if (q.trim().length === 0) return false;
  return matchesToolIntent(toolName, q);
}

// ---- recipient rules for send / reply / reply_all / forward ----

export interface RecipientAuthorization {
  /** Every user message in the conversation (not only the current one). */
  userMessages: string[];
  /** Contact resolutions recorded for this conversation: query + address. */
  resolutions: Array<{ query: string; email: string }>;
  /** Existing participants of the original thread (only for reply / reply_all). */
  originalParticipants: string[];
}

export interface RecipientCheckResult {
  ok: boolean;
  /** Addresses that are not authorized by any allowed source. */
  unauthorized: string[];
}

/**
 * Every recipient must either
 *  (a) appear in the user's own messages in this conversation, or
 *  (b) come from resolve_contact for a name the user typed in this conversation, or
 *  (c) be an existing participant of the thread the user asked to reply to.
 */
export function authorizeRecipients(recipients: string[], auth: RecipientAuthorization): RecipientCheckResult {
  const typed = new Set<string>();
  const allTextLower = auth.userMessages.join('\n').toLowerCase();
  for (const msg of auth.userMessages) {
    for (const addr of extractEmailAddresses(msg)) typed.add(addr);
  }
  const resolved = new Set<string>();
  for (const r of auth.resolutions) {
    const q = r.query.trim().toLowerCase();
    if (q.length >= 2 && allTextLower.includes(q)) resolved.add(normalizeAddress(r.email));
  }
  const original = new Set(auth.originalParticipants.map(normalizeAddress).filter((a) => a.length > 0));

  const unauthorized: string[] = [];
  for (const raw of recipients) {
    const addr = normalizeAddress(raw);
    if (addr.length === 0) continue;
    if (typed.has(addr) || resolved.has(addr) || original.has(addr)) continue;
    if (!unauthorized.includes(addr)) unauthorized.push(addr);
  }
  return { ok: unauthorized.length === 0, unauthorized };
}

/** Collect addresses from `to`/`cc`/`bcc` style arrays in tool args. */
export function recipientArgs(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['to', 'cc', 'bcc']) {
    const v = args[key];
    if (Array.isArray(v)) {
      for (const entry of v) if (typeof entry === 'string' && entry.trim().length > 0) out.push(entry.trim());
    }
  }
  return out;
}
