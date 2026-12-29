// HTTP routes for the web inbox, mounted by the dashboard server under /api/mail (signed in
// only; state-changing requests already passed the server's Origin check) plus the public
// tracking-pixel endpoint /t/<token>.gif, which answers 404 unless open tracking is set up.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { InboxError, type InboxService } from './service.ts';
import { InboxAi, MAX_AUDIO_BYTES } from './ai.ts';

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** A 1x1 transparent GIF. */
export const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'text/plain']);

export interface MailRouteDeps {
  inbox: InboxService | null;
  /** Why the inbox is not available (setup mode, IMAP, missing password). */
  reason: string;
  sendJson(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string>): void;
  send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra?: Record<string, string>): void;
  readJson(req: IncomingMessage): Promise<Record<string, unknown>>;
  /** Headers every response carries (CSP, nosniff, ...). */
  securityHeaders: Record<string, string>;
  redact(text: string): string;
  log(line: string): void;
  /** True for the server's own request errors (bad JSON, too large, wrong type). */
  isHttpError(err: unknown): boolean;
}

/** One AI helper per inbox service (a reload makes a new service). */
const aiFor = new WeakMap<InboxService, InboxAi>();
function ai(inbox: InboxService): InboxAi {
  let a = aiFor.get(inbox);
  if (!a) {
    a = new InboxAi(inbox);
    aiFor.set(inbox, a);
  }
  return a;
}

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > max) throw new InboxError(413, `The file is too large (max ${Math.round(max / 1024 / 1024)} MB).`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function contentDisposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Public pixel endpoint. Returns true when it handled the request. */
export function handlePixel(req: IncomingMessage, res: ServerResponse, method: string, path: string, deps: MailRouteDeps): boolean {
  const m = /^\/t\/([^/]{1,100})\.gif$/.exec(path);
  if (!m) return false;
  req.resume();
  const inbox = deps.inbox;
  const t = inbox?.config.inbox.tracking;
  if (!inbox || !t || !t.enabled || !t.publicBaseUrl || (method !== 'GET' && method !== 'HEAD')) {
    deps.sendJson(res, 404, { error: 'Not found.' });
    return true;
  }
  if (method === 'GET') {
    try {
      inbox.recordOpen(m[1]);
    } catch {
      /* the pixel never fails */
    }
  }
  // Same answer for every token: nothing about the message or the mailbox is revealed.
  deps.send(res, 200, PIXEL_GIF, 'image/gif', {
    'Cache-Control': 'no-store, max-age=0',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
  });
  return true;
}

/** Signed-in routes under /api/mail. Returns false when the path is not a mail route. */
export async function handleMailRoute(req: IncomingMessage, res: ServerResponse, method: string, url: URL, deps: MailRouteDeps): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith('/api/mail/')) return false;
  // Reads may not come from another site either (cookies are SameSite=Strict too).
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') {
    req.resume();
    deps.sendJson(res, 403, { error: 'This request did not come from the dashboard page.' });
    return true;
  }
  const inbox = deps.inbox;
  if (!inbox) {
    req.resume();
    deps.sendJson(res, 503, { error: deps.reason || 'The inbox is not available yet.', unavailable: true });
    return true;
  }
  const route = `${method} ${path}`;
  const q = url.searchParams;
  const ok = (body: unknown) => deps.sendJson(res, 200, body);
  try {
    switch (route) {
      case 'GET /api/mail/bootstrap':
        return ok(await inbox.bootstrap()), true;
      case 'GET /api/mail/threads':
        return ok(await inbox.listThreads({ tab: q.get('tab'), mailbox: q.get('mailbox'), q: q.get('q'), position: q.get('position') ?? 0, limit: q.get('limit') ?? 50 })), true;
      case 'POST /api/mail/action':
        return ok(await inbox.act(await deps.readJson(req))), true;
      case 'POST /api/mail/undo':
        return ok(await inbox.undo((await deps.readJson(req)).auditId)), true;
      case 'POST /api/mail/mute':
        return ok(await inbox.mute((await deps.readJson(req)).threadId)), true;
      case 'POST /api/mail/unmute':
        return ok(inbox.unmute((await deps.readJson(req)).threadId)), true;
      case 'GET /api/mail/mutes':
        return ok(inbox.mutes()), true;
      case 'POST /api/mail/unsubscribe':
        return ok(await inbox.unsubscribe((await deps.readJson(req)).emailId)), true;
      case 'POST /api/mail/snooze':
        return ok(await inbox.snooze(await deps.readJson(req))), true;
      case 'POST /api/mail/compose':
        return ok(await inbox.composeDefaults(await deps.readJson(req))), true;
      case 'POST /api/mail/send':
        return ok(await inbox.send(await deps.readJson(req))), true;
      case 'GET /api/mail/scheduled':
        return ok(inbox.scheduled()), true;
      case 'POST /api/mail/draft':
        return ok(await inbox.saveDraft(await deps.readJson(req))), true;
      case 'GET /api/mail/contacts':
        return ok(await inbox.contacts(q.get('q'))), true;
      case 'GET /api/mail/person':
        return ok(await inbox.person(q.get('email'))), true;
      case 'GET /api/mail/read-status':
        return ok(await inbox.readStatus()), true;
      case 'GET /api/mail/opens':
        return ok(inbox.recentOpens()), true;
      case 'GET /api/mail/snippets':
        return ok(inbox.listSnippets()), true;
      case 'POST /api/mail/snippets':
        return ok(inbox.createSnippet(await deps.readJson(req))), true;
      case 'POST /api/mail/label-color':
        return ok(inbox.setLabelColor(await deps.readJson(req))), true;
      case 'POST /api/mail/images':
        return ok(inbox.setImages(await deps.readJson(req))), true;
      // AI helpers: all POST, so the server's Origin check applies to every model call.
      case 'POST /api/mail/ai/write':
        return ok(await ai(inbox).write(await deps.readJson(req))), true;
      case 'POST /api/mail/ai/rewrite':
        return ok(await ai(inbox).rewrite(await deps.readJson(req))), true;
      case 'POST /api/mail/ai/autocomplete':
        return ok(await ai(inbox).autocomplete(await deps.readJson(req))), true;
      case 'POST /api/mail/ai/replies': {
        const body = await deps.readJson(req);
        return ok(await ai(inbox).instantReplies(body.threadId, { refresh: body.refresh === true })), true;
      }
      case 'POST /api/mail/ai/summarize':
        return ok(await ai(inbox).summarize((await deps.readJson(req)).threadId)), true;
      case 'POST /api/mail/ai/style':
        return ok(await ai(inbox).styleGuide({ refresh: (await deps.readJson(req)).refresh === true })), true;
      case 'POST /api/mail/ai/ask':
        return ok(await ai(inbox).ask(await deps.readJson(req))), true;
      case 'POST /api/mail/ai/transcribe': {
        const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (!type.startsWith('audio/')) {
          req.resume();
          throw new InboxError(415, 'Send the recording as audio.');
        }
        const data = await readRaw(req, MAX_AUDIO_BYTES);
        return ok(await ai(inbox).transcribe(new Uint8Array(data), type)), true;
      }
      case 'GET /api/mail/events':
        return serveEvents(req, res, inbox, deps), true;
      case 'POST /api/mail/upload': {
        const type = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim();
        if (type === 'application/x-www-form-urlencoded' || type === 'multipart/form-data' || type === 'text/plain') {
          // Types a plain HTML form can send are refused, as a second guard next to the Origin check.
          req.resume();
          throw new InboxError(415, 'Upload the file as its own type (for example image/png), not as a form.');
        }
        let name = 'attachment';
        try {
          name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'attachment'));
        } catch {
          name = 'attachment';
        }
        const data = await readRaw(req, MAX_UPLOAD_BYTES);
        if (data.length === 0) throw new InboxError(400, 'The file is empty');
        return ok(await inbox.upload(new Uint8Array(data), type, name)), true;
      }
    }
    let m: RegExpExecArray | null;
    if ((m = /^GET \/api\/mail\/thread\/([^/]+)$/.exec(route))) return ok(await inbox.getThread(decodeURIComponent(m[1]))), true;
    if ((m = /^GET \/api\/mail\/body\/([^/]+)$/.exec(route))) {
      const doc = await inbox.renderBody(decodeURIComponent(m[1]), { images: q.get('images') === '1' });
      deps.send(res, 200, doc.html, 'text/html; charset=utf-8', {
        'Content-Security-Policy': doc.csp,
        'X-Frame-Options': 'SAMEORIGIN',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      });
      return true;
    }
    if ((m = /^GET \/api\/mail\/blob\/([^/]+)\/([^/]+)$/.exec(route))) {
      const file = await inbox.blob(decodeURIComponent(m[1]), decodeURIComponent(m[2]));
      const inline = q.get('inline') === '1' && INLINE_TYPES.has(file.type);
      deps.send(res, 200, Buffer.from(file.data), inline ? file.type : file.type.startsWith('text/') || file.type.includes('html') || file.type.includes('svg') ? 'application/octet-stream' : file.type, {
        'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.name),
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
        'X-Frame-Options': 'SAMEORIGIN',
        'Cache-Control': 'private, max-age=300',
      });
      return true;
    }
    if ((m = /^POST \/api\/mail\/sends\/([^/]+)\/cancel$/.exec(route))) {
      await deps.readJson(req);
      return ok(await inbox.cancelSend(decodeURIComponent(m[1]))), true;
    }
    if ((m = /^GET \/api\/mail\/sends\/([^/]+)$/.exec(route))) return ok(inbox.sendStatus(decodeURIComponent(m[1]))), true;
    if ((m = /^GET \/api\/mail\/draft\/([^/]+)$/.exec(route))) return ok(await inbox.openDraft(decodeURIComponent(m[1]))), true;
    if ((m = /^POST \/api\/mail\/draft\/([^/]+)\/discard$/.exec(route))) {
      await deps.readJson(req);
      return ok(await inbox.discardDraft(decodeURIComponent(m[1]))), true;
    }
    if ((m = /^GET \/api\/mail\/ai\/conversation\/([^/]+)$/.exec(route))) return ok(await ai(inbox).conversation(decodeURIComponent(m[1]))), true;
    if ((m = /^POST \/api\/mail\/ai\/actions\/([^/]+)\/(allow|decline)$/.exec(route))) {
      await deps.readJson(req);
      const id = decodeURIComponent(m[1]);
      return ok(m[2] === 'allow' ? await ai(inbox).approve(id) : await ai(inbox).decline(id)), true;
    }
    if ((m = /^POST \/api\/mail\/snippets\/(\d{1,12})$/.exec(route))) return ok(inbox.updateSnippet(m[1], await deps.readJson(req))), true;
    if ((m = /^POST \/api\/mail\/snippets\/(\d{1,12})\/delete$/.exec(route))) {
      await deps.readJson(req);
      return ok(inbox.deleteSnippet(m[1])), true;
    }
    req.resume();
    deps.sendJson(res, 404, { error: 'Not found.' });
    return true;
  } catch (err) {
    if (err instanceof InboxError) {
      deps.sendJson(res, err.status, { error: err.message });
      return true;
    }
    if (err instanceof URIError) {
      deps.sendJson(res, 400, { error: 'Bad request.' });
      return true;
    }
    // Let the server's own handler deal with its HttpError (415/413/400 from readJson).
    if (deps.isHttpError(err)) throw err;
    const message = deps.redact((err as Error).message ?? String(err));
    deps.log(`inbox: ${route} failed: ${message}\n`);
    deps.sendJson(res, 502, { error: `The mail server request failed: ${message.slice(0, 300)}` });
    return true;
  }
}

function serveEvents(req: IncomingMessage, res: ServerResponse, inbox: InboxService, deps: MailRouteDeps): void {
  res.writeHead(200, {
    ...deps.securityHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const remove = inbox.addClient({
    write(event: string, data: unknown) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
  });
  const done = () => remove();
  req.on('close', done);
  res.on('close', done);
}
