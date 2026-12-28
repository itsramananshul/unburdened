// Connection settings and imapflow client construction.
// imapflow's logger stays off: its traces can contain message data and credentials.

import { ImapFlow } from 'imapflow';

export type ImapAuth = { user: string; pass: string } | { user: string; accessToken: string };

export interface ImapConnectionOptions {
  host: string;
  /** Default 993 for tls, 143 otherwise. */
  port?: number;
  /** 'tls' (default), 'starttls' (required upgrade), or 'none' (loopback hosts only). */
  security?: 'tls' | 'starttls' | 'none';
  auth: ImapAuth;
  timeoutMs?: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function checkConnectionOptions(o: ImapConnectionOptions): void {
  if (o.security === 'none' && !LOOPBACK.has(o.host)) {
    throw new Error('IMAP without TLS is only allowed for a loopback host');
  }
}

export function newClient(o: ImapConnectionOptions, extra: { maxIdleTime?: number; socketTimeout?: number } = {}): ImapFlow {
  const security = o.security ?? 'tls';
  const timeout = o.timeoutMs ?? 20000;
  const client = new ImapFlow({
    host: o.host,
    port: o.port ?? (security === 'tls' ? 993 : 143),
    secure: security === 'tls',
    ...(security === 'starttls' ? { doSTARTTLS: true } : {}),
    ...(security === 'none' ? { doSTARTTLS: false } : {}),
    auth: { ...o.auth },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: extra.socketTimeout ?? Math.max(timeout, 30000),
    ...(extra.maxIdleTime !== undefined ? { maxIdleTime: extra.maxIdleTime } : {}),
  });
  // Failures also reject the pending command; without a listener the event would end the process.
  client.on('error', () => {});
  return client;
}
