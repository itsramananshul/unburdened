// Starting values for a reply, reply-all, forward or Instant Intro, plus the quoting helpers.
// Pure functions: the service fetches the original email and passes it in. Recipient choice
// reuses the agent's buildReplyTargets, so the inbox and the agent reply to the same people.

import { buildReplyTargets, forwardSubject } from '../agent/tools/send.ts';
import type { AgentIdentity } from '../agent/mail-access.ts';
import type { ClassificationEmail, EmailAddress } from '../mail/email.ts';
import { escapeHtml } from './sanitize.ts';

export type ComposeMode = 'reply' | 'replyAll' | 'forward' | 'intro';

export interface ComposeSource {
  id: string;
  threadId: string | null;
  messageId: string[];
  references: string[];
  from: EmailAddress[];
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  sentAt: string | null;
  receivedAt: string | null;
  text: string;
  attachments: Array<{ blobId: string; name: string; type: string; size: number }>;
}

export interface ComposeDefaults {
  mode: ComposeMode;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  inReplyTo: string[];
  references: string[];
  /** Attachments carried over (forward only). */
  attachments: Array<{ blobId: string; name: string; type: string; size: number }>;
  replyToEmailId: string;
}

export class ComposeError extends Error {}

function fmtAddress(a: EmailAddress): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

