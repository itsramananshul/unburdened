// Shared helpers for agent tools: argument parsing, mailbox resolution, tag/label keyword
// formats, search execution, state snapshots and audit recording.

import { keywordAllowed, labelIdFromKeyword, KEYWORD_MAX_LENGTH } from '../../config.ts';
import type { Mailbox } from '../../backends/mail-store.ts';
import { formatAddress, type ClassificationEmail, type EmailMeta } from '../../mail/email.ts';
import { sanitizeForFence } from '../fence.ts';
import type { AgentEmailFilter, AgentMailStore } from '../mail-access.ts';
import { ToolError } from '../errors.ts';
import { TAG_KEYWORD_PREFIX } from '../tool-names.ts';
import type { AgentToolContext, AgentToolOutcome } from './types.ts';

// ---- argument helpers ----

export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 3) return text.slice(0, Math.max(0, max));
  return text.slice(0, max - 3) + '...';
}

export function requireString(
  args: Record<string, unknown>,
  key: string,
  opts: { min?: number; max?: number; trim?: boolean } = {},
): string {
  const v = args[key];
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`);
  const min = opts.min ?? 1;
  const max = opts.max ?? 20000;
  const value = opts.trim === false ? v : v.trim();
  if (value.trim().length < min) throw new ToolError(`${key} must not be empty`);
  if (value.length > max) throw new ToolError(`${key} is too long (max ${max} characters)`);
  return value;
}

export function optionalString(
  args: Record<string, unknown>,
  key: string,
  opts: { min?: number; max?: number; trim?: boolean } = {},
): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`);
  const min = opts.min ?? 0;
  const max = opts.max ?? 20000;
  const value = opts.trim === false ? v : v.trim();
  if (min > 0 && value.trim().length < min) throw new ToolError(`${key} must not be empty when provided`);
  if (value.length > max) throw new ToolError(`${key} is too long (max ${max} characters)`);
  return value;
}

export function optionalInteger(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ToolError(`${key} must be an integer between ${min} and ${max}`);
  }
  return v;
}

export function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new ToolError(`${key} must be a boolean`);
  return v;
}

export function stringArray(
  args: Record<string, unknown>,
  key: string,
  opts: { required?: boolean; min?: number; max?: number; maxItemLength?: number } = {},
): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) {
    if (opts.required) throw new ToolError(`${key} is required`);
    return undefined;
  }
  if (!Array.isArray(v)) throw new ToolError(`${key} must be an array of strings`);
  const min = opts.min ?? 0;
  const max = opts.max ?? 50;
  const maxItemLength = opts.maxItemLength ?? 320;
  if (v.length < min) throw new ToolError(`${key} must contain at least ${min} item(s)`);
  if (v.length > max) throw new ToolError(`${key} must contain at most ${max} item(s)`);
  const out: string[] = [];
  for (const entry of v) {
    if (typeof entry !== 'string') throw new ToolError(`${key} must be an array of strings`);
    const s = entry.trim();
    if (s.length === 0) throw new ToolError(`${key} must not contain empty strings`);
    if (s.length > maxItemLength) throw new ToolError(`${key} entries are too long`);
    out.push(s);
  }
  return out;
}

// ---- email address validation ----

// Deliberately simple: a non-empty local part, one @, a dotted domain, no whitespace,
// control characters or characters that could break a header.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > 254) return false;
  if (/[\s\x00-\x1f\x7f]/.test(value)) return false;
  return EMAIL_RE.test(value);
}

export function validateEmailList(list: string[] | undefined, field: string): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    // Accept "Name <addr@example.test>" by extracting the address.
    const m = /<([^<>]+)>\s*$/.exec(raw);
    const addr = (m ? m[1] : raw).trim();
    if (!isValidEmailAddress(addr)) throw new ToolError(`${field} contains an invalid email address: "${raw}"`);
    const lower = addr.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
  }
  return out;
}

// ---- label and tag keywords ----

