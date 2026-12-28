// JMAP implementation of the backend-neutral MailStore interface.
//
// All JMAP-specific details (method names, patch paths, property lists, event source URL
// templates, state tokens, error types) stay inside this folder; the worker only ever sees
// MailStore. Secrets are read here from the env vars named in the config and are never
// included in error messages or logs.

import { randomUUID } from 'node:crypto';
import { readSecret, type AppConfig, type EnvMap } from '../../config.ts';
import {
  CannotCalculateChangesError,
  type CreateEmailInput,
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
    const filter: Record<string, unknown> = {};
    if (query.since !== undefined && query.since !== null) filter.after = query.since;
    if (query.mailboxId !== undefined && query.mailboxId !== null) filter.inMailbox = query.mailboxId;
    const res = await this.client.queryEmails({
      ...(Object.keys(filter).length > 0 ? { filter } : {}),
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

  async createEmail(input: CreateEmailInput): Promise<{ id: string }> {
    if (input.mailboxIds.length === 0) throw new Error('createEmail needs at least one mailbox');
    const raw = buildRfc5322Message(input);
    const bytes = new TextEncoder().encode(raw);
    const uploaded = await this.client.uploadBlob(bytes, 'message/rfc822');
    const mailboxIds: Record<string, true> = {};
    for (const id of input.mailboxIds) mailboxIds[id] = true;
    const keywords: Record<string, true> = {};
    for (const k of input.keywords ?? []) keywords[k] = true;
    const created = await this.client.importEmail({
      blobId: uploaded.blobId,
      mailboxIds,
      ...(Object.keys(keywords).length > 0 ? { keywords } : {}),
      ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
    });
    return { id: created.id };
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

  async destroyDraft(emailId: string): Promise<void> {
    const accountId = await this.client.accountId();
    const args = await this.client.call('Email/set', { accountId, destroy: [emailId] });
    const notDestroyed = args.notDestroyed as Record<string, { type?: string; description?: string }> | undefined;
    if (notDestroyed && notDestroyed[emailId]) {
      throw new JmapMethodError(String(notDestroyed[emailId].type ?? 'unknown'), 'Email/set', notDestroyed[emailId].description);
    }
    if (!Array.isArray(args.destroyed) || !(args.destroyed as string[]).includes(emailId)) {
      throw new JmapMethodError('notDestroyed', 'Email/set', 'server did not report the draft as destroyed');
    }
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

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

function encodeHeaderWord(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function formatHeaderAddress(value: string): string {
  const clean = sanitizeHeaderValue(value);
  const m = /^(.*?)\s*<([^>]+)>$/.exec(clean);
  if (m) {
    const name = m[1].replace(/^"|"$/g, '').trim();
    const encoded = name.length > 0 ? encodeHeaderWord(name) : '';
    return encoded.length > 0 ? `${encoded} <${m[2].trim()}>` : `<${m[2].trim()}>`;
  }
  return clean;
}

/** Build a plain-text RFC 5322 message for JMAP Email/import. Never sends anything. */
export function buildRfc5322Message(input: CreateEmailInput): string {
  const date = new Date(input.receivedAt ?? Date.now());
  let messageId = input.messageId ? sanitizeHeaderValue(input.messageId) : `<${randomUUID()}@unburdened.invalid>`;
  if (!messageId.startsWith('<')) messageId = `<${messageId}>`;
  const lines: string[] = [
    `From: ${formatHeaderAddress(input.from)}`,
    `To: ${input.to.map(formatHeaderAddress).join(', ')}`,
  ];
  if (input.cc && input.cc.length > 0) lines.push(`Cc: ${input.cc.map(formatHeaderAddress).join(', ')}`);
  lines.push(`Subject: ${encodeHeaderWord(input.subject)}`);
  lines.push(`Date: ${date.toUTCString()}`);
  lines.push(`Message-ID: ${messageId}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 8bit');
  const reserved = new Set(['from', 'to', 'cc', 'subject', 'date', 'message-id', 'mime-version', 'content-type', 'content-transfer-encoding']);
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(name) || reserved.has(name.toLowerCase())) continue;
    if (/[\r\n]/.test(value)) continue;
    lines.push(`${name}: ${value}`);
  }
  const body = input.textBody.replace(/\r\n/g, '\n').split('\n').join('\r\n');
  return lines.join('\r\n') + '\r\n\r\n' + body + (body.endsWith('\r\n') ? '' : '\r\n');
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
