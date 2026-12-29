// The web dashboard's HTTP server (node:http only). Serves the static UI from
// src/dashboard/static and the JSON API under /api. Everything except /healthz, the sign-in
// page, its assets and POST /api/login needs a signed-in session.
//
// Security: strict CSP without inline script or style, X-Frame-Options DENY, no referrer,
// nosniff; JSON responses are never cached; every state-changing request needs a same-origin
// Origin/Referer and a JSON body; failed sign-ins are rate-limited per client address.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, DashboardApi } from './api.ts';
import {
  LoginLimiter,
  SESSION_COOKIE,
  SessionStore,
  clearedSessionCookie,
  clientAddress,
  parseCookies,
  passwordMatches,
  requestIsHttps,
  sameOrigin,
  sessionCookie,
} from './auth.ts';
import type { Supervisor } from './supervisor.ts';
import { handleMailRoute, handlePixel, type MailRouteDeps } from '../inbox/routes.ts';
import { handleCalendarRoute } from '../calendar/routes.ts';

export const STATIC_DIR = fileURLToPath(new URL('./static/', import.meta.url));
const MAX_BODY_BYTES = 512 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-src 'self'; worker-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=(), payment=()',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

export interface DashboardOptions {
  supervisor: Supervisor;
  adminPassword: string;
  host: string;
  port: number;
  secureCookies?: boolean;
  trustProxy?: boolean;
  log?: (line: string) => void;
  now?: () => number;
}

export interface DashboardHandle {
  server: Server;
  url: string;
  port: number;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;
  headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function loadStatic(dir: string): Map<string, { body: Buffer; type: string }> {
  const files = new Map<string, { body: Buffer; type: string }>();
  for (const name of [...readdirSync(dir), ...readdirSync(join(dir, 'fonts')).map((f) => `fonts/${f}`)]) {
    const type = TYPES[extname(name)];
    if (!type) continue;
    files.set(name, { body: readFileSync(join(dir, name)), type });
  }
  return files;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': String(buf.length), ...extra });
  res.end(buf);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store', ...extra });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    req.resume();
    throw new HttpError(415, 'Send the request as application/json.');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'The request is too large.', { Connection: 'close' });
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new HttpError(400, 'The request body must be a JSON object.');
  return parsed as Record<string, unknown>;
}