/** Resolve a configured label reference (label id, configured keyword, or prefixed id) to its keyword. */
export function resolveLabelKeyword(ctx: AgentToolContext, ref: string): { id: string; keyword: string } {
  const prefix = ctx.app.labels.keywordPrefix;
  const trimmed = ref.trim();
  if (trimmed.length === 0) throw new ToolError('label must not be empty');
  let id: string | null = null;
  if (trimmed.startsWith(prefix)) id = trimmed.slice(prefix.length);
  else if (ctx.app.labelIndex.defs.has(trimmed)) id = trimmed;
  else id = labelIdFromKeyword(trimmed, prefix);
  if (id === null || !ctx.app.labelIndex.defs.has(id)) {
    throw new ToolError(`Unknown label "${ref}". Use list_labels to see configured label ids.`);
  }
  const def = ctx.app.labelIndex.defs.get(id)!;
  return { id, keyword: def.keyword };
}

/**
 * Normalize a tag reference to the Bulwark keyword format "$label:<id>".
 * Accepts "work/clients" or "$label:work/clients"; ids are lowercase a-z0-9, '-', with '/'
 * for nesting. Case is folded to lowercase.
 */
export function tagFromInput(input: string): { id: string; keyword: string } {
  let raw = input.trim().toLowerCase();
  if (raw.startsWith(TAG_KEYWORD_PREFIX)) raw = raw.slice(TAG_KEYWORD_PREFIX.length);
  raw = raw.replace(/^\/+|\/+$/g, '');
  if (raw.length === 0) throw new ToolError('tag must not be empty');
  if (raw.length > 100) throw new ToolError('tag id is too long (max 100 characters)');
  const segments = raw.split('/');
  if (segments.length > 8) throw new ToolError('tag id can have at most 8 "/"-separated levels');
  for (const seg of segments) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(seg)) {
      throw new ToolError(
        `Invalid tag "${input}": each "/"-separated part must use lowercase letters, digits and single hyphens (for example "work/clients")`,
      );
    }
  }
  const keyword = TAG_KEYWORD_PREFIX + raw;
  const bad = keywordAllowed(keyword);
  if (bad) throw new ToolError(`Invalid tag "${input}": ${bad}`);
  return { id: raw, keyword };
}

/** Tags currently present as keywords on an email (raw ids, not re-validated). */
export function tagsFromKeywords(keywords: string[]): string[] {
  return keywords.filter((k) => k.startsWith(TAG_KEYWORD_PREFIX)).map((k) => k.slice(TAG_KEYWORD_PREFIX.length));
}

export function labelsFromKeywords(ctx: AgentToolContext, keywords: string[]): string[] {
  const prefix = ctx.app.labels.keywordPrefix;
  const out: string[] = [];
  for (const kw of keywords) {
    const id = labelIdFromKeyword(kw, prefix);
    if (id !== null && ctx.app.labelIndex.defs.has(id)) out.push(id);
  }
  return out;
}

// ---- mailboxes ----

export async function loadMailboxes(ctx: AgentToolContext): Promise<Mailbox[]> {
  return (await ctx.mail.listMailboxes()).mailboxes;
}

export function findMailbox(mailboxes: Mailbox[], ref: string): Mailbox | undefined {
  const r = ref.trim();
  if (r.length === 0) return undefined;
  const lower = r.toLowerCase();
  const byId = mailboxes.find((m) => m.id === r);
  if (byId) return byId;
  const byRole = mailboxes.find((m) => (m.role ?? '').toLowerCase() === lower || (m.role === 'junk' && lower === 'spam'));
  if (byRole) return byRole;
  const byName = mailboxes.find((m) => m.name.toLowerCase() === lower);
  if (byName) return byName;
  // Allow a slash-separated path like "Work/Clients".
  const parts = lower.split('/').filter((p) => p.length > 0);
  if (parts.length > 1) {
    let parentId: string | null = null;
    let current: Mailbox | undefined;
    for (const part of parts) {
      current = mailboxes.find((m) => m.name.toLowerCase() === part && (m.parentId ?? null) === parentId);
      if (!current) return undefined;
      parentId = current.id;
    }
    return current;
  }
  return undefined;
}

