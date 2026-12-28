// HTTP API for the Unburdened agent (node:http only, no framework).
//
// - Binds 127.0.0.1 by default (loopback only).
// - Every /v1/* route requires "Authorization: Bearer <token>"; the token comes from the
//   env var named in api.tokenEnv and is compared in constant time.
// - JSON only, request size limit, and errors never leak secrets or stack traces.
//
// Routes:
//   GET  /v1/health
//   POST /v1/ask                      { question, conversation_id? }
//   GET  /v1/conversations/:id
//   GET  /v1/actions/:id
//   POST /v1/actions/:id/approve
//   POST /v1/actions/:id/reject
//   GET  /v1/actions?conversation_id=
//   GET  /v1/audit?limit=&email_id=
//   POST /v1/audit/:id/undo
//   GET  /v1/emails/:id/summary
//   POST /v1/emails/:id/draft-reply   { instructions? }
//   GET  /v1/sends/:id
//   POST /v1/sends/:id/cancel

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentError } from '../agent/errors.ts';
import { sendView, type AgentRuntime } from '../agent/runtime.ts';
import type { AuditRow } from '../agent/store.ts';
import { verifyBearerHeader } from './auth.ts';

export interface ApiServerOptions {
  runtime: AgentRuntime;
  token: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
}

export interface ApiServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;
  code: string;
  headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text, 'utf8')),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  res.writeHead(status, headers);
  res.end(text);
}

function sendError(res: ServerResponse, status: number, code: string, message: string, extraHeaders: Record<string, string> = {}): void {
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

/** Read and parse a JSON object body with a hard size cap. */
async function readJsonObject(req: IncomingMessage, maxBodyBytes: number): Promise<Record<string, unknown>> {
  const contentType = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'].toLowerCase() : '';
  const contentLength = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    req.resume();
    throw new HttpError(413, 'payload_too_large', `Request body exceeds ${maxBodyBytes} bytes`, { Connection: 'close' });
  }
  const isJsonContentType = contentType.split(';')[0].trim() === 'application/json';
  if (contentLength > 0 && !isJsonContentType) {
    req.resume();
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        settled = true;
        req.resume();
        reject(new HttpError(413, 'payload_too_large', `Request body exceeds ${maxBodyBytes} bytes`, { Connection: 'close' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new HttpError(400, 'invalid_request', 'The request body could not be read'));
    });
  });
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) return {};
  if (!isJsonContentType) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_request', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function decodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    throw new HttpError(400, 'invalid_request', 'Malformed URL path');
  }
}

function auditView(row: AuditRow): Record<string, unknown> {
  return {
    id: row.id,
    actionId: row.actionId,
    tool: row.toolName,
    emailId: row.emailId,
    previousState: row.previousState,
    newState: row.newState,
    undoable: row.undoable,
    createdAt: new Date(row.createdAt).toISOString(),
    undoneAt: row.undoneAt === null ? null : new Date(row.undoneAt).toISOString(),
  };
}

