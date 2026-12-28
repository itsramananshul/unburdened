// Backend factory. This is the only place outside src/backends/ that knows which concrete
// mail backend exists. JMAP is implemented (src/backends/jmap/); an IMAP backend
// (src/backends/imap/) can be added later and selected here without touching the worker.

import type { AppConfig, EnvMap } from '../config.ts';
import type { MailStore } from './mail-store.ts';
import { createJmapMailStore } from './jmap/store.ts';

export type { MailStore } from './mail-store.ts';

export interface CreateMailStoreOptions {
  fetchImpl?: typeof fetch;
}

export function createMailStore(config: AppConfig, env: EnvMap, opts: CreateMailStoreOptions = {}): MailStore {
  return createJmapMailStore(config, env, opts);
}
