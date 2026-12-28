// Test helpers for the IMAP backend: a fake server on 127.0.0.1, a temp directory and
// stores that are closed again afterwards. All accounts and mail are made up.

import type { TestContext } from 'node:test';
import { join } from 'node:path';
import { ImapMailStore, type ImapMailStoreOptions } from '../../src/backends/imap/store.ts';
import { FakeImapServer, type FakeImapFeatures } from './fake-imap-server.ts';
import { cleanupDir, makeTempDir, randomSecret } from './tmp.ts';

export interface ImapEnv {
  dir: string;
  server: FakeImapServer;
  mail: ImapMailStore;
  warnings: string[];
  /** Run before the temp directory is removed (Windows cannot remove open files). */
  defer(fn: () => void): void;
  /** A further store on the same server and index file, like a restarted process. */
  open(extra?: Partial<ImapMailStoreOptions>): ImapMailStore;
}

export async function setupImap(
  t: TestContext,
  features: FakeImapFeatures = {},
  extra: Partial<ImapMailStoreOptions> = {},
): Promise<ImapEnv> {
  const dir = makeTempDir('imap');
  const username = 'worker@example.test';
  const password = randomSecret();
  const server = new FakeImapServer({ username, password, ...features });
  await server.start();
  const stores: ImapMailStore[] = [];
  const warnings: string[] = [];
  const deferred: (() => void)[] = [];
  const open = (more: Partial<ImapMailStoreOptions> = {}): ImapMailStore => {
    const mail = new ImapMailStore({
      host: '127.0.0.1',
      port: server.port,
      security: 'none',
      auth: { user: username, pass: password },
      indexPath: join(dir, 'imap-index.db'),
      timeoutMs: 5000,
      onWarn: (m) => warnings.push(m),
      ...extra,
      ...more,
    });
    stores.push(mail);
    return mail;
  };
  t.after(async () => {
    for (const store of stores) await store.close().catch(() => undefined);
    await server.stop();
    for (const fn of deferred) fn();
    cleanupDir(dir);
  });
  return { dir, server, mail: open(), warnings, open, defer: (fn) => void deferred.push(fn) };
}