export function findRoleMailbox(mailboxes: Mailbox[], roles: string[], names: string[]): Mailbox | undefined {
  for (const role of roles) {
    const m = mailboxes.find((mb) => (mb.role ?? '').toLowerCase() === role);
    if (m) return m;
  }
  for (const name of names) {
    const m = mailboxes.find((mb) => mb.name.toLowerCase() === name.toLowerCase());
    if (m) return m;
  }
  return undefined;
}

/** Resolve a folder reference (id, role or name) for a search filter; throws when unknown. */
export async function resolveMailboxRef(ctx: AgentToolContext, ref: string): Promise<Mailbox> {
  const mailboxes = await loadMailboxes(ctx);
  const mb = findMailbox(mailboxes, ref);
  if (!mb) throw new ToolError(`Folder not found: "${ref}". Use list_mailboxes to see available folders.`);
  return mb;
}

export function requireSpecialMailbox(mailboxes: Mailbox[], roles: string[], names: string[], what: string): Mailbox {
  const mb = findRoleMailbox(mailboxes, roles, names);
  if (!mb) throw new ToolError(`No ${what} folder is available on this mail server.`);
  return mb;
}

export function mailboxLabel(mb: Mailbox): string {
  return mb.role ? `${mb.name} (${mb.role})` : mb.name;
}

// ---- email summaries ----

export function emailSummary(
  ctx: AgentToolContext,
  email: ClassificationEmail,
  mailboxNames: Map<string, string> | null,
  opts: { snippet?: boolean; snippetChars?: number } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: email.id,
    thread_id: email.threadId ?? null,
    subject: email.subject,
    from: email.from.map((a) => formatAddress(a)),
    to: email.to.map((a) => formatAddress(a)),
    cc: email.cc.map((a) => formatAddress(a)),
    date: email.receivedAt ?? email.sentAt ?? null,
    unread: !email.keywords.includes('$seen'),
    flagged: email.keywords.includes('$flagged'),
    mailbox_ids: email.mailboxIds,
    mailbox_names: mailboxNames ? email.mailboxIds.map((id) => mailboxNames.get(id) ?? id) : undefined,
    keywords: email.keywords,
    labels: labelsFromKeywords(ctx, email.keywords),
    tags: tagsFromKeywords(email.keywords),
  };
  if (opts.snippet) {
    const body = email.textBody || email.preview || '';
    out.snippet = truncateText(sanitizeForFence(body).replace(/\s+/g, ' ').trim(), opts.snippetChars ?? 240);
  }
  return out;
}

export function mailboxNameMap(mailboxes: Mailbox[]): Map<string, string> {
  return new Map(mailboxes.map((m) => [m.id, m.name]));
}

export async function fetchEmailOrThrow(ctx: AgentToolContext, emailId: string): Promise<ClassificationEmail> {
  const res = await ctx.mail.getEmails([emailId]);
  const email = res.emails.find((e) => e.id === emailId) ?? res.emails[0];
  if (!email) throw new ToolError(`Email not found: ${emailId}`);
  return email;
}

export async function fetchEmailsByIds(ctx: AgentToolContext, ids: string[]): Promise<ClassificationEmail[]> {
  if (ids.length === 0) return [];
  const res = await ctx.mail.getEmails(ids);
  const byId = new Map(res.emails.map((e) => [e.id, e]));
  const out: ClassificationEmail[] = [];
  for (const id of ids) {
    const e = byId.get(id);
    if (e) out.push(e);
  }
  return out;
}

export async function fetchMetaOrThrow(ctx: AgentToolContext, emailId: string): Promise<EmailMeta> {
  const meta = (await ctx.mail.getEmailMeta([emailId])).get(emailId);
  if (!meta) throw new ToolError(`Email not found: ${emailId}`);
  return meta;
}

// ---- search ----

function parseIsoArg(args: Record<string, unknown>, key: string): string | undefined {
  const raw = optionalString(args, key, { max: 64 });
  if (raw === undefined) return undefined;
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) throw new ToolError(`${key} must be an ISO 8601 date or timestamp`);
  return new Date(ts).toISOString();
}

export interface ResolvedSearch {
  filter: AgentEmailFilter;
  /** Human-readable description of the filters (never includes email content). */
  description: string;
}

