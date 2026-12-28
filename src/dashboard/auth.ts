// Sign-in for the web dashboard: one owner account whose password comes from
// UNBURDENED_ADMIN_PASSWORD, compared in constant time. A session is a random id in an
// HttpOnly, SameSite=Strict cookie; sessions live in memory with an idle and an absolute
// expiry, so a restart signs everyone out. Failed sign-ins are rate-limited per client IP.
// Every state-changing request must carry an Origin (or Referer) that matches the Host.

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { constantTimeTokenEquals } from '../api/auth.ts';

export const SESSION_COOKIE = 'unburdened_session';
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_FAILURES = 5;

export function passwordMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || expected.length === 0) return false;
  return constantTimeTokenEquals(given, expected);
}

interface Session {
  createdAt: number;
  lastSeen: number;
}

export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  create(): string {
    this.prune();
    const id = randomBytes(32).toString('base64url');
    const t = this.now();
    this.sessions.set(id, { createdAt: t, lastSeen: t });
    return id;
  }

  /** True (and the session is refreshed) when the id names a live session. */
  touch(id: string | null): boolean {
    if (!id) return false;
    const s = this.sessions.get(id);
    if (!s) return false;
    const t = this.now();
    if (t - s.lastSeen > SESSION_IDLE_MS || t - s.createdAt > SESSION_MAX_MS) {
      this.sessions.delete(id);
      return false;
    }
    s.lastSeen = t;
    return true;
  }

  destroy(id: string | null): void {
    if (id) this.sessions.delete(id);
  }

  get size(): number {
    return this.sessions.size;
  }

  private prune(): void {
    const t = this.now();
    for (const [id, s] of this.sessions) {
      if (t - s.lastSeen > SESSION_IDLE_MS || t - s.createdAt > SESSION_MAX_MS) this.sessions.delete(id);
    }
  }
}

/** Counts failed sign-ins per client; after LOGIN_MAX_FAILURES in the window the client waits. */
export class LoginLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Seconds the client must wait, or 0 when it may try. */
  retryAfter(client: string): number {
    const list = this.recent(client);
    if (list.length < LOGIN_MAX_FAILURES) return 0;
    const oldest = list[list.length - LOGIN_MAX_FAILURES];
    return Math.max(1, Math.ceil((oldest + LOGIN_WINDOW_MS - this.now()) / 1000));
  }

  fail(client: string): void {
    const list = this.recent(client);
    list.push(this.now());
    this.failures.set(client, list);
    if (this.failures.size > 10000) {
      for (const key of this.failures.keys()) {
        if (this.recent(key).length === 0) this.failures.delete(key);
      }
    }
  }

  succeed(client: string): void {
    this.failures.delete(client);
  }

  private recent(client: string): number[] {
    const t = this.now();
    const list = (this.failures.get(client) ?? []).filter((at) => t - at < LOGIN_WINDOW_MS);
    if (list.length === 0) this.failures.delete(client);
    else this.failures.set(client, list);
    return list;
  }
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

export function sessionCookie(id: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_MAX_MS / 1000)}${secure ? '; Secure' : ''}`;
}

export function clearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

function firstHeader(req: IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  const s = Array.isArray(v) ? v[0] : v;
  if (typeof s !== 'string' || s.trim() === '') return null;
  return s.split(',')[0].trim();
}

/** The client address used for rate limiting (the first X-Forwarded-For hop only behind a trusted proxy). */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = firstHeader(req, 'x-forwarded-for');
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** True when the request reached the proxy over https (or the dashboard is set to always use Secure cookies). */
export function requestIsHttps(req: IncomingMessage, secureCookies: boolean): boolean {
  if (secureCookies) return true;
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  return firstHeader(req, 'x-forwarded-proto')?.toLowerCase() === 'https';
}

/**
 * CSRF check for state-changing requests: the Origin (or, failing that, the Referer) must name
 * the same host the request was sent to.
 */
export function sameOrigin(req: IncomingMessage, trustProxy: boolean): boolean {
  let source = firstHeader(req, 'origin');
  if (source === 'null') return false;
  if (!source) source = firstHeader(req, 'referer');
  if (!source) return false;
  let host: string;
  try {
    host = new URL(source).host.toLowerCase();
  } catch {
    return false;
  }
  const allowed = new Set<string>();
  const h = firstHeader(req, 'host');
  if (h) allowed.add(h.toLowerCase());
  if (trustProxy) {
    const fh = firstHeader(req, 'x-forwarded-host');
    if (fh) allowed.add(fh.toLowerCase());
  }
  return allowed.has(host);
}
