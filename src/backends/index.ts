// Backend factory. This is the only place outside src/backends/ that knows which concrete
// mail backend exists. JMAP (src/backends/jmap/) is the default; a config with an "imap"
// section selects the IMAP backend (src/backends/imap/).

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readSecret, type AppConfig, type EnvMap, type ImapConfig } from '../config.ts';
import type { MailStore } from './mail-store.ts';
import { createJmapMailStore } from './jmap/store.ts';
import { ImapMailStore } from './imap/store.ts';

export type { MailStore } from './mail-store.ts';
export { createJmapAgentMailStore } from './jmap/agent-ext.ts';
export type { AgentMailStore } from '../agent/mail-access.ts';

export interface CreateMailStoreOptions {
  fetchImpl?: typeof fetch;
  onWarn?: (message: string) => void;
}

export function createMailStore(config: AppConfig, env: EnvMap, opts: CreateMailStoreOptions = {}): MailStore {
  if (config.imap) return createImapMailStore(config, config.imap, env, opts);
  return createJmapMailStore(config, env, opts);
}

/** Release a backend's connections and local files; backends without any have no close(). */
export async function closeMailStore(mail: MailStore): Promise<void> {
  await (mail as MailStore & { close?: () => Promise<void> }).close?.();
}

function createImapMailStore(config: AppConfig, imap: ImapConfig, env: EnvMap, opts: CreateMailStoreOptions): ImapMailStore {
  const secret = (name: string, purpose: string): string => {
    const value = readSecret(env, name);
    if (value === null) throw new Error(`Environment variable ${name} is not set (${purpose})`);
    return value;
  };
  const user = secret(imap.auth.userEnv, 'IMAP username');
  const auth =
    imap.auth.type === 'basic'
      ? { user, pass: secret(imap.auth.passEnv, 'IMAP password') }
      : { user, accessToken: secret(imap.auth.tokenEnv, 'IMAP access token') };
  const labels = [...config.labelIndex.defs.values()];
  mkdirSync(dirname(imap.indexPath), { recursive: true });
  return new ImapMailStore({
    host: imap.host,
    ...(imap.port !== null ? { port: imap.port } : {}),
    security: imap.security,
    auth,
    indexPath: imap.indexPath,
    pollIntervalMs: imap.pollIntervalMs,
    // Label mailboxes only exist when mirroring is on; without it they cannot stand in for keywords.
    ...(config.apply.mirrorMailboxes ? { keywordFolder: (kw: string) => labels.find((d) => d.keyword === kw)?.mailboxPath ?? null } : {}),
    returnableFolders: config.snooze.enabled ? config.snooze.options.map((o) => [config.snooze.parent, o.name]) : [],
    ...(opts.onWarn ? { onWarn: opts.onWarn } : {}),
  });
}
