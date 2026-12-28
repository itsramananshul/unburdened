// Turns what imapflow returns for one message into the backend-neutral email model.

import { createHash } from 'node:crypto';
import type { FetchMessageObject, MessageAddressObject, MessageStructureObject } from 'imapflow';
import { stripHtml, type EmailAddress, type EmailAttachment } from '../../mail/email.ts';

export function addresses(list: MessageAddressObject[] | undefined): EmailAddress[] {
  const out: EmailAddress[] = [];
  for (const a of list ?? []) {
    const email = a.address ?? '';
    const name = a.name ? a.name : null;
    if (email || name) out.push({ name, email });
  }
  return out;
}

export function isoDate(value: Date | string | undefined): string | null {
  if (value === undefined) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function messageIds(value: string | undefined): string[] {
  return (value ?? '')
    .split(/\s+/)
    .map((id) => id.replace(/^<|>$/g, ''))
    .filter((id) => id.length > 0);
}

/**
 * Identity of a message's content. COPY and MOVE keep every input (the envelope, the size
 * and INTERNALDATE), so all copies of one message share the key.
 */
export function contentKey(m: FetchMessageObject): string {
  const e = m.envelope ?? {};
  const parts = [e.messageId ?? '', m.size ?? 0, isoDate(m.internalDate), isoDate(e.date), e.subject ?? '', addresses(e.from)];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/** RFC 2047 encoded words in a header value. */
function decodeWords(value: string): string {
  return value.replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset: string, enc: string, text: string) => {
    const bytes =
      enc.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : decodeQuotedPrintable(Buffer.from(text.replaceAll('_', ' '), 'latin1'));
    return decodeCharset(bytes, charset.split('*')[0]!) ?? whole;
  });
}

function decodeCharset(bytes: Buffer, charset: string | undefined): string | null {
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return null;
  }
}

function decodeQuotedPrintable(input: Buffer): Buffer {
  const text = input.toString('latin1').replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return Buffer.from(text, 'latin1');
}

/** Lowercased name -> unfolded, decoded value. Repeated headers: the last one wins, as in JMAP. */
export function parseHeaders(block: Buffer | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!block) return out;
  for (const line of block.toString('utf8').replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    out[line.slice(0, colon).trim().toLowerCase()] = decodeWords(line.slice(colon + 1).trim());
  }
  return out;
}

export interface BodyPlan {
  text: MessageStructureObject[];
  html: MessageStructureObject[];
  attachments: EmailAttachment[];
}

export function planBody(root: MessageStructureObject | undefined): BodyPlan {
  const plan: BodyPlan = { text: [], html: [], attachments: [] };
  const visit = (node: MessageStructureObject): void => {
    const type = node.type.toLowerCase();
    const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
    const attached = node.disposition?.toLowerCase() === 'attachment';
    if (node.childNodes && type !== 'message/rfc822') {
      for (const child of node.childNodes) visit(child);
    } else if (!attached && type === 'text/plain') {
      plan.text.push(node);
    } else if (!attached && type === 'text/html') {
      plan.html.push(node);
    } else {
      plan.attachments.push({ name: filename ? decodeWords(filename) : 'unnamed', type, size: node.size ?? 0 });
    }
  };
  if (root) visit(root);
  return plan;
}

export function decodePart(node: MessageStructureObject, raw: Buffer): string {
  const encoding = node.encoding?.toLowerCase();
  const bytes =
    encoding === 'base64' ? Buffer.from(raw.toString('latin1'), 'base64') : encoding === 'quoted-printable' ? decodeQuotedPrintable(raw) : raw;
  const text = decodeCharset(bytes, node.parameters?.charset) ?? bytes.toString('utf8');
  const normal = text.replace(/\r\n/g, '\n');
  return node.type.toLowerCase() === 'text/html' ? stripHtml(normal) : normal;
}