export function createApiHandler(runtime: AgentRuntime, opts: { token: string; maxBodyBytes: number }): (req: IncomingMessage, res: ServerResponse) => void {
  const { token, maxBodyBytes } = opts;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let pathname: string;
    let searchParams: URLSearchParams;
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      pathname = url.pathname;
      searchParams = url.searchParams;
    } catch {
      throw new HttpError(400, 'invalid_request', 'Malformed request URL');
    }
    if (!pathname.startsWith('/v1/')) {
      throw new HttpError(404, 'not_found', 'Not found');
    }
    if (!verifyBearerHeader(req.headers.authorization, token)) {
      req.resume();
      throw new HttpError(401, 'unauthorized', 'Missing or invalid bearer token', { 'WWW-Authenticate': 'Bearer realm="unburdened"' });
    }

    const segs = pathname.split('/').filter((s) => s.length > 0); // ['v1', ...]
    const allow = (methods: string[]) => {
      if (!methods.includes(method)) {
        throw new HttpError(405, 'method_not_allowed', `Method ${method} not allowed`, { Allow: methods.join(', ') });
      }
    };

    // GET /v1/health
    if (segs.length === 2 && segs[1] === 'health') {
      allow(['GET']);
      sendJson(res, 200, { status: 'ok', service: 'unburdened-agent', time: new Date(runtime.now()).toISOString() });
      return;
    }

    // POST /v1/ask
    if (segs.length === 2 && segs[1] === 'ask') {
      allow(['POST']);
      const body = await readJsonObject(req, maxBodyBytes);
      const question = body.question;
      if (typeof question !== 'string') throw new HttpError(400, 'invalid_request', 'question must be a non-empty string');
      const conv = body.conversation_id ?? body.conversationId;
      if (conv !== undefined && conv !== null && typeof conv !== 'string') throw new HttpError(400, 'invalid_request', 'conversation_id must be a string');
      const result = await runtime.ask({ question, conversationId: typeof conv === 'string' ? conv : null });
      sendJson(res, 200, result);
      return;
    }

    // /v1/conversations/:id
    if (segs.length === 3 && segs[1] === 'conversations') {
      allow(['GET']);
      sendJson(res, 200, runtime.getConversation(decodeSegment(segs[2])));
      return;
    }

    // /v1/actions and /v1/actions/:id and /v1/actions/:id/approve|reject
    if (segs[1] === 'actions') {
      if (segs.length === 2) {
        allow(['GET']);
        const conv = searchParams.get('conversation_id');
        sendJson(res, 200, { actions: runtime.listActions(conv) });
        return;
      }
      if (segs.length === 3 || segs.length === 4) {
        const id = decodeSegment(segs[2]);
        if (segs.length === 3) {
          allow(['GET']);
          sendJson(res, 200, runtime.getAction(id));
          return;
        }
        const verb = segs[3];
        if (verb === 'approve') {
          allow(['POST']);
          await readJsonObject(req, maxBodyBytes);
          sendJson(res, 200, await runtime.approveAction(id));
          return;
        }
        if (verb === 'reject') {
          allow(['POST']);
          await readJsonObject(req, maxBodyBytes);
          sendJson(res, 200, runtime.rejectAction(id));
          return;
        }
      }
      throw new HttpError(404, 'not_found', 'Not found');
    }

    // /v1/audit and /v1/audit/:id/undo
    if (segs[1] === 'audit') {
      if (segs.length === 2) {
        allow(['GET']);
        const limitRaw = Number(searchParams.get('limit') ?? '50');
        const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(Math.floor(limitRaw), 200) : 50;
        const emailId = searchParams.get('email_id');
        sendJson(res, 200, { audits: runtime.listAudits(limit, emailId).map(auditView) });
        return;
      }
      if (segs.length === 4 && segs[3] === 'undo') {
        allow(['POST']);
        await readJsonObject(req, maxBodyBytes);
        const id = Number(decodeSegment(segs[2]));
        if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'invalid_request', 'audit id must be a positive integer');
        const result = await runtime.undoAudit(id);
        sendJson(res, 200, result);
        return;
      }
      throw new HttpError(404, 'not_found', 'Not found');
    }

    // /v1/emails/:id/summary and /v1/emails/:id/draft-reply
    if (segs[1] === 'emails' && segs.length === 4) {
      const id = decodeSegment(segs[2]);
      if (segs[3] === 'summary') {
        allow(['GET']);
        sendJson(res, 200, await runtime.summarizeEmail(id));
        return;
      }
      if (segs[3] === 'draft-reply') {
        allow(['POST']);
        const body = await readJsonObject(req, maxBodyBytes);
        const instructions = body.instructions;
        if (instructions !== undefined && instructions !== null && typeof instructions !== 'string') {
          throw new HttpError(400, 'invalid_request', 'instructions must be a string');
        }
        const result = await runtime.draftReply(id, typeof instructions === 'string' ? instructions : undefined);
        if (result.pending) {
          sendJson(res, 202, { pending: true, emailId: result.emailId, pendingAction: result.pendingAction });
        } else {
          sendJson(res, 200, { pending: false, emailId: result.emailId, draft: result.draft });
        }
        return;
      }
      throw new HttpError(404, 'not_found', 'Not found');
    }

    // /v1/sends/:id and /v1/sends/:id/cancel
    if (segs[1] === 'sends' && (segs.length === 3 || (segs.length === 4 && segs[3] === 'cancel'))) {
      const id = decodeSegment(segs[2]);
      if (segs.length === 4) {
        allow(['POST']);
        await readJsonObject(req, maxBodyBytes);
        const { send } = await runtime.cancelSend(id);
        sendJson(res, 200, { send: { ...sendView(send), subject: send.payload.subject, to: send.payload.to } });
        return;
      }
      allow(['GET']);
      const row = runtime.getSend(id);
      sendJson(res, 200, { send: { ...sendView(row), subject: row.payload.subject, to: row.payload.to, error: row.error } });
      return;
    }

    throw new HttpError(404, 'not_found', 'Not found');
  };

  return (req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message, err.headers);
        return;
      }
      if (err instanceof AgentError) {
        sendError(res, err.status, err.code, err.message);
        return;
      }
      // Unexpected errors: never send the message or a stack trace (it could carry secrets).
      sendError(res, 500, 'internal_error', 'Internal server error');
    });
  };
}

export async function startApiServer(opts: ApiServerOptions): Promise<ApiServerHandle> {
  if (!opts.token || opts.token.length === 0) throw new Error('An API bearer token is required');
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const maxBodyBytes = opts.maxBodyBytes ?? 65536;
  const handler = createApiHandler(opts.runtime, { token: opts.token, maxBodyBytes });
  const server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const urlHost = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  return {
    server,
    host: addr.address,
    port: addr.port,
    url: `http://${urlHost}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}