/** The first word of a display name, or the local part of the address. */
export function firstName(a: EmailAddress | null | undefined): string {
  if (!a) return '';
  const name = (a.name ?? '').trim().replace(/^["']|["']$/g, '');
  if (name) {
    // "Last, First" -> First
    if (name.includes(',')) {
      const after = name.split(',')[1]?.trim();
      if (after) return after.split(/\s+/)[0];
    }
    return name.split(/\s+/)[0];
  }
  const local = (a.email ?? '').split('@')[0] ?? '';
  const word = local.split(/[._+-]/)[0] ?? '';
  return word ? word[0].toUpperCase() + word.slice(1) : '';
}

/** Prefix every line with "> ". */
export function quoteLines(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  return lines.map((l) => (l.length > 0 ? `> ${l}` : '>')).join('\n');
}

function attribution(src: ComposeSource): string {
  const who = src.from[0] ? fmtAddress(src.from[0]) : 'someone';
  const when = src.sentAt ?? src.receivedAt;
  const date = when ? new Date(when).toUTCString().replace(/ GMT$/, ' UTC') : '';
  return date ? `On ${date}, ${who} wrote:` : `${who} wrote:`;
}

/**
 * The quoted block for a reply. With `selection` (Quick Quote) only that text is quoted;
 * otherwise the whole original body.
 */
export function replyQuote(src: ComposeSource, selection?: string | null): string {
  const chosen = typeof selection === 'string' && selection.trim().length > 0 ? selection.trim() : src.text;
  return `${attribution(src)}\n${quoteLines(chosen)}`;
}

export function withSignature(body: string, signature: string): string {
  const sig = signature.trim();
  if (!sig) return body;
  return `${body}\n\n-- \n${sig}`;
}

function asClassification(src: ComposeSource): ClassificationEmail {
  return {
    id: src.id,
    threadId: src.threadId,
    blobId: null,
    size: null,
    messageId: src.messageId,
    receivedAt: src.receivedAt,
    sentAt: src.sentAt,
    from: src.from,
    to: src.to,
    cc: src.cc,
    subject: src.subject,
    preview: '',
    textBody: src.text,
    headers: src.references.length > 0 ? { references: src.references.join(' ') } : {},
    attachments: [],
    keywords: [],
    mailboxIds: [],
  };
}

export function composeDefaults(
  mode: ComposeMode,
  src: ComposeSource,
  identities: AgentIdentity[],
  opts: { signature?: string; quote?: string | null } = {},
): ComposeDefaults {
  const signature = opts.signature ?? '';
  if (mode === 'forward') {
    const header = [
      '---------- Forwarded message ---------',
      `From: ${src.from.map(fmtAddress).join(', ')}`,
      `Date: ${src.sentAt ?? src.receivedAt ?? ''}`,
      `Subject: ${src.subject}`,
      `To: ${src.to.map(fmtAddress).join(', ')}`,
      ...(src.cc.length > 0 ? [`Cc: ${src.cc.map(fmtAddress).join(', ')}`] : []),
    ].join('\n');
    return {
      mode,
      to: [],
      cc: [],
      bcc: [],
      subject: forwardSubject(src.subject),
      text: withSignature('', signature) + `\n\n${header}\n\n${src.text}`,
      inReplyTo: [],
      references: [],
      attachments: src.attachments,
      replyToEmailId: src.id,
    };
  }
  let targets;
  try {
    targets = buildReplyTargets(asClassification(src), mode === 'reply' ? 'reply' : 'reply_all', identities, [], []);
  } catch (err) {
    throw new ComposeError((err as Error).message);
  }
  const quote = replyQuote(src, opts.quote);
  if (mode === 'intro') {
    // Instant Intro: reply-all, but the person who made the introduction moves to Bcc.
    const own = new Set(identities.map((i) => i.email.toLowerCase()));
    const introducers = src.from.map((a) => a.email.toLowerCase()).filter((e) => e && !own.has(e));
    if (introducers.length === 0) throw new ComposeError('Instant Intro needs an email someone else sent you.');
    const rest = [...targets.to, ...targets.cc].filter((e) => !introducers.includes(e.toLowerCase()) && !own.has(e.toLowerCase()));
    const to = [...new Set(rest)];
    if (to.length === 0) throw new ComposeError('Nobody else is on this email, so there is no one to introduce.');
    const thanks = `Thanks ${firstName(src.from[0]) || 'for the intro'}, moving you to Bcc.`;
    return {
      mode,
      to,
      cc: [],
      bcc: [...new Set(introducers)],
      subject: targets.subject,
      text: `${withSignature(thanks, signature)}\n\n${quote}`,
      inReplyTo: targets.inReplyTo,
      references: targets.references,
      attachments: [],
      replyToEmailId: src.id,
    };
  }
  return {
    mode,
    to: targets.to,
    cc: targets.cc,
    bcc: targets.bcc,
    subject: targets.subject,
    text: `${withSignature('', signature)}\n\n${quote}`,
    inReplyTo: targets.inReplyTo,
    references: targets.references,
    attachments: [],
    replyToEmailId: src.id,
  };
}

/** Plain text to simple HTML (paragraphs, line breaks, quoted blocks, links). */
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let quote: string[] = [];
  const flushQuote = () => {
    if (quote.length === 0) return;
    out.push(`<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${quote.map(linkify).join('<br>')}</blockquote>`);
    quote = [];
  };
  for (const line of lines) {
    if (/^>/.test(line)) {
      quote.push(line.replace(/^> ?/, ''));
      continue;
    }
    flushQuote();
    out.push(linkify(line));
    out.push('<br>');
  }
  flushQuote();
  if (out[out.length - 1] === '<br>') out.pop();
  return `<div>${out.join('')}</div>`;
}

function linkify(line: string): string {
  const parts: string[] = [];
  let last = 0;
  const re = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    parts.push(escapeHtml(line.slice(last, m.index)));
    parts.push(`<a href="${escapeHtml(m[0])}">${escapeHtml(m[0])}</a>`);
    last = m.index + m[0].length;
  }
  parts.push(escapeHtml(line.slice(last)));
  return parts.join('');
}

/** Split a plain-text body into the new part and the quoted history (shown collapsed). */
export function splitQuoted(text: string): { main: string; quoted: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^-{2,}\s*(Original Message|Forwarded message)\s*-{2,}/i.test(l.trim())) {
      start = i;
      break;
    }
    if (/^>/.test(l)) {
      start = i;
      // Include an "On ... wrote:" attribution right above (possibly wrapped over two lines).
      for (let j = i - 1; j >= Math.max(0, i - 3); j--) {
        if (lines[j].trim() === '') continue;
        if (/wrote:\s*$/i.test(lines[j]) || /^On .+/.test(lines[j])) start = j;
        else break;
      }
      break;
    }
  }
  if (start <= 0) return start === 0 ? { main: '', quoted: text } : { main: text, quoted: '' };
  return { main: lines.slice(0, start).join('\n').replace(/\s+$/, ''), quoted: lines.slice(start).join('\n') };
}
