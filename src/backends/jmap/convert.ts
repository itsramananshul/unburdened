// Converts JMAP Email/Mailbox objects into the backend-neutral shapes used by the worker.

import { BASE_HEADERS, formatAddress, stripHtml, type ClassificationEmail, type EmailAddress, type EmailAttachment, type EmailMeta } from '../../mail/email.ts';
import type { JmapEmail, JmapMailbox } from './types.ts';
import type { Mailbox } from '../mail-store.ts';

/** Minimal properties for observing an email's state without its content. */
export const EMAIL_META_PROPERTIES = ['id', 'threadId', 'blobId', 'size', 'mailboxIds', 'keywords', 'subject', 'from', 'receivedAt', 'messageId'];

export const BASE_EMAIL_PROPERTIES = [
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'sentAt',
  'messageId',
  'from',
  'to',
  'cc',
  'subject',
  'preview',
  'textBody',
  'bodyValues',
  'attachments',
  'hasAttachment',
];

/**
 * Header fields that RFC 8621 (section 4.1.2) does not allow in the Text form: address, date,
 * message-id and List-* URL fields. Strict servers such as Stalwart reject `:asText` for these
 * with invalidArguments, so they are fetched in the Raw form and unfolded here instead.
 */
const RAW_ONLY_HEADERS = new Set([
  'from', 'sender', 'reply-to', 'to', 'cc', 'bcc',
  'resent-from', 'resent-sender', 'resent-reply-to', 'resent-to', 'resent-cc', 'resent-bcc',
  'date', 'resent-date',
  'message-id', 'in-reply-to', 'references', 'resent-message-id',
  'list-help', 'list-unsubscribe', 'list-subscribe', 'list-post', 'list-owner', 'list-archive',
]);

export function isRawOnlyHeader(headerName: string): boolean {
  return RAW_ONLY_HEADERS.has(headerName.toLowerCase());
}

export function headerPropertyName(headerName: string): string {
  return isRawOnlyHeader(headerName) ? `header:${headerName}:asRaw` : `header:${headerName}:asText`;
}

/** Unfold a raw header value (RFC 5322 folding) and trim the space after the colon. */
function unfoldRaw(value: string): string {
  return value.replace(/\r?\n[ \t]+/g, ' ').trim();
}

/** Full Email/get property list for classification, including rule header fields. */
export function emailFetchProperties(ruleHeaderNames: string[]): string[] {
  const props = [...BASE_EMAIL_PROPERTIES];
  const seen = new Set<string>();
  for (const name of [...BASE_HEADERS, ...ruleHeaderNames]) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    props.push(headerPropertyName(name));
  }
  return props;
}

function normAddresses(list: JmapEmail['from']): EmailAddress[] {
  if (!Array.isArray(list)) return [];
  const out: EmailAddress[] = [];
  for (const a of list) {
    if (!a) continue;
    const email = typeof a.email === 'string' ? a.email : '';
    const name = typeof a.name === 'string' && a.name.length > 0 ? a.name : null;
    if (email || name) out.push({ name, email });
  }
  return out;
}

function collectBodyText(e: JmapEmail): string {
  const parts: string[] = [];
  const values = e.bodyValues ?? {};
  for (const p of e.textBody ?? []) {
    if (p && typeof p.partId === 'string' && values[p.partId]) parts.push(String(values[p.partId].value ?? ''));
  }
  if (parts.length === 0) {
    for (const p of e.htmlBody ?? []) {
      if (p && typeof p.partId === 'string' && values[p.partId]) parts.push(stripHtml(String(values[p.partId].value ?? '')));
    }
  }
  return parts.join('\n').trim();
}

function readHeaderProperty(e: JmapEmail, name: string): string | undefined {
  const tidy = (v: string) => (isRawOnlyHeader(name) ? unfoldRaw(v) : v);
  const exact = e[headerPropertyName(name)];
  if (typeof exact === 'string') return tidy(exact);
  const wanted = headerPropertyName(name).toLowerCase();
  for (const key of Object.keys(e)) {
    if (key.toLowerCase() === wanted && typeof e[key] === 'string') return tidy(e[key] as string);
  }
  return undefined;
}

export function keywordSet(e: Pick<JmapEmail, 'keywords'>): string[] {
  return Object.keys(e.keywords ?? {})
    .filter((k) => e.keywords![k])
    .sort();
}

export function mailboxIdSet(e: Pick<JmapEmail, 'mailboxIds'>): string[] {
  return Object.keys(e.mailboxIds ?? {})
    .filter((k) => e.mailboxIds![k])
    .sort();
}

export function fromJmapEmail(e: JmapEmail, headerNames: string[] = []): ClassificationEmail {
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (const name of [...BASE_HEADERS, ...headerNames]) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const value = readHeaderProperty(e, name);
    if (value !== undefined) headers[key] = value;
  }
  const attachments: EmailAttachment[] = (e.attachments ?? [])
    .filter((a) => a && typeof a === 'object')
    .map((a) => ({
      name: typeof a.name === 'string' && a.name.length > 0 ? a.name : 'unnamed',
      type: typeof a.type === 'string' ? a.type : 'application/octet-stream',
      size: typeof a.size === 'number' ? a.size : 0,
    }));
  return {
    id: e.id,
    threadId: typeof e.threadId === 'string' ? e.threadId : null,
    blobId: typeof e.blobId === 'string' ? e.blobId : null,
    size: typeof e.size === 'number' ? e.size : null,
    messageId: Array.isArray(e.messageId) ? e.messageId.filter((x): x is string => typeof x === 'string') : [],
    receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
    sentAt: typeof e.sentAt === 'string' ? e.sentAt : null,
    from: normAddresses(e.from),
    to: normAddresses(e.to),
    cc: normAddresses(e.cc),
    subject: typeof e.subject === 'string' ? e.subject : '',
    preview: typeof e.preview === 'string' ? e.preview : '',
    textBody: collectBodyText(e),
    headers,
    attachments,
    keywords: keywordSet(e),
    mailboxIds: mailboxIdSet(e),
  };
}

export function metaFromJmap(e: JmapEmail): EmailMeta {
  let fromText: string | null = null;
  if (Array.isArray(e.from)) {
    const text = e.from
      .map((a) => formatAddress(a ?? {}))
      .filter((s) => s.length > 0)
      .join(', ');
    if (text.length > 0) fromText = text;
  }
  return {
    emailId: e.id,
    threadId: typeof e.threadId === 'string' ? e.threadId : null,
    blobId: typeof e.blobId === 'string' ? e.blobId : null,
    size: typeof e.size === 'number' ? e.size : null,
    subject: typeof e.subject === 'string' ? e.subject : null,
    fromText,
    receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
    keywords: keywordSet(e),
    mailboxIds: mailboxIdSet(e),
  };
}

export function toMailbox(m: JmapMailbox): Mailbox {
  return {
    id: m.id,
    name: String(m.name),
    parentId: (m.parentId ?? null) as string | null,
    role: (m.role ?? null) as string | null,
    sortOrder: typeof m.sortOrder === 'number' ? m.sortOrder : null,
  };
}
