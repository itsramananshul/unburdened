// MCP over streamable HTTP (stateless): node:http on 127.0.0.1 with Bearer auth.
//
// - Binds 127.0.0.1 (or another loopback address) only.
// - Every request must carry "Authorization: Bearer <token>"; the token comes from the
//   env var named in mcp.tokenEnv and is compared in constant time.
// - Stateless: each POST gets a fresh server + StreamableHTTPServerTransport with
//   sessionIdGenerator undefined, so no session state is kept between requests.
// - JSON responses (enableJsonResponse), request size cap, generic errors (no secrets,
//   no stack traces).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AgentRuntime } from '../agent/runtime.ts';
import { verifyBearerHeader } from '../api/auth.ts';
import { MCP_DEFAULT_MAX_BODY_BYTES, MCP_DEFAULT_PATH } from './config.ts';
import { createAgentMcpServer } from './server.ts';

export interface McpHttpServerOptions {
  runtime: AgentRuntime;
  token: string;
  host?: string;
  port?: number;
  path?: string;
  maxBodyBytes?: number;
}

export interface McpHttpServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(text, 'utf8')),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, extraHeaders: Record<string, string> = {}): void {
  sendJson(res, status, { jsonrpc: '2.0', id: null, error: { code, message } }, extraHeaders);
}

type ReadResult = { ok: true; raw: string } | { ok: false; status: number; message: string };

async function readBody(req: IncomingMessage, maxBodyBytes: number): Promise<ReadResult> {
  const contentLength = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
    req.resume();
    return { ok: false, status: 413, message: `Request body exceeds ${maxBodyBytes} bytes` };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const outcome = await new Promise<ReadResult>((resolve) => {
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        settled = true;
        req.resume();
        resolve({ ok: false, status: 413, message: `Request body exceeds ${maxBodyBytes} bytes` });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, raw: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, message: 'The request body could not be read' });
    });
  });
  return outcome;
}

export async function startMcpHttpServer(opts: McpHttpServerOptions): Promise<McpHttpServerHandle> {
  if (!opts.token || opts.token.length === 0) throw new Error('An MCP bearer token is required');
  const { runtime, token } = opts;
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 0;
  const path = opts.path ?? MCP_DEFAULT_PATH;
  const maxBodyBytes = opts.maxBodyBytes ?? MCP_DEFAULT_MAX_BODY_BYTES;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      rpcError(res, 400, -32700, 'Bad request');
      return;
    }
    if (pathname !== path) {
      req.resume();
      rpcError(res, 404, -32601, 'Not found');
      return;
    }
    if (!verifyBearerHeader(req.headers.authorization, token)) {
      req.resume();
      rpcError(res, 401, -32001, 'Unauthorized', { 'WWW-Authenticate': 'Bearer realm="unburdened"' });
      return;
    }
    if (method !== 'POST') {
      req.resume();
      rpcError(res, 405, -32600, 'Method not allowed', { Allow: 'POST' });
      return;
    }
    const read = await readBody(req, maxBodyBytes);
    if (!read.ok) {
      rpcError(res, read.status, read.status === 413 ? -32600 : -32700, read.message, read.status === 413 ? { Connection: 'close' } : {});
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.raw);
    } catch {
      rpcError(res, 400, -32700, 'Parse error: Invalid JSON');
      return;
    }
    if (parsed === null || typeof parsed !== 'object') {
      rpcError(res, 400, -32600, 'Invalid Request');
      return;
    }

    const server = createAgentMcpServer(runtime);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      void transport.close().catch(() => {});
      void server.close().catch(() => {});
    };
    res.on('close', cleanup);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } catch {
      cleanup();
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error');
      else if (!res.writableEnded) res.end();
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error');
      else if (!res.writableEnded) res.end();
    });
  });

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
    url: `http://${urlHost}:${addr.port}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      }),
  };
}