/** Turn search_emails-style arguments (shared with bulk_apply.search) into an AgentEmailFilter. */
export async function resolveSearchArgs(ctx: AgentToolContext, args: Record<string, unknown>): Promise<ResolvedSearch> {
  const filter: AgentEmailFilter = {};
  const parts: string[] = [];
  const text = optionalString(args, 'text', { max: 500 });
  if (text !== undefined) {
    filter.text = text;
    parts.push(`text "${text}"`);
  }
  const from = optionalString(args, 'from', { max: 320 });
  if (from !== undefined) {
    filter.from = from;
    parts.push(`from "${from}"`);
  }
  const to = optionalString(args, 'to', { max: 320 });
  if (to !== undefined) {
    filter.to = to;
    parts.push(`to "${to}"`);
  }
  const subject = optionalString(args, 'subject', { max: 320 });
  if (subject !== undefined) {
    filter.subject = subject;
    parts.push(`subject "${subject}"`);
  }
  const after = parseIsoArg(args, 'after');
  if (after !== undefined) {
    filter.after = after;
    parts.push(`after ${after}`);
  }
  const before = parseIsoArg(args, 'before');
  if (before !== undefined) {
    filter.before = before;
    parts.push(`before ${before}`);
  }
  const folderRef = optionalString(args, 'folder', { max: 320 }) ?? optionalString(args, 'mailbox', { max: 320 });
  if (folderRef !== undefined) {
    const mb = await resolveMailboxRef(ctx, folderRef);
    filter.inMailbox = mb.id;
    parts.push(`in folder "${mb.name}"`);
  }
  const keywordsAll: string[] = [];
  const label = optionalString(args, 'label', { max: 200 });
  if (label !== undefined) {
    const { id, keyword } = resolveLabelKeyword(ctx, label);
    keywordsAll.push(keyword);
    parts.push(`label "${id}"`);
  }
  const tag = optionalString(args, 'tag', { max: 200 });
  if (tag !== undefined) {
    const { id, keyword } = tagFromInput(tag);
    keywordsAll.push(keyword);
    parts.push(`tag "${id}"`);
  }
  const unread = optionalBoolean(args, 'unread');
  if (unread === true) {
    filter.notKeyword = '$seen';
    parts.push('unread only');
  } else if (unread === false) {
    keywordsAll.push('$seen');
    parts.push('read only');
  }
  if (keywordsAll.length > 0) {
    filter.hasKeyword = keywordsAll[0];
    if (keywordsAll.length > 1) filter.hasKeywordsAll = keywordsAll;
  }
  if (parts.length === 0) parts.push('(no filters: all mail)');
  return { filter, description: parts.join(', ') };
}

/** Search ids with the given filter, newest first, capped. */
export async function searchEmailIds(ctx: AgentToolContext, filter: AgentEmailFilter, limit: number): Promise<{ ids: string[]; total?: number }> {
  const res = await ctx.mail.searchEmails({ ...filter, limit });
  const ids = Array.isArray(res.ids) ? res.ids.slice(0, limit) : [];
  return { ids, total: typeof res.total === 'number' ? res.total : undefined };
}

// ---- state snapshots, transitions, audit ----

export interface EmailState {
  keywords: string[];
  mailboxIds: string[];
}

export function stateFromMeta(meta: EmailMeta): EmailState {
  return { keywords: [...meta.keywords].sort(), mailboxIds: [...meta.mailboxIds].sort() };
}

export interface StateTransition {
  keywords?: { add?: string[]; remove?: string[] };
  mailboxes?: { add?: string[]; remove?: string[] };
}

export interface ApplyResult {
  changed: boolean;
  before: EmailState;
  after: EmailState;
}