export async function startDashboard(opts: DashboardOptions): Promise<DashboardHandle> {
  if (!opts.adminPassword) throw new Error('UNBURDENED_ADMIN_PASSWORD is not set');
  const sup = opts.supervisor;
  const api = new DashboardApi(sup);
  const files = loadStatic(STATIC_DIR);
  const now = opts.now ?? Date.now;
  const sessions = new SessionStore(now);
  const limiter = new LoginLimiter(now);
  const trustProxy = opts.trustProxy === true;
  const secureCookies = opts.secureCookies === true;
  const log = opts.log ?? (() => undefined);

  const mailDeps = (): MailRouteDeps => ({
    inbox: sup.inbox,
    reason: sup.inboxReason,
    sendJson,
    send,
    readJson,
    securityHeaders: SECURITY_HEADERS,
    redact: (t) => sup.redact(t),
    log,
    isHttpError: (err) => err instanceof HttpError,
  });

  const serveFile = (res: ServerResponse, name: string, extra: Record<string, string> = {}): void => {
    const f = files.get(name);
    if (!f) return sendJson(res, 404, { error: 'Not found.' });
    send(res, 200, f.body, f.type, { 'Cache-Control': 'no-cache', ...extra });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let path: string;
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://dashboard.invalid');
      path = url.pathname;
    } catch {
      return sendJson(res, 400, { error: 'Bad request.' });
    }
    const sid = parseCookies(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined).get(SESSION_COOKIE) ?? null;
    const signedIn = sessions.touch(sid);
    const secure = requestIsHttps(req, secureCookies);
    const isRead = method === 'GET' || method === 'HEAD';

    // ---- public ----
    if (path === '/healthz') {
      if (!isRead) return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
      return send(res, 200, 'ok', 'text/plain; charset=utf-8', { 'Cache-Control': 'no-store' });
    }
    if (path.startsWith('/assets/') && isRead) {
      const name = path.slice('/assets/'.length);
      if (!/^(fonts\/)?[a-z0-9-]+\.[a-z0-9]+$/.test(name) || name.endsWith('.html')) return sendJson(res, 404, { error: 'Not found.' });
      // The font is large and does not change with a release, so the browser may keep it.
      return serveFile(res, name, name.endsWith('.woff2') ? { 'Cache-Control': 'public, max-age=2592000' } : {});
    }
    if (path === '/favicon.ico' && isRead) return serveFile(res, 'favicon.svg');
    // The inbox's service worker must be served from the root to control the app page.
    if (path === '/sw.js' && isRead) return serveFile(res, 'sw.js', { 'Service-Worker-Allowed': '/' });
    // Open-tracking pixel: public, 404 unless the owner set up tracking.
    if (path.startsWith('/t/') && handlePixel(req, res, method, path, mailDeps())) return;
    if (path === '/login' && isRead) {
      if (signedIn) return send(res, 303, '', 'text/plain; charset=utf-8', { Location: '/' });
      return serveFile(res, 'login.html', { 'Cache-Control': 'no-store' });
    }

    if (!isRead && !sameOrigin(req, trustProxy)) {
      req.resume();
      return sendJson(res, 403, { error: 'This request did not come from the dashboard page (Origin check failed).' });
    }

    if (path === '/api/login') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      const client = clientAddress(req, trustProxy);
      const wait = limiter.retryAfter(client);
      if (wait > 0) {
        req.resume();
        return sendJson(res, 429, { error: `Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} minute(s).` }, { 'Retry-After': String(wait) });
      }
      const body = await readJson(req);
      if (!passwordMatches(body.password, opts.adminPassword)) {
        limiter.fail(client);
        log(`dashboard: failed sign-in from ${client}\n`);
        return sendJson(res, 401, { error: 'That password is not right.' });
      }
      limiter.succeed(client);
      sessions.destroy(sid);
      const id = sessions.create();
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(id, secure) });
    }
    if (path === '/api/logout') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      req.resume();
      sessions.destroy(sid);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearedSessionCookie(secure) });
    }

    // ---- signed in only ----
    if (!signedIn) {
      req.resume();
      if (path.startsWith('/api/')) return sendJson(res, 401, { error: 'Sign in first.' });
      if (isRead && !path.includes('.')) return send(res, 303, '', 'text/plain; charset=utf-8', { Location: '/login' });
      return sendJson(res, 401, { error: 'Sign in first.' });
    }

    if (isRead && (path === '/' || path === '/index.html')) return serveFile(res, 'app.html', { 'Cache-Control': 'no-store' });
    if (!path.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });

    if (path.startsWith('/api/mail/') && (await handleMailRoute(req, res, method, url, mailDeps()))) return;
    if (path.startsWith('/api/calendar/') && (await handleCalendarRoute(req, res, method, url, mailDeps()))) return;

    const route = `${method} ${path}`;
    const host = typeof req.headers.host === 'string' ? req.headers.host : null;
    switch (route) {
      case 'GET /api/session':
        return sendJson(res, 200, { signedIn: true });
      case 'GET /api/status':
        return sendJson(res, 200, api.status(host));
      case 'GET /api/connections':
        return sendJson(res, 200, api.connections());
      case 'POST /api/connections':
        return sendJson(res, 200, await api.saveConnections(await readJson(req)));
      case 'POST /api/connections/test-mail':
        return sendJson(res, 200, await api.testMail(await readJson(req)));
      case 'POST /api/connections/test-ai':
        return sendJson(res, 200, await api.testAi(await readJson(req)));
      case 'GET /api/settings':
        return sendJson(res, 200, api.settings());
      case 'POST /api/settings':
        return sendJson(res, 200, await api.saveSettings(await readJson(req)));
      case 'POST /api/preview':
        return sendJson(res, 200, await api.preview(await readJson(req)));
      case 'GET /api/activity':
        return sendJson(res, 200, api.activity());
      case 'POST /api/agent-token':
        await readJson(req);
        return sendJson(res, 200, await api.createAgentToken());
      case 'GET /api/workflows':
        return sendJson(res, 200, api.workflows());
      case 'POST /api/workflows':
        return sendJson(res, 200, api.saveWorkflow(null, await readJson(req)));
      case 'POST /api/workflows/dry-run':
        return sendJson(res, 200, await api.dryRunWorkflow(await readJson(req)));
    }
    const wf = /^POST \/api\/workflows\/(\d{1,12})(?:\/(approve|enable|delete))?$/.exec(route);
    if (wf) {
      const body = await readJson(req);
      const id = Number(wf[1]);
      if (wf[2] === 'approve') return sendJson(res, 200, api.setWorkflowFlag(id, 'approved', body));
      if (wf[2] === 'enable') return sendJson(res, 200, api.setWorkflowFlag(id, 'enabled', body));
      if (wf[2] === 'delete') return sendJson(res, 200, api.deleteWorkflow(id));
      return sendJson(res, 200, api.saveWorkflow(id, body));
    }
    const wfUndo = /^POST \/api\/workflows\/runs\/(\d{1,12})\/undo$/.exec(route);
    if (wfUndo) {
      await readJson(req);
      return sendJson(res, 200, await api.undoWorkflowRun(Number(wfUndo[1])));
    }
    const undo = /^POST \/api\/runs\/(\d{1,12})\/undo$/.exec(route);
    if (undo) {
      await readJson(req);
      return sendJson(res, 200, await api.undo(Number(undo[1])));
    }
    req.resume();
    return sendJson(res, 404, { error: 'Not found.' });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message }, err.headers);
      if (err instanceof ApiError) return sendJson(res, err.status, err.body);
      log(`dashboard: request failed: ${sup.redact((err as Error).message)}\n`);
      sendJson(res, 500, { error: 'Something went wrong on the server. The details are in the container log.' });
    });
  });
  server.headersTimeout = 30000;
  server.requestTimeout = 120000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(opts.port, opts.host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const urlHost = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  return {
    server,
    url: `http://${urlHost}:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
