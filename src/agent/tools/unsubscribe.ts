// unsubscribe: honours the mailing list's List-Unsubscribe header.
// Prefers RFC 8058 one-click POST (List-Unsubscribe-Post: List-Unsubscribe=One-Click) and
// otherwise sends a mailto: unsubscribe request. Refuses to POST anywhere private/loopback.

import { ToolError } from '../errors.ts';
import { auditNonEmail, fetchEmailOrThrow, requireString } from './common.ts';
import type { AgentTool, AgentToolContext } from './types.ts';

function parseAngleUrls(header: string): string[] {
  const out: string[] = [];
  const re = /<([^<>]+)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) !== null) {
    const url = m[1].trim();
    if (url.length > 0 && url.length <= 2048) out.push(url);
  }
  return out;
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const o = m.slice(1).map((n) => Number(n));
  if (o.some((n) => n > 255)) return true;
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isBlockedUnsubscribeHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.length === 0) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (isPrivateIpv4(h)) return true;
  if (h.includes(':')) {
    if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:1') return true;
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/.test(h)) return true;
    const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
    if (mapped && isPrivateIpv4(mapped[1])) return true;
  }
  // Single-label hostnames (no dot) resolve on local networks.
  if (!h.includes('.') && !h.includes(':')) return true;
  return false;
}

interface MailtoParts {
  to: string[];
  subject: string;
  body: string;
}

function parseMailto(url: string): MailtoParts {
  const rest = url.slice('mailto:'.length);
  const qIdx = rest.indexOf('?');
  const addrPart = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const query = qIdx >= 0 ? rest.slice(qIdx + 1) : '';
  const to = addrPart
    .split(',')
    .map((s) => {
      try {
        return decodeURIComponent(s).trim().toLowerCase();
      } catch {
        return s.trim().toLowerCase();
      }
    })
    .filter((s) => s.length > 0);
  let subject = 'unsubscribe';
  let body = 'unsubscribe';
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    const key = (eq >= 0 ? pair.slice(0, eq) : pair).toLowerCase();
    const raw = eq >= 0 ? pair.slice(eq + 1) : '';
    let val: string;
    try {
      val = decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch {
      val = raw;
    }
    if (key === 'subject' && val.trim().length > 0) subject = val.trim().slice(0, 500);
    if (key === 'body' && val.trim().length > 0) body = val.trim().slice(0, 5000);
  }
  return { to, subject, body };
}

async function oneClickPost(ctx: AgentToolContext, url: URL): Promise<{ status: number; statusText: string }> {
  const doFetch = ctx.fetchImpl;
  try {
    const res = await doFetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
    if (typeof res.body?.cancel === 'function') {
      try {
        await res.body.cancel();
      } catch {
        // ignore
      }
    }
    return { status: res.status, statusText: res.statusText || '' };
  } catch (err) {
    const msg = err instanceof Error && err.name === 'TimeoutError' ? 'timed out' : 'failed';
    throw new ToolError(`The one-click unsubscribe request ${msg}.`);
  }
}

export const unsubscribeTool: AgentTool = {
  name: 'unsubscribe',
  description:
    'Unsubscribe from a mailing list using the email\'s List-Unsubscribe header. Uses the RFC 8058 one-click POST when offered, otherwise sends a mailto unsubscribe message (held for the undo window). Never opens a link in a browser.',
  category: 'reversible',
  parameters: {
    type: 'object',
    properties: { email_id: { type: 'string', minLength: 1, maxLength: 256 } },
    required: ['email_id'],
    additionalProperties: false,
  },
  async execute(ctx, args) {
    const emailId = requireString(args, 'email_id', { max: 256 });
    const email = await fetchEmailOrThrow(ctx, emailId);
    const listUnsub = email.headers['list-unsubscribe'] ?? '';
    const listUnsubPost = email.headers['list-unsubscribe-post'] ?? '';
    if (listUnsub.trim().length === 0) {
      throw new ToolError('This email has no List-Unsubscribe header, so there is no unsubscribe option.');
    }
    const urls = parseAngleUrls(listUnsub);
    if (urls.length === 0) throw new ToolError('This email has no usable List-Unsubscribe header.');
    const httpsUrl = urls.find((u) => /^https:\/\//i.test(u));
    const mailtoUrl = urls.find((u) => /^mailto:/i.test(u));
    const oneClick = /list-unsubscribe\s*=\s*one-click/i.test(listUnsubPost);

    if (oneClick && httpsUrl) {
      let url: URL;
      try {
        url = new URL(httpsUrl);
      } catch {
        throw new ToolError('The one-click unsubscribe URL is not valid.');
      }
      if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0) {
        throw new ToolError('The one-click unsubscribe URL is not a plain https link.');
      }
      if (!ctx.allowPrivateUnsubscribeHosts && isBlockedUnsubscribeHost(url.hostname)) {
        throw new ToolError('Refusing to send a one-click unsubscribe request to a private or local host.');
      }
      const res = await oneClickPost(ctx, url);
      if (res.status < 200 || res.status >= 300) {
        throw new ToolError(`The one-click unsubscribe request was rejected (HTTP ${res.status}).`);
      }
      const auditId = auditNonEmail(ctx, {
        toolName: 'unsubscribe',
        emailId,
        previousState: null,
        newState: { method: 'one-click', host: url.hostname, status: res.status },
        undoable: false,
      });
      return {
        data: {
          status: 'unsubscribed',
          method: 'one-click',
          email_id: emailId,
          http_status: res.status,
          host: url.hostname,
          audit_id: auditId,
          note: 'Sent an RFC 8058 one-click unsubscribe request (POST). No email was sent.',
        },
        emailIds: [emailId],
        summary: `one-click unsubscribe via ${url.hostname}`,
        auditId,
      };
    }

    if (mailtoUrl) {
      const parts = parseMailto(mailtoUrl);
      if (parts.to.length === 0) throw new ToolError('The mailto unsubscribe link has no address.');
      const enq = await ctx.sends.enqueue({
        toolName: 'unsubscribe',
        kind: 'unsubscribe',
        conversationId: ctx.conversationId,
        emailId,
        payload: { to: parts.to.slice(0, 5), subject: parts.subject, textBody: parts.body },
        sendAt: null,
      });
      const auditId = auditNonEmail(ctx, {
        toolName: 'unsubscribe',
        emailId,
        previousState: null,
        newState: { method: 'mailto', to: parts.to.slice(0, 5), subject: parts.subject, send_id: enq.send.id },
        undoable: false,
      });
      const releaseIso = new Date(enq.send.releaseAt).toISOString();
      return {
        data: {
          status: enq.send.status === 'sent' ? 'sent' : 'held',
          method: 'mailto',
          email_id: emailId,
          to: parts.to.slice(0, 5),
          subject: parts.subject,
          send_id: enq.send.id,
          release_at: releaseIso,
          audit_id: auditId,
          note:
            enq.send.status === 'sent'
              ? 'Sent the mailto unsubscribe message.'
              : `Unsubscribe message is held until ${releaseIso}; cancel with cancel_send (send_id) or POST /v1/sends/${enq.send.id}/cancel.`,
        },
        emailIds: [emailId],
        summary: `unsubscribe email to ${parts.to[0]}`,
        auditId,
      };
    }

    if (httpsUrl) {
      throw new ToolError(
        'This email only offers an https unsubscribe link without RFC 8058 one-click support; the agent does not open web pages. Open the link manually.',
      );
    }
    throw new ToolError('This email has no supported unsubscribe option (no https one-click URL or mailto link).');
  },
};
