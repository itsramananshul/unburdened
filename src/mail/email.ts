// Backend-neutral email model shared by every mail backend and by the classifier/worker.
// Nothing in here knows about JMAP or IMAP.

import { createHash } from 'node:crypto';

export interface EmailAddress {
  name: string | null;
  email: string;
}

export interface EmailAttachment {
  name: string;
  type: string;
  size: number;
}

/** Normalized email as the classifier sees it. */
export interface ClassificationEmail {
  id: string;
  /** Backend thread identifier, when the backend has one. */
  threadId: string | null;
  /** Opaque backend content version; changes whenever the message content changes. */
  blobId: string | null;
  size: number | null;
  messageId: string[];
  receivedAt: string | null;
  sentAt: string | null;
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  preview: string;
  textBody: string;
  /** Lowercased header name -> text (only the base headers plus the ones the worker asked for). */
  headers: Record<string, string>;
  attachments: EmailAttachment[];
  keywords: string[];
  mailboxIds: string[];
}

/** Lightweight view of an email's state (no body), used for change detection and audit. */
export interface EmailMeta {
  emailId: string;
  threadId: string | null;
  blobId: string | null;
  size: number | null;
  subject: string | null;
  fromText: string | null;
  receivedAt: string | null;
  keywords: string[];
  mailboxIds: string[];
}

/** Headers fetched for every email (in addition to rule-specific ones). */
export const BASE_HEADERS = ['List-Id', 'List-Unsubscribe', 'Auto-Submitted'];

export function formatAddress(a: { name?: string | null; email?: string | null }): string {
  const email = a.email ?? '';
  const name = a.name ?? '';
  return name ? `${name} <${email}>` : email;
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Render a from list as one display string for reports/audit, or null when empty. */
export function fromText(from: EmailAddress[]): string | null {
  const text = from
    .map((a) => formatAddress(a))
    .filter((s) => s.length > 0)
    .join(', ');
  return text.length > 0 ? text : null;
}

/** Derive the lightweight metadata view from a full email. */
export function metaFromEmail(email: ClassificationEmail): EmailMeta {
  return {
    emailId: email.id,
    threadId: email.threadId,
    blobId: email.blobId,
    size: email.size,
    subject: email.subject.length > 0 ? email.subject : null,
    fromText: fromText(email.from),
    receivedAt: email.receivedAt,
    keywords: [...email.keywords],
    mailboxIds: [...email.mailboxIds],
  };
}

/**
 * Content hash used for job de-duplication. It covers what the classifier sees and
 * deliberately excludes keywords/mailboxIds, so re-labelling alone never re-runs the model.
 */
export function emailContentHash(email: ClassificationEmail): string {
  const headers: Record<string, string> = {};
  for (const key of Object.keys(email.headers).sort()) headers[key] = email.headers[key];
  const canonical = {
    v: 1,
    messageId: email.messageId,
    from: email.from.map(formatAddress),
    to: email.to.map(formatAddress),
    cc: email.cc.map(formatAddress),
    subject: email.subject,
    receivedAt: email.receivedAt,
    textBody: email.textBody,
    preview: email.textBody ? '' : email.preview,
    headers,
    attachments: email.attachments.map((a) => `${a.name}:${a.type}:${a.size}`),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
