// JMAP implementation of the backend-neutral MailStore interface.
//
// All JMAP-specific details (method names, patch paths, property lists, event source URL
// templates, state tokens, error types) stay inside this folder; the worker only ever sees
// MailStore. Secrets are read here from the env vars named in the config and are never
// included in error messages or logs.

import { readSecret, type AppConfig, type EnvMap } from '../../config.ts';
import {
  CannotCalculateChangesError,
  type EmailQuery,
  type EmailQueryResult,
  type GetEmailsOptions,
  type GetEmailsResult,
  type KeywordChange,
  type Mailbox,
  type MailStore,
  type MailWatchOptions,
  type MailWatcher,
  type StateChanges,
} from '../mail-store.ts';
import type { EmailMeta } from '../../mail/email.ts';
import { JmapClient, JmapMethodError, keywordPatch, mailboxPatch, type JmapAuth, type JmapClientOptions } from './client.ts';
import { EMAIL_META_PROPERTIES, emailFetchProperties, fromJmapEmail, metaFromJmap, toMailbox } from './convert.ts';
import { PushListener } from './push.ts';
import type { JmapPatch } from './types.ts';

export interface JmapMailStoreOptions {
  /** Server base URL, e.g. https://mail.example.com */
  baseUrl: string;
  auth: JmapAuth;
  accountId?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
}

export function buildJmapAuth(config: AppConfig, env: EnvMap): JmapAuth {
  const auth = config.jmap.auth;
  if (auth.type === 'basic') {
    const username = readSecret(env, auth.userEnv);
    if (username === null) throw new Error(`Environment variable ${auth.userEnv} is not set (JMAP username)`);
    const password = readSecret(env, auth.passEnv);
    if (password === null) throw new Error(`Environment variable ${auth.passEnv} is not set (JMAP password)`);
    return { type: 'basic', username, password };
  }
  const token = readSecret(env, auth.tokenEnv);
  if (token === null) throw new Error(`Environment variable ${auth.tokenEnv} is not set (JMAP bearer token)`);
  return { type: 'bearer', token };
}

export class JmapMailStore implements MailStore {
  private readonly client: JmapClient;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;

  constructor(opts: JmapMailStoreOptions) {
    const clientOpts: JmapClientOptions = {
      baseUrl: opts.baseUrl,
      auth: opts.auth,
      ...(opts.accountId !== undefined ? { accountId: opts.accountId } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    };
    this.client = new JmapClient(clientOpts);
    this.reconnectMinMs = opts.reconnectMinMs ?? 1000;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 30000;
  }

  // ---- mailboxes ----

  async listMailboxes(): Promise<{ state: string; mailboxes: Mailbox[] }> {
    const { state, mailboxes } = await this.client.getMailboxes();
    return { state, mailboxes: mailboxes.map(toMailbox) };
  }

  async createMailbox(input: { name: string; parentId?: string | null }): Promise<Mailbox> {
    const created = await this.client.createMailbox({ name: input.name, parentId: input.parentId ?? null });
    return toMailbox(created);
  }

  async getMailboxChanges(sinceState: string): Promise<StateChanges> {
    return this.mapChanges(() => this.client.getMailboxChanges(sinceState));
  }

  // ---- emails (read) ----

  async queryEmails(query: EmailQuery = {}): Promise<EmailQueryResult> {
    const since = query.since ?? null;
    const res = await this.client.queryEmails({
      ...(since !== null ? { filter: { after: since } } : {}),
      sort: [{ property: 'receivedAt', isAscending: false }],
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.position !== undefined ? { position: query.position } : {}),
    });
    return {
      ids: res.ids,
      ...(typeof res.total === 'number' ? { total: res.total } : {}),
      ...(typeof res.limit === 'number' ? { limit: res.limit } : {}),
    };
  }

  async getEmailState(): Promise<string> {
    return this.client.getEmailState();
  }

  async getEmailChanges(sinceState: string): Promise<StateChanges> {
    return this.mapChanges(() => this.client.getEmailChanges(sinceState));
  }

  async getEmails(ids: string[], options: GetEmailsOptions = {}): Promise<GetEmailsResult> {
    const headers = options.headers ?? [];
    const res = await this.client.getEmails(ids, emailFetchProperties(headers));
    return {
      emails: res.list.map((e) => fromJmapEmail(e, headers)),
      notFound: res.notFound,
    };
  }

  async getEmailMeta(ids: string[]): Promise<Map<string, EmailMeta>> {
    const out = new Map<string, EmailMeta>();
    for (let i = 0; i < ids.length; i += 50) {
      const res = await this.client.getEmails(ids.slice(i, i + 50), EMAIL_META_PROPERTIES);
      for (const e of res.list) out.set(e.id, metaFromJmap(e));
    }
    return out;
  }

  // ---- emails (write) ----

  async setKeywords(emailId: string, change: KeywordChange): Promise<void> {
    const patch: JmapPatch = {};
    for (const kw of change.add ?? []) {
      const [path, value] = keywordPatch(kw, true);
      patch[path] = value;
    }
    for (const kw of change.remove ?? []) {
      const [path, value] = keywordPatch(kw, false);
      patch[path] = value;
    }
    await this.patch(emailId, patch);
  }

  async addToMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    const patch: JmapPatch = {};
    for (const id of mailboxIds) {
      const [path, value] = mailboxPatch(id, true);
      patch[path] = value;
    }
    await this.patch(emailId, patch);
  }

  async removeFromMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    const patch: JmapPatch = {};
    for (const id of mailboxIds) {
      const [path, value] = mailboxPatch(id, false);
      patch[path] = value;
    }
    await this.patch(emailId, patch);
  }

  // ---- change notifications ----

  watchChanges(options: MailWatchOptions): MailWatcher {
    const listener = new PushListener(this.client, {
      onStateChange: () => options.onChange(),
      onStatus: (s) => options.onStatus?.(s.connected ? { connected: true } : { connected: false, ...(s.error ? { error: s.error } : {}) }),
      minDelayMs: this.reconnectMinMs,
      maxDelayMs: this.reconnectMaxMs,
    });
    return {
      start: () => listener.start(),
      stop: () => listener.stop(),
      waitUntilConnected: (timeoutMs) => listener.waitUntilConnected(timeoutMs),
    };
  }

  // ---- helpers ----

  private async patch(emailId: string, patch: JmapPatch): Promise<void> {
    if (Object.keys(patch).length === 0) return;
    await this.client.patchEmail(emailId, patch);
  }

  private async mapChanges(fn: () => Promise<StateChanges>): Promise<StateChanges> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof JmapMethodError && err.type === 'cannotCalculateChanges') {
        throw new CannotCalculateChangesError(err.message);
      }
      throw err;
    }
  }
}

/** Build a JMAP MailStore from the config's jmap section and the named env vars. */
export function createJmapMailStore(config: AppConfig, env: EnvMap, opts: { fetchImpl?: typeof fetch } = {}): JmapMailStore {
  const auth = buildJmapAuth(config, env);
  return new JmapMailStore({
    baseUrl: config.jmap.baseUrl,
    auth,
    accountId: config.jmap.accountId,
    timeoutMs: config.jmap.requestTimeoutMs,
    reconnectMinMs: config.jmap.reconnectMinMs,
    reconnectMaxMs: config.jmap.reconnectMaxMs,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