/** Apply only the keyword/mailbox deltas that are not already in effect. Adds happen before removes. */
export async function applyStateTransition(ctx: AgentToolContext, emailId: string, before: EmailState, t: StateTransition): Promise<ApplyResult> {
  const kwAdd = unique((t.keywords?.add ?? []).filter((k) => !before.keywords.includes(k)));
  const kwRemove = unique((t.keywords?.remove ?? []).filter((k) => before.keywords.includes(k)));
  const mbAdd = unique((t.mailboxes?.add ?? []).filter((id) => !before.mailboxIds.includes(id)));
  const mbRemove = unique((t.mailboxes?.remove ?? []).filter((id) => before.mailboxIds.includes(id)));
  if (kwAdd.length > 0 || kwRemove.length > 0) {
    await ctx.mail.setKeywords(emailId, {
      ...(kwAdd.length > 0 ? { add: kwAdd } : {}),
      ...(kwRemove.length > 0 ? { remove: kwRemove } : {}),
    });
  }
  if (mbAdd.length > 0) await ctx.mail.addToMailboxes(emailId, mbAdd);
  if (mbRemove.length > 0) await ctx.mail.removeFromMailboxes(emailId, mbRemove);
  const after = stateFromMeta(await fetchMetaOrThrow(ctx, emailId));
  const changed = kwAdd.length + kwRemove.length + mbAdd.length + mbRemove.length > 0;
  return { changed, before, after };
}

function unique(list: string[]): string[] {
  const out: string[] = [];
  for (const s of list) if (!out.includes(s)) out.push(s);
  return out;
}

/** Transition helper: mutate one email, then record the before/after audit entry. */
/**
 * Put any "$label:<id>" tags among `keywords` into the Bulwark tag list, when that is
 * configured. Returns what happened, for the tool result, or undefined when it is off or
 * there were no tags. Never throws.
 */
export async function syncBulwarkTags(ctx: AgentToolContext, keywords: string[] | undefined): Promise<unknown> {
  if (!ctx.bulwark || !keywords) return undefined;
  const ids = keywords.filter((k) => k.startsWith(TAG_KEYWORD_PREFIX)).map((k) => k.slice(TAG_KEYWORD_PREFIX.length));
  if (ids.length === 0) return undefined;
  return ctx.bulwark.ensureTags(ids);
}

export async function mutateEmail(
  ctx: AgentToolContext,
  opts: {
    toolName: string;
    emailId: string;
    keywords?: { add?: string[]; remove?: string[] };
    mailboxes?: { add?: string[]; remove?: string[] };
    extra?: Record<string, unknown>;
  },
): Promise<AgentToolOutcome> {
  const beforeMeta = await fetchMetaOrThrow(ctx, opts.emailId);
  const before = stateFromMeta(beforeMeta);
  const res = await applyStateTransition(ctx, opts.emailId, before, { keywords: opts.keywords, mailboxes: opts.mailboxes });
  const auditId = ctx.store.insertAudit({
    actionId: ctx.actionId,
    toolName: opts.toolName,
    emailId: opts.emailId,
    previousState: res.before,
    newState: res.after,
    undoable: true,
    createdAt: ctx.now(),
  });
  const bulwark = await syncBulwarkTags(ctx, opts.keywords?.add);
  return {
    data: {
      status: res.changed ? 'done' : 'unchanged',
      changed: res.changed,
      email_id: opts.emailId,
      keywords: res.after.keywords,
      mailbox_ids: res.after.mailboxIds,
      audit_id: auditId,
      ...(opts.extra ?? {}),
      ...(bulwark !== undefined ? { bulwark } : {}),
    },
    emailIds: [opts.emailId],
    auditId,
  };
}

/** Record an audit entry for a non-email-state action (draft, send, folder, tag registry, ...). */
export function auditNonEmail(
  ctx: AgentToolContext,
  input: { toolName: string; emailId?: string | null; previousState?: Record<string, unknown> | null; newState: Record<string, unknown> | null; undoable: boolean },
): number {
  return ctx.store.insertAudit({
    actionId: ctx.actionId,
    toolName: input.toolName,
    emailId: input.emailId ?? null,
    previousState: input.previousState ?? null,
    newState: input.newState,
    undoable: input.undoable,
    createdAt: ctx.now(),
  });
}

/** Move an email into exactly `target` (add target first, then remove the rest). */
export function moveTransition(before: EmailState, targetId: string): StateTransition {
  return {
    mailboxes: {
      add: [targetId],
      remove: before.mailboxIds.filter((id) => id !== targetId),
    },
  };
}
