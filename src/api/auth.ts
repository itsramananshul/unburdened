// Bearer-token authentication for the HTTP API and the streamable-HTTP MCP endpoint.
// The token is read from the env var named in config (api.tokenEnv) and compared in
// constant time over SHA-256 digests. Token values never appear in errors or logs.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { EnvMap } from '../config.ts';
import { API_MIN_TOKEN_LENGTH } from './config.ts';

/** Constant-time comparison of two strings (compares SHA-256 digests with timingSafeEqual). */
export function constantTimeTokenEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  const equal = timingSafeEqual(ha, hb);
  return equal && a.length === b.length;
}

/** Extract the token from an Authorization header ("Bearer <token>"), or null. */
export function bearerTokenFromHeader(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return m ? m[1] : null;
}

/** True when the Authorization header carries the expected bearer token. */
export function verifyBearerHeader(header: string | string[] | undefined, expected: string): boolean {
  if (expected.length === 0) return false;
  const token = bearerTokenFromHeader(header);
  if (token === null) return false;
  return constantTimeTokenEquals(token, expected);
}

/**
 * Read the API token from the named env var. The error message names the env var only;
 * it never contains or echoes the value.
 */
export function resolveApiToken(tokenEnv: string, env: EnvMap): string {
  const value = env[tokenEnv];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Environment variable ${tokenEnv} is not set (API bearer token)`);
  }
  if (value.length < API_MIN_TOKEN_LENGTH) {
    throw new Error(`Environment variable ${tokenEnv} must hold a token of at least ${API_MIN_TOKEN_LENGTH} characters`);
  }
  if (/\s/.test(value)) {
    throw new Error(`Environment variable ${tokenEnv} must not contain whitespace`);
  }
  return value;
}
