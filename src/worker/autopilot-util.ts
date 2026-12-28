// Small shared helpers for the inbox-autopilot modules: keyword names, plain-text
// sanitising for untrusted subjects/snippets, and audit queries.

import type { AppConfig } from '../config.ts';
import type { ChangeRow, EmailMirrorRow, Store } from '../store/store.ts';

export const SEEN_KEYWORD = '$seen';
export const FLAGGED_KEYWORD = '$flagged';
export const DRAFT_KEYWORD = '$draft';

export function priorityKeyword(config: AppConfig, value: 'important' | 'other'): string {
  return `${config.labels.keywordPrefix}priority/${value}`;
}

export function returnedSnoozeKeyword(config: AppConfig): string {
  return `${config.labels.keywordPrefix}snoozed`;
}

export function followUpKeyword(config: AppConfig): string {
  return `${config.labels.keywordPrefix}follow-up`;
}

export function reminderKeyword(config: AppConfig): string {
  return `${config.labels.keywordPrefix}reminder`;
}

export function labelKeyword(config: AppConfig, labelId: string): string {
  return `${config.labels.keywordPrefix}${labelId}`;
}

/** Collapse any untrusted text to one short plain line (no control characters, no line breaks). */
export function plainLine(text: string | null | undefined, max: number): string {
  const s = String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}

/**
 * Sanitise model-written briefing text before it becomes the body of an ordinary email:
 * no URLs, no HTML, no markdown links, no control characters. Links and directives that
 * appear inside emails must not be carried into the briefing as if they were ours.
 */
export function sanitizeBriefingText(text: string): string {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  // Markdown links: [label](url) -> label (link removed)
  s = s.replace(/\[([^\]]{1,120})\]\(\s*(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)[^)]*\)/gi, '$1 [link removed]');
  // Bare URLs (http, https, ftp, www.) and mailto:
  s = s.replace(/\b(?:https?|ftp):\/\/[^\s<>"'`]+/gi, '[link removed]');
  s = s.replace(/\bwww\.[^\s<>"'`]+/gi, '[link removed]');
  s = s.replace(/\bmailto:[^\s<>"'`]+/gi, '[link removed]');
  // HTML tags
  s = s.replace(/<\/?[a-z][^>]*>/gi, ' ');
  // Markdown emphasis / headings / bullets become plain text
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  // Collapse runs of blank lines
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** Applied auto-archive changes for an email, newest first. */
export function appliedArchiveChanges(store: Store, emailId: string): ChangeRow[] {
  return store
    .listChangesByEmail(emailId)
    .filter((c) => c.op === 'archive' && c.status === 'applied')
    .sort((a, b) => b.id - a.id);
}

/** True when the user moved an email back to Inbox after we auto-archived it. */
export function hasArchiveCorrection(store: Store, emailId: string): boolean {
  return store.listAuditEvents({ emailId, kind: 'archive-correction', limit: 1 }).length > 0;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function mirrorInMailbox(meta: Pick<EmailMirrorRow, 'mailboxIds'>, mailboxId: string): boolean {
  return meta.mailboxIds.includes(mailboxId);
}

/**
 * One plain line from untrusted or model-written text with every link removed: no URLs,
 * mailto:, www. addresses, markdown links, HTML or control characters.
 */
export function plainLineNoLinks(text: string | null | undefined, max: number): string {
  let s = String(text ?? '');
  s = s.replace(/\[([^\]]{1,120})\]\(\s*[^)]*\)/g, '$1');
  s = s.replace(/<\/?[a-z][^>]*>/gi, ' ');
  s = s.replace(/\b(?:https?|ftp):\/\/[^\s<>"'`]+/gi, ' ');
  s = s.replace(/\bwww\.[^\s<>"'`]+/gi, ' ');
  s = s.replace(/\bmailto:[^\s<>"'`]+/gi, ' ');
  s = s.replace(/[\[\]()]\s*[\[\]()]/g, ' ');
  return plainLine(s, max);
}

/** Ids of the daily briefing emails the worker created itself. */
export function briefingEmailIds(store: Store): Set<string> {
  const ids = new Set<string>();
  for (const b of store.listBriefings(1000)) if (b.emailId) ids.add(b.emailId);
  return ids;
}

/**
 * Mail someone else sent to the owner: not a draft, not in Sent or Drafts, and not one of
 * the worker's own briefing emails. Automatic summaries, reminders and drafts only act on it.
 */
export function isIncomingMail(
  store: Store,
  email: { id: string; keywords: string[]; mailboxIds: string[] },
  outgoingMailboxIds: Set<string>,
): boolean {
  if (email.keywords.includes(DRAFT_KEYWORD)) return false;
  if (email.mailboxIds.some((id) => outgoingMailboxIds.has(id))) return false;
  return !briefingEmailIds(store).has(email.id);
}
