// The web inbox's server side. It reads mail with its own JMAP client (full bodies, threads,
// attachments) and does every write either through the shared AgentRuntime (sends, the
// undo-send window, send later, unsubscribe, tags, undo) or through narrowly scoped JMAP
// updates that are audited in the agent's audit table so the existing undo can reverse them.
//
// Nothing here lets the browser make an arbitrary JMAP call: every method takes plain values,
// checks them and builds the JMAP request itself. Credentials stay on the server.

import { randomBytes, randomUUID } from 'node:crypto';
import type { AppConfig, EnvMap, SnoozeOptionConfig } from '../config.ts';
import { AgentError } from '../agent/errors.ts';
import type { AgentIdentity } from '../agent/mail-access.ts';
import type { AgentRuntime } from '../agent/runtime.ts';
import type { SendPayload, SendRow } from '../agent/store.ts';
import { TAG_KEYWORD_PREFIX } from '../agent/tool-names.ts';
import { isValidEmailAddress, tagFromInput, validateEmailList } from '../agent/tools/common.ts';
import { ToolError } from '../agent/errors.ts';
import { JmapClient } from '../backends/jmap/client.ts';
import { buildJmapAuth } from '../backends/jmap/store.ts';
import type { MailStore, MailWatcher } from '../backends/mail-store.ts';
import type { EmailAddress } from '../mail/email.ts';
import { Store } from '../store/store.ts';
import { MailboxManager } from '../worker/mailboxes.ts';
import { priorityKeyword } from '../worker/autopilot-util.ts';
import { computeSnoozeWakeAt } from '../worker/time.ts';
import { ComposeError, composeDefaults, splitQuoted, textToHtml, type ComposeMode, type ComposeSource } from './compose.ts';
import type { InboxSplitTab } from './config.ts';
import { mailBodyCsp, mailBodyDocument, sanitizeEmailHtml } from './sanitize.ts';
import { isEmptySearch, parseSearch, SearchError, searchToFilter, type SearchResolver } from './search.ts';
import { InboxStore, type SnippetRow } from './store.ts';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const MDN = 'urn:ietf:params:jmap:mdn';

export class InboxError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type InboxAction =
  | 'archive'
  | 'inbox'
  | 'trash'
  | 'move'
  | 'label_add'
  | 'label_remove'
  | 'read'
  | 'unread'
  | 'star'
  | 'unstar'
  | 'spam'
  | 'not_spam';

export const INBOX_ACTIONS: InboxAction[] = ['archive', 'inbox', 'trash', 'move', 'label_add', 'label_remove', 'read', 'unread', 'star', 'unstar', 'spam', 'not_spam'];

export interface InboxMailbox {
  id: string;
  name: string;
  path: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
  total: number;
  unread: number;
  unreadThreads: number;
}

export interface InboxLabel {
  keyword: string;
  id: string;
  name: string;
  color: string | null;
  source: 'label' | 'tag';
}

export interface ThreadSummaryView {
  threadId: string;
  emailId: string;
  subject: string;
  from: EmailAddress | null;
  participants: string[];
  preview: string;
  summary: string | null;
  receivedAt: string | null;
  unread: boolean;
  flagged: boolean;
  count: number;
  hasAttachment: boolean;
  labels: string[];
  mailboxIds: string[];
  draft: boolean;
  muted: boolean;
}

export interface InboxServiceOptions {
  config: AppConfig;
  env: EnvMap;
  runtime: AgentRuntime;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
  /** Start the push watcher and the poll timer (default true; tests turn it off). */
  watch?: boolean;
  /** Whether the background worker runs (snooze wake-ups and follow-ups need it). */
  workerRunning?: () => boolean;
}

type JmapRecord = Record<string, any>;

interface EventClient {
  write(event: string, data: unknown): void;
}

function addr(list: unknown): EmailAddress[] {
  if (!Array.isArray(list)) return [];
  const out: EmailAddress[] = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const email = typeof a.email === 'string' ? a.email : '';
    const name = typeof a.name === 'string' && a.name.length > 0 ? a.name : null;
    if (email || name) out.push({ name, email });
  }
  return out;
}

function keys(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return [];
  return Object.keys(obj as Record<string, unknown>).filter((k) => (obj as Record<string, unknown>)[k] === true).sort();
}

function stripAngle(id: string): string {
  return id.trim().replace(/^<|>$/g, '');
}

function cleanString(value: unknown, field: string, max: number, opts: { allowEmpty?: boolean } = {}): string {
  if (value === undefined || value === null) {
    if (opts.allowEmpty) return '';
    throw new InboxError(400, `${field} is required`);
  }
  if (typeof value !== 'string') throw new InboxError(400, `${field} must be text`);
  if (!opts.allowEmpty && value.trim().length === 0) throw new InboxError(400, `${field} must not be empty`);
  if (value.length > max) throw new InboxError(400, `${field} is too long (max ${max} characters)`);
  return value;
}

const ID_RE = /^[A-Za-z0-9._:@=+-]{1,256}$/;

export function checkId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw new InboxError(400, `${field} is not valid`);
  return value;
}

function idList(value: unknown, field: string, max = 500): string[] {
  if (!Array.isArray(value)) throw new InboxError(400, `${field} must be a list`);
  if (value.length === 0) throw new InboxError(400, `${field} must not be empty`);
  if (value.length > max) throw new InboxError(400, `${field} has too many items (max ${max})`);
  return [...new Set(value.map((v) => checkId(v, field)))];
}

function addressList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new InboxError(400, `${field} must be a list of addresses`);
  if (value.length > 100) throw new InboxError(400, `${field} has too many addresses (max 100)`);
  try {
    return validateEmailList(value as string[], field);
  } catch (err) {
    throw new InboxError(400, (err as Error).message);
  }
}

const COLOR_RE = /^#[0-9a-f]{6}$/i;

export class InboxService {
  readonly config: AppConfig;
  readonly runtime: AgentRuntime;
  readonly store: InboxStore;
  private readonly client: JmapClient;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly workerRunning: () => boolean;
  private workerStore: Store | null = null;
  private mailboxCache: { at: number; list: InboxMailbox[] } | null = null;
  private identityCache: { at: number; list: AgentIdentity[] } | null = null;
  private capsCache: { at: number; value: Record<string, unknown> } | null = null;
  private readonly clients = new Set<EventClient>();
  private watcher: MailWatcher | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEmailState: string | null = null;
  private unsubscribeSend: (() => void) | null = null;
  private contactCache = new Map<string, { at: number; value: unknown }>();
  private closed = false;
  private sweeping: Promise<void> | null = null;

  constructor(opts: InboxServiceOptions) {
    this.config = opts.config;
    this.runtime = opts.runtime;
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.log ?? (() => undefined);
    this.workerRunning = opts.workerRunning ?? (() => false);
    this.client = new JmapClient({
      baseUrl: opts.config.jmap.baseUrl,
      auth: buildJmapAuth(opts.config, opts.env),
      accountId: opts.config.jmap.accountId,
      timeoutMs: opts.config.jmap.requestTimeoutMs,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    this.store = new InboxStore(opts.config.worker.dbPath);
    this.unsubscribeSend = this.runtime.onSendFinished((row) => {
      void this.afterSend(row).catch((err) => this.log(`inbox: after-send step failed: ${(err as Error).message}\n`));
    });
    if (opts.watch !== false) this.startWatching();
  }

  close(): void {
    this.closed = true;
    this.unsubscribeSend?.();
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.changeTimer) clearTimeout(this.changeTimer);
    void this.watcher?.stop().catch(() => undefined);
    this.watcher = null;
    this.clients.clear();
    this.store.close();
    this.workerStore?.close();
    this.workerStore = null;
  }

  private worker(): Store {
    if (!this.workerStore) this.workerStore = new Store(this.config.worker.dbPath);
    return this.workerStore;
  }

  private async accountId(): Promise<string> {
    return this.client.accountId();
  }

  private async call(method: string, args: JmapRecord, using: string[] = [CORE, MAIL]): Promise<JmapRecord> {
    return this.client.call(method, { accountId: await this.accountId(), ...args }, using);
  }

  // ---------- for the calendar (src/calendar/service.ts builds and checks every request) ----------

  /** One JMAP call in the mail account. */
  async jmapCall(method: string, args: JmapRecord, using: string[]): Promise<JmapRecord> {
    return this.call(method, args, using);
  }

  async jmapSession(): Promise<{ capabilities: Record<string, unknown>; accountCapabilities: Record<string, unknown>; accountId: string }> {
    const session = await this.client.getSession();
    const accountId = await this.accountId();
    const account = ((session as unknown as JmapRecord).accounts ?? {})[accountId] as JmapRecord | undefined;
    return {
      capabilities: (session.capabilities ?? {}) as Record<string, unknown>,
      accountCapabilities: (account?.accountCapabilities ?? {}) as Record<string, unknown>,
      accountId,
    };
  }

  /** Download a blob of the account (no attachment check: callers check ownership first). */
  async downloadRaw(blobId: string, opts: { type: string; name: string; maxBytes: number }): Promise<Uint8Array> {
    return (await this.client.downloadBlob(blobId, opts)).data;
  }

  clock(): number {
    return this.now();
  }

  notify(event: string, data: unknown): void {
    this.emit(event, data);
  }

  /** The messages of a thread with their addresses and attachments (for the invite card and Instant Event). */
  async threadMessagesForCalendar(threadIdRaw: unknown): Promise<Array<{ id: string; subject: string; from: EmailAddress[]; to: EmailAddress[]; cc: EmailAddress[]; receivedAt: string | null; text: string; attachments: Array<{ blobId: string; name: string; type: string; size: number }> }>> {
    const threadId = checkId(threadIdRaw, 'thread id');
    const t = await this.call('Thread/get', { ids: [threadId] });
    const entry = ((Array.isArray(t.list) ? t.list : []) as JmapRecord[]).find((x) => x.id === threadId);
    if (!entry) throw new InboxError(404, 'Thread not found');
    const ids: string[] = (Array.isArray(entry.emailIds) ? entry.emailIds.map(String) : []).slice(-30);
    const emails = await this.fullEmails(ids);
    emails.sort((a, b) => (Date.parse(a.receivedAt ?? '') || 0) - (Date.parse(b.receivedAt ?? '') || 0));
    return emails.map((e) => ({
      id: String(e.id),
      subject: typeof e.subject === 'string' ? e.subject : '',
      from: addr(e.from),
      to: addr(e.to),
      cc: addr(e.cc),
      receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
      text: this.bodyText(e),
      attachments: this.attachmentsOf(e).map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size })),
    }));
  }

  /** The attachments of one email, with its sender (for invitations). */
  async emailForCalendar(emailIdRaw: unknown): Promise<{ id: string; threadId: string | null; subject: string; from: EmailAddress[]; to: EmailAddress[]; cc: EmailAddress[]; messageId: string[]; references: string[]; attachments: Array<{ blobId: string; name: string; type: string; size: number }> }> {
    const emailId = checkId(emailIdRaw, 'email id');
    const got = await this.call('Email/get', { ids: [emailId], properties: ['id', 'threadId', 'subject', 'from', 'to', 'cc', 'messageId', 'references', 'attachments'] });
    const e = ((Array.isArray(got.list) ? got.list : []) as JmapRecord[])[0];
    if (!e) throw new InboxError(404, 'Email not found');
    return {
      id: String(e.id),
      threadId: typeof e.threadId === 'string' ? e.threadId : null,
      subject: typeof e.subject === 'string' ? e.subject : '',
      from: addr(e.from),
      to: addr(e.to),
      cc: addr(e.cc),
      messageId: (Array.isArray(e.messageId) ? e.messageId : []).map(String),
      references: (Array.isArray(e.references) ? e.references : []).map(String),
      attachments: this.attachmentsOf(e).map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size })),
    };
  }

  // ---------- live updates ----------

  private startWatching(): void {
    try {
      this.watcher = this.runtime.mail.watchChanges({ onChange: () => this.scheduleChange() });
      this.watcher.start();
    } catch (err) {
      this.log(`inbox: push is not available, polling only: ${(err as Error).message}\n`);
      this.watcher = null;
    }
    const pollMs = Math.max(5, this.config.inbox.pollSeconds) * 1000;
    this.pollTimer = setInterval(() => void this.poll(), pollMs);
    this.pollTimer.unref?.();
    this.heartbeat = setInterval(() => this.emit('ping', { at: this.now() }), 25_000);
    this.heartbeat.unref?.();
  }

  private async poll(): Promise<void> {
    if (this.closed) return;
    try {
      const state = await this.client.getEmailState();
      if (this.lastEmailState !== null && state !== this.lastEmailState) this.scheduleChange();
      this.lastEmailState = state;
    } catch {
      /* the next poll tries again */
    }
  }

  private scheduleChange(): void {
    if (this.closed || this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      void this.onRemoteChange();
    }, 400);
    this.changeTimer.unref?.();
  }

  /** Something changed on the server: archive new mail in muted threads, then tell the browsers. */
  async onRemoteChange(): Promise<void> {
    this.mailboxCache = null;
    try {
      await this.sweepMuted();
    } catch (err) {
      this.log(`inbox: muted-thread sweep failed: ${(err as Error).message}\n`);
    }
    this.emit('changed', { at: this.now() });
  }

  addClient(client: EventClient): () => void {
    this.clients.add(client);
    return () => this.clients.delete(client);
  }

  private emit(event: string, data: unknown): void {
    for (const c of this.clients) {
      try {
        c.write(event, data);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  // ---------- mailboxes, labels, tabs ----------

  async mailboxes(force = false): Promise<InboxMailbox[]> {
    if (!force && this.mailboxCache && this.now() - this.mailboxCache.at < 15_000) return this.mailboxCache.list;
    const res = await this.call('Mailbox/get', {
      ids: null,
      properties: ['id', 'name', 'parentId', 'role', 'sortOrder', 'totalEmails', 'unreadEmails', 'unreadThreads'],
    });
    const raw: JmapRecord[] = Array.isArray(res.list) ? res.list : [];
    const byId = new Map(raw.map((m) => [String(m.id), m]));
    const pathOf = (m: JmapRecord): string => {
      const parts: string[] = [];
      let cur: JmapRecord | undefined = m;
      for (let guard = 0; cur && guard < 20; guard++) {
        parts.unshift(String(cur.name ?? ''));
        cur = cur.parentId ? byId.get(String(cur.parentId)) : undefined;
      }
      return parts.join('/');
    };
    const list: InboxMailbox[] = raw.map((m) => ({
      id: String(m.id),
      name: String(m.name ?? ''),
      path: pathOf(m),
      parentId: m.parentId ? String(m.parentId) : null,
      role: typeof m.role === 'string' ? m.role.toLowerCase() : null,
      sortOrder: typeof m.sortOrder === 'number' ? m.sortOrder : 0,
      total: typeof m.totalEmails === 'number' ? m.totalEmails : 0,
      unread: typeof m.unreadEmails === 'number' ? m.unreadEmails : 0,
      unreadThreads: typeof m.unreadThreads === 'number' ? m.unreadThreads : 0,
    }));
    const roleOrder = ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'];
    list.sort((a, b) => {
      const ra = a.role ? roleOrder.indexOf(a.role) : -1;
      const rb = b.role ? roleOrder.indexOf(b.role) : -1;
      if (ra !== rb) return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
      return a.path.localeCompare(b.path);
    });
    this.mailboxCache = { at: this.now(), list };
    return list;
  }

  private async roleMailbox(role: string, create = false): Promise<InboxMailbox | null> {
    const list = await this.mailboxes();
    const found = list.find((m) => m.role === role) ?? list.find((m) => m.parentId === null && m.name.toLowerCase() === role);
    if (found || !create) return found ?? null;
    const name = role[0].toUpperCase() + role.slice(1);
    await this.runtime.mail.createMailbox({ name });
    const again = (await this.mailboxes(true)).find((m) => m.parentId === null && m.name.toLowerCase() === role);
    return again ?? null;
  }

  private async requireRole(role: string, create = false): Promise<InboxMailbox> {
    const m = await this.roleMailbox(role, create);
    if (!m) throw new InboxError(409, `This account has no ${role} folder`);
    return m;
  }

  labels(): InboxLabel[] {
    const colors = this.store.labelColors();
    const out: InboxLabel[] = [];
    const seen = new Set<string>();
    for (const id of this.config.labelIndex.order) {
      const def = this.config.labelIndex.defs.get(id);
      if (!def || seen.has(def.keyword)) continue;
      seen.add(def.keyword);
      out.push({ keyword: def.keyword, id: def.id, name: def.mailboxPath.slice(1).join('/') || def.name, color: colors[def.keyword] ?? null, source: 'label' });
    }
    for (const t of this.runtime.store.listRegisteredTags()) {
      const keyword = TAG_KEYWORD_PREFIX + t.id;
      if (seen.has(keyword)) continue;
      seen.add(keyword);
      out.push({ keyword, id: t.id, name: t.id, color: colors[keyword] ?? null, source: 'tag' });
    }
    return out;
  }

  private labelKeyword(nameOrId: string): string | null {
    const want = nameOrId.trim().toLowerCase();
    for (const l of this.labels()) {
      if (l.keyword.toLowerCase() === want || l.id.toLowerCase() === want || l.name.toLowerCase() === want) return l.keyword;
    }
    return null;
  }

  /** The split-inbox tabs, with the "auto" set worked out from the config. */
  tabs(): InboxSplitTab[] {
    if (this.config.inbox.splitTabs !== null) return this.config.inbox.splitTabs;
    const tabs: InboxSplitTab[] = [];
    if (this.config.priority.enabled) {
      tabs.push({ id: 'important', name: 'Important', type: 'important' });
      tabs.push({ id: 'other', name: 'Other', type: 'other' });
    } else {
      tabs.push({ id: 'inbox', name: 'Inbox', type: 'other' });
    }
    if (this.config.filing.enabled) {
      const seen = new Set<string>();
      for (const r of this.config.filing.rules) {
        if (r.action !== 'copy' || !r.approved) continue;
        const folder = r.folder.join('/');
        if (seen.has(folder)) continue;
        seen.add(folder);
        tabs.push({ id: `folder-${tabs.length}`, name: r.folder[r.folder.length - 1] ?? folder, type: 'folder', folder: [...r.folder] });
      }
    }
    return tabs;
  }

  private async mailboxByPath(path: string): Promise<InboxMailbox | null> {
    const want = path.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    const list = await this.mailboxes();
    return list.find((m) => m.path.toLowerCase() === want) ?? list.find((m) => m.role === want) ?? list.find((m) => m.name.toLowerCase() === want) ?? null;
  }

  private async tabCondition(tab: InboxSplitTab): Promise<JmapRecord | null> {
    if (tab.type === 'important') return { hasKeyword: priorityKeyword(this.config, 'important') };
    if (tab.type === 'folder' && tab.folder) {
      const m = await this.mailboxByPath(Array.isArray(tab.folder) ? tab.folder.join('/') : String(tab.folder));
      return m ? { inMailbox: m.id } : { inMailbox: '__missing__' };
    }
    if (tab.type === 'label' && tab.label) {
      const kw = this.labelKeyword(tab.label) ?? TAG_KEYWORD_PREFIX + tab.label;
      return { hasKeyword: kw };
    }
    return null;
  }

  async tabFilter(tabId: string): Promise<JmapRecord> {
    const inbox = await this.requireRole('inbox');
    const tabs = this.tabs();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) throw new InboxError(404, 'There is no such inbox tab');
    const base = { inMailbox: inbox.id };
    if (tab.type !== 'other') {
      const cond = await this.tabCondition(tab);
      return cond ? { operator: 'AND', conditions: [base, cond] } : base;
    }
    // "Other": the Inbox minus everything the other tabs show.
    const others: JmapRecord[] = [];
    for (const t of tabs) {
      if (t.id === tab.id || t.type === 'other') continue;
      const c = await this.tabCondition(t);
      if (c && c.inMailbox !== '__missing__') others.push(c);
    }
    if (others.length === 0) return base;
    return { operator: 'AND', conditions: [base, { operator: 'NOT', conditions: others }] };
  }

  async searchResolver(): Promise<SearchResolver> {
    const list = await this.mailboxes();
    return {
      mailbox: (name: string) => {
        const want = name.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
        const m = list.find((x) => x.path.toLowerCase() === want) ?? list.find((x) => x.role === want) ?? list.find((x) => x.name.toLowerCase() === want);
        return m ? m.id : null;
      },
      label: (name: string) => this.labelKeyword(name),
    };
  }

  async identities(): Promise<AgentIdentity[]> {
    if (this.identityCache && this.now() - this.identityCache.at < 60_000) return this.identityCache.list;
    let list: AgentIdentity[] = [];
    try {
      list = await this.runtime.mail.listIdentities();
    } catch {
      list = [];
    }
    this.identityCache = { at: this.now(), list };
    return list;
  }

  private async capabilities(): Promise<Record<string, unknown>> {
    if (this.capsCache && this.now() - this.capsCache.at < 60_000) return this.capsCache.value;
    const caps = (await this.runtime.mail.capabilities()) as unknown as Record<string, unknown>;
    const session = await this.client.getSession();
    const value = { ...caps, mdn: Boolean((session.capabilities as Record<string, unknown> | undefined)?.[MDN]) };
    this.capsCache = { at: this.now(), value };
    return value;
  }

  async bootstrap(): Promise<Record<string, unknown>> {
    const [mailboxes, identities, caps] = await Promise.all([this.mailboxes(true), this.identities(), this.capabilities().catch(() => ({}))]);
    const inbox = this.config.inbox;
    return {
      mailboxes,
      labels: this.labels(),
      tabs: this.tabs(),
      identities: identities.map((i) => ({ id: i.id, name: i.name, email: i.email, isDefault: i.isDefault })),
      settings: {
        undoSendSeconds: inbox.undoSendSeconds,
        signature: inbox.signature,
        readReceipts: inbox.readReceipts,
        tracking: { enabled: inbox.tracking.enabled && inbox.tracking.publicBaseUrl !== null },
        pollSeconds: inbox.pollSeconds,
      },
      snooze: { enabled: this.config.snooze.enabled, options: this.config.snooze.options.map((o) => ({ id: o.id, name: o.name, kind: o.kind, time: o.time })) },
      followUps: { enabled: this.config.followUps.enabled },
      workerRunning: this.workerRunning(),
      capabilities: caps,
      snippets: this.store.listSnippets().map(snippetView),
      imageSenders: this.store.listImageSenders(),
      ai: {
        autocomplete: inbox.ai.autocomplete,
        // Server-side transcription only when a model is set and the provider can do it.
        transcription: inbox.ai.transcriptionModel !== '' && typeof this.runtime.provider.transcribe === 'function',
      },
    };
  }

  // ---------- thread list ----------

  async listThreads(input: { tab?: unknown; mailbox?: unknown; q?: unknown; position?: unknown; limit?: unknown }): Promise<Record<string, unknown>> {
    const position = Number.isInteger(Number(input.position)) && Number(input.position) >= 0 ? Math.min(Number(input.position), 100_000) : 0;
    const limit = Number.isInteger(Number(input.limit)) && Number(input.limit) > 0 ? Math.min(Number(input.limit), 100) : 50;
    const conds: JmapRecord[] = [];
    if (typeof input.tab === 'string' && input.tab.length > 0) conds.push(await this.tabFilter(input.tab));
    else if (typeof input.mailbox === 'string' && input.mailbox.length > 0) conds.push({ inMailbox: checkId(input.mailbox, 'mailbox') });
    if (typeof input.q === 'string' && input.q.trim().length > 0) {
      let parsed;
      try {
        parsed = parseSearch(input.q);
        if (!isEmptySearch(parsed)) {
          const f = searchToFilter(parsed, await this.searchResolver());
          if (f) conds.push(f);
        }
      } catch (err) {
        if (err instanceof SearchError) throw new InboxError(400, err.message);
        throw err;
      }
    }
    const filter = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : { operator: 'AND', conditions: conds };
    const q = await this.call('Email/query', {
      ...(filter ? { filter } : {}),
      sort: [{ property: 'receivedAt', isAscending: false }],
      collapseThreads: true,
      position,
      limit,
      calculateTotal: true,
    });
    const ids: string[] = Array.isArray(q.ids) ? q.ids : [];
    const threads = await this.threadSummaries(ids);
    const total = typeof q.total === 'number' ? q.total : null;
    const next = position + ids.length;
    return { threads, total, position, nextPosition: total !== null && next >= total ? null : ids.length < limit ? null : next };
  }

  private async threadSummaries(emailIds: string[]): Promise<ThreadSummaryView[]> {
    if (emailIds.length === 0) return [];
    const got = await this.call('Email/get', {
      ids: emailIds,
      properties: ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'to', 'subject', 'receivedAt', 'preview', 'hasAttachment'],
    });
    const list: JmapRecord[] = Array.isArray(got.list) ? got.list : [];
    const byId = new Map(list.map((e) => [String(e.id), e]));
    const threadIds = [...new Set(list.map((e) => String(e.threadId ?? '')).filter(Boolean))];
    const members = new Map<string, string[]>();
    if (threadIds.length > 0) {
      const t = await this.call('Thread/get', { ids: threadIds });
      for (const th of (Array.isArray(t.list) ? t.list : []) as JmapRecord[]) members.set(String(th.id), Array.isArray(th.emailIds) ? th.emailIds.map(String) : []);
    }
    const allIds = [...new Set([...members.values()].flat())].slice(0, 2000);
    const meta = new Map<string, JmapRecord>();
    for (let i = 0; i < allIds.length; i += 500) {
      const g = await this.call('Email/get', { ids: allIds.slice(i, i + 500), properties: ['id', 'keywords', 'mailboxIds', 'from', 'hasAttachment'] });
      for (const e of (Array.isArray(g.list) ? g.list : []) as JmapRecord[]) meta.set(String(e.id), e);
    }
    const drafts = (await this.roleMailbox('drafts'))?.id ?? null;
    const muted = this.store.mutedThreadIds();
    let summaries: Store | null = null;
    try {
      summaries = this.worker();
    } catch {
      summaries = null;
    }
    const out: ThreadSummaryView[] = [];
    for (const id of emailIds) {
      const e = byId.get(id);
      if (!e) continue;
      const threadId = String(e.threadId ?? id);
      const ids = members.get(threadId) ?? [id];
      const metas = ids.map((x) => meta.get(x)).filter((x): x is JmapRecord => Boolean(x));
      const kwAll = new Set<string>();
      let unread = false;
      let flagged = false;
      let hasAttachment = Boolean(e.hasAttachment);
      const participants: string[] = [];
      for (const m of metas) {
        const kws = keys(m.keywords);
        for (const k of kws) kwAll.add(k);
        const isDraft = kws.includes('$draft') || (drafts !== null && keys(m.mailboxIds).includes(drafts));
        if (!kws.includes('$seen') && !isDraft) unread = true;
        if (kws.includes('$flagged')) flagged = true;
        if (m.hasAttachment) hasAttachment = true;
        for (const a of addr(m.from)) {
          const label = a.name ? a.name.split(/\s+/)[0] : a.email.split('@')[0];
          if (label && !participants.includes(label)) participants.push(label);
        }
      }
      const prefix = this.config.labels.keywordPrefix;
      const labels = [...kwAll].filter((k) => k.startsWith(prefix) || k.startsWith(TAG_KEYWORD_PREFIX));
      let summary: string | null = null;
      try {
        summary = summaries?.getSummary(id)?.summary ?? null;
      } catch {
        summary = null;
      }
      out.push({
        threadId,
        emailId: id,
        subject: typeof e.subject === 'string' ? e.subject : '',
        from: addr(e.from)[0] ?? null,
        participants: participants.slice(0, 4),
        preview: typeof e.preview === 'string' ? e.preview : '',
        summary,
        receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
        unread,
        flagged,
        count: Math.max(1, ids.length),
        hasAttachment,
        labels,
        mailboxIds: keys(e.mailboxIds),
        draft: keys(e.keywords).includes('$draft'),
        muted: muted.has(threadId),
      });
    }
    return out;
  }

  // ---------- one thread ----------

  private static FULL_PROPS = [
    'id', 'blobId', 'threadId', 'mailboxIds', 'keywords', 'size', 'receivedAt', 'sentAt', 'messageId', 'inReplyTo', 'references',
    'from', 'to', 'cc', 'bcc', 'replyTo', 'subject', 'preview', 'hasAttachment', 'textBody', 'htmlBody', 'attachments', 'bodyValues',
    'header:List-Unsubscribe:asRaw', 'header:Disposition-Notification-To:asRaw',
  ];

  private async fullEmails(ids: string[]): Promise<JmapRecord[]> {
    if (ids.length === 0) return [];
    const got = await this.call('Email/get', {
      ids,
      properties: InboxService.FULL_PROPS,
      fetchTextBodyValues: true,
      maxBodyValueBytes: 1_000_000,
    });
    return Array.isArray(got.list) ? got.list : [];
  }

  private bodyText(e: JmapRecord): string {
    const values = (e.bodyValues ?? {}) as Record<string, { value?: unknown }>;
    const parts: string[] = [];
    for (const p of (Array.isArray(e.textBody) ? e.textBody : []) as JmapRecord[]) {
      if (p && typeof p.partId === 'string' && values[p.partId] && typeof values[p.partId].value === 'string') parts.push(values[p.partId].value as string);
    }
    return parts.join('\n');
  }

  private attachmentsOf(e: JmapRecord): Array<{ blobId: string; name: string; type: string; size: number; cid: string | null; inline: boolean }> {
    const out: Array<{ blobId: string; name: string; type: string; size: number; cid: string | null; inline: boolean }> = [];
    for (const a of (Array.isArray(e.attachments) ? e.attachments : []) as JmapRecord[]) {
      if (!a || typeof a.blobId !== 'string') continue;
      out.push({
        blobId: a.blobId,
        name: typeof a.name === 'string' && a.name.length > 0 ? a.name : 'attachment',
        type: typeof a.type === 'string' ? a.type.toLowerCase() : 'application/octet-stream',
        size: typeof a.size === 'number' ? a.size : 0,
        cid: typeof a.cid === 'string' && a.cid.length > 0 ? stripAngle(a.cid) : null,
        inline: a.disposition === 'inline' && typeof a.cid === 'string',
      });
    }
    return out;
  }

  async getThread(threadIdRaw: unknown): Promise<Record<string, unknown>> {
    const threadId = checkId(threadIdRaw, 'thread id');
    const t = await this.call('Thread/get', { ids: [threadId] });
    const entry = ((Array.isArray(t.list) ? t.list : []) as JmapRecord[]).find((x) => x.id === threadId);
    if (!entry) throw new InboxError(404, 'Thread not found');
    const ids: string[] = (Array.isArray(entry.emailIds) ? entry.emailIds.map(String) : []).slice(-100);
    const emails = await this.fullEmails(ids);
    emails.sort((a, b) => (Date.parse(a.receivedAt ?? '') || 0) - (Date.parse(b.receivedAt ?? '') || 0));
    const identities = await this.identities();
    const own = new Set(identities.map((i) => i.email.toLowerCase()));
    const messages = emails.map((e) => {
      const text = this.bodyText(e);
      const split = splitQuoted(text);
      const from = addr(e.from);
      const sender = (from[0]?.email ?? '').toLowerCase();
      const htmlParts = (Array.isArray(e.htmlBody) ? e.htmlBody : []) as JmapRecord[];
      const hasHtml = htmlParts.some((p) => typeof p.type === 'string' && p.type.toLowerCase() === 'text/html');
      const unsub = typeof e['header:List-Unsubscribe:asRaw'] === 'string' && e['header:List-Unsubscribe:asRaw'].trim().length > 0;
      return {
        id: String(e.id),
        threadId: String(e.threadId ?? threadId),
        from,
        to: addr(e.to),
        cc: addr(e.cc),
        bcc: addr(e.bcc),
        replyTo: addr(e.replyTo),
        subject: typeof e.subject === 'string' ? e.subject : '',
        sentAt: typeof e.sentAt === 'string' ? e.sentAt : null,
        receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
        keywords: keys(e.keywords),
        mailboxIds: keys(e.mailboxIds),
        preview: typeof e.preview === 'string' ? e.preview : '',
        text: split.main,
        quoted: split.quoted,
        hasHtml,
        attachments: this.attachmentsOf(e).filter((a) => !a.inline),
        canUnsubscribe: unsub,
        receiptRequested: typeof e['header:Disposition-Notification-To:asRaw'] === 'string',
        fromMe: own.has(sender),
        imagesAllowed: sender ? this.store.imagesAllowedFor(sender) : false,
      };
    });
    const last = messages[messages.length - 1];
    let other: EmailAddress | null = null;
    for (let i = messages.length - 1; i >= 0 && !other; i--) {
      const m = messages[i];
      const pool = m.fromMe ? [...m.to, ...m.cc] : m.from;
      other = pool.find((a) => a.email && !own.has(a.email.toLowerCase())) ?? null;
    }
    return {
      threadId,
      subject: last?.subject ?? '',
      muted: this.store.isMuted(threadId),
      messages,
      contact: other,
      summary: this.workerSummary(messages.map((m) => m.id)),
      autoDraft: this.autoDraftFor(threadId, messages, (await this.roleMailbox('drafts'))?.id ?? null),
    };
  }

  /** The worker's one-line summary of the newest message that has one. */
  private workerSummary(emailIds: string[]): string | null {
    try {
      const store = this.worker();
      for (let i = emailIds.length - 1; i >= 0; i--) {
        const s = store.getSummary(emailIds[i])?.summary;
        if (s) return s;
      }
    } catch {
      /* no worker data yet */
    }
    return null;
  }

  /** The reply draft the worker saved for this thread, while it is still a draft. */
  private autoDraftFor(threadId: string, messages: Array<{ id: string; keywords: string[]; mailboxIds: string[] }>, draftsId: string | null): { draftId: string } | null {
    try {
      const row = this.worker().getAutoDraftByThread(`thread:${threadId}`);
      if (!row || row.status !== 'created' || !row.draftEmailId) return null;
      const draft = messages.find((m) => m.id === row.draftEmailId);
      // Discarding moves a draft to Trash with its $draft keyword, so the folder counts too.
      if (!draft || !draft.keywords.includes('$draft') || (draftsId !== null && !draft.mailboxIds.includes(draftsId))) return null;
      return { draftId: row.draftEmailId };
    } catch {
      return null;
    }
  }

  // ---------- helpers for the AI features ----------

  /** Text of the owner's own recent sent messages (quoted parts removed), newest first. */
  async sentSamples(limit: number): Promise<string[]> {
    const sent = await this.roleMailbox('sent');
    if (!sent) return [];
    const q = await this.call('Email/query', { filter: { inMailbox: sent.id }, sort: [{ property: 'receivedAt', isAscending: false }], limit: Math.min(limit, 50) });
    const ids = (Array.isArray(q.ids) ? q.ids : []).map(String);
    const out: string[] = [];
    for (const e of await this.fullEmails(ids)) {
      const main = splitQuoted(this.bodyText(e)).main.trim();
      if (main.length > 0) out.push(main.slice(0, 1500));
    }
    return out;
  }

  /** Thread and subject for each email id, to link AI citations to the inbox. */
  async emailRefs(ids: string[]): Promise<Array<{ emailId: string; threadId: string; subject: string }>> {
    const clean = [...new Set(ids.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id)))].slice(0, 20);
    if (clean.length === 0) return [];
    const meta = await this.metaFor(clean);
    return clean.filter((id) => meta.has(id)).map((id) => ({ emailId: id, threadId: meta.get(id)!.threadId, subject: meta.get(id)!.subject }));
  }

  /** The sanitized document for one message's HTML (or text) body, for the sandboxed iframe. */
  async renderBody(emailIdRaw: unknown, opts: { images?: boolean }): Promise<{ html: string; csp: string; blockedImages: number; remote: boolean }> {
    const emailId = checkId(emailIdRaw, 'email id');
    const got = await this.call('Email/get', {
      ids: [emailId],
      properties: ['id', 'from', 'htmlBody', 'textBody', 'attachments', 'bodyValues'],
      fetchHTMLBodyValues: true,
      fetchTextBodyValues: true,
      maxBodyValueBytes: 2_000_000,
    });
    const e = ((Array.isArray(got.list) ? got.list : []) as JmapRecord[])[0];
    if (!e) throw new InboxError(404, 'Email not found');
    const values = (e.bodyValues ?? {}) as Record<string, { value?: unknown }>;
    let html = '';
    for (const p of (Array.isArray(e.htmlBody) ? e.htmlBody : []) as JmapRecord[]) {
      if (!p || typeof p.partId !== 'string' || !values[p.partId]) continue;
      const v = String(values[p.partId].value ?? '');
      html += typeof p.type === 'string' && p.type.toLowerCase() === 'text/html' ? v : textToHtml(v);
    }
    if (!html) html = textToHtml(this.bodyText(e));
    const sender = (addr(e.from)[0]?.email ?? '').toLowerCase();
    const remote = opts.images === true || (sender !== '' && this.store.imagesAllowedFor(sender));
    const cids = new Map<string, string>();
    for (const a of this.attachmentsOf(e)) if (a.cid) cids.set(a.cid.toLowerCase(), a.blobId);
    const res = sanitizeEmailHtml(html, {
      allowRemote: remote,
      resolveCid: (cid) => {
        const blobId = cids.get(cid.toLowerCase());
        return blobId ? `/api/mail/blob/${encodeURIComponent(emailId)}/${encodeURIComponent(blobId)}?inline=1` : null;
      },
    });
    return { html: mailBodyDocument(res.html, res.blockedImages), csp: mailBodyCsp(remote), blockedImages: res.blockedImages, remote };
  }

  /** Download one attachment of one email. The blob must belong to that email. */
  async blob(emailIdRaw: unknown, blobIdRaw: unknown): Promise<{ data: Uint8Array; type: string; name: string }> {
    const emailId = checkId(emailIdRaw, 'email id');
    const blobId = checkId(blobIdRaw, 'blob id');
    const got = await this.call('Email/get', { ids: [emailId], properties: ['id', 'attachments'] });
    const e = ((Array.isArray(got.list) ? got.list : []) as JmapRecord[])[0];
    if (!e) throw new InboxError(404, 'Email not found');
    const att = this.attachmentsOf(e).find((a) => a.blobId === blobId);
    if (!att) throw new InboxError(404, 'Attachment not found');
    const res = await this.client.downloadBlob(blobId, { name: att.name, type: att.type, maxBytes: 50 * 1024 * 1024 });
    return { data: res.data, type: att.type, name: att.name };
  }

  async upload(data: Uint8Array, type: string, name: string): Promise<{ blobId: string; size: number; type: string; name: string }> {
    const cleanType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) ? type.toLowerCase() : 'application/octet-stream';
    const cleanName = name.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 200) || 'attachment';
    const res = await this.client.uploadBlob(data, cleanType);
    return { blobId: res.blobId, size: res.size, type: cleanType, name: cleanName };
  }

  // ---------- actions ----------

  private async threadEmailIds(threadIds: string[]): Promise<string[]> {
    const t = await this.call('Thread/get', { ids: threadIds });
    const out: string[] = [];
    for (const th of (Array.isArray(t.list) ? t.list : []) as JmapRecord[]) for (const id of Array.isArray(th.emailIds) ? th.emailIds : []) out.push(String(id));
    return [...new Set(out)];
  }

  private async metaFor(ids: string[]): Promise<Map<string, { keywords: string[]; mailboxIds: string[]; threadId: string; subject: string; receivedAt: string }>> {
    const out = new Map<string, { keywords: string[]; mailboxIds: string[]; threadId: string; subject: string; receivedAt: string }>();
    for (let i = 0; i < ids.length; i += 500) {
      const g = await this.call('Email/get', { ids: ids.slice(i, i + 500), properties: ['id', 'keywords', 'mailboxIds', 'threadId', 'subject', 'receivedAt'] });
      for (const e of (Array.isArray(g.list) ? g.list : []) as JmapRecord[]) {
        out.set(String(e.id), {
          keywords: keys(e.keywords),
          mailboxIds: keys(e.mailboxIds),
          threadId: String(e.threadId ?? ''),
          subject: typeof e.subject === 'string' ? e.subject : '',
          receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : '',
        });
      }
    }
    return out;
  }

  /**
   * Apply one action to threads or emails. Only keyword and mailbox membership changes are made
   * (never a destroy), recorded as one audit row the existing undo can reverse.
   */
  async act(input: Record<string, unknown>, opts: { toolName?: string } = {}): Promise<Record<string, unknown>> {
    const action = input.action as InboxAction;
    if (!INBOX_ACTIONS.includes(action)) throw new InboxError(400, 'Unknown action');
    let ids: string[];
    if (input.threadIds !== undefined) ids = await this.threadEmailIds(idList(input.threadIds, 'threadIds', 200));
    else ids = idList(input.emailIds, 'emailIds');
    if (ids.length === 0) throw new InboxError(404, 'Nothing to change: the emails no longer exist');
    const meta = await this.metaFor(ids);
    const mbs = await this.mailboxes();
    const roleId = (r: string) => mbs.find((m) => m.role === r)?.id ?? null;
    const inbox = roleId('inbox');
    const sent = roleId('sent');
    const drafts = roleId('drafts');
    const system = new Set([sent, drafts].filter((x): x is string => x !== null));

    let keyword: string | null = null;
    if (action === 'label_add' || action === 'label_remove') {
      const raw = cleanString(input.label, 'label', 160);
      keyword = this.labelKeyword(raw);
      if (!keyword && action === 'label_add') {
        // A new tag: register it the same way the agent does (audited, Bulwark sync).
        let tag;
        try {
          tag = tagFromInput(raw);
        } catch (err) {
          throw new InboxError(400, (err as ToolError).message);
        }
        const res = await this.runtime.callTool('create_tag', { tag: tag.id }, { approved: true });
        if (res.isError) throw new InboxError(400, res.errorMessage ?? 'The label could not be created');
        keyword = tag.keyword;
      }
      if (!keyword) throw new InboxError(404, 'There is no such label');
    }
    let target: string | null = null;
    if (action === 'move') {
      target = checkId(input.mailboxId, 'mailboxId');
      if (!mbs.some((m) => m.id === target)) throw new InboxError(404, 'There is no such folder');
    }
    const archive = action === 'archive' ? (await this.requireRole('archive', true)).id : null;
    const trash = action === 'trash' ? (await this.requireRole('trash')).id : null;
    const junk = action === 'spam' ? (await this.requireRole('junk', true)).id : null;
    if ((action === 'inbox' || action === 'not_spam') && !inbox) throw new InboxError(409, 'This account has no Inbox');

    // "unread" marks only the newest message of each thread, like other mail apps.
    let scope = ids.filter((id) => meta.has(id));
    if (action === 'unread' && input.threadIds !== undefined) {
      const newest = new Map<string, string>();
      for (const id of scope) {
        const m = meta.get(id)!;
        const cur = newest.get(m.threadId);
        if (!cur || (Date.parse(m.receivedAt) || 0) >= (Date.parse(meta.get(cur)!.receivedAt) || 0)) newest.set(m.threadId, id);
      }
      scope = [...newest.values()];
    }

    const prevItems: Array<{ emailId: string; keywords: string[]; mailboxIds: string[] }> = [];
    const nextItems: Array<{ emailId: string; keywords: string[]; mailboxIds: string[] }> = [];
    const update: Record<string, Record<string, boolean | null>> = {};
    for (const id of scope) {
      const m = meta.get(id)!;
      const kw = new Set(m.keywords);
      let mb = new Set(m.mailboxIds);
      const onlySystem = m.mailboxIds.length > 0 && m.mailboxIds.every((x) => system.has(x));
      switch (action) {
        case 'archive':
          if (inbox) mb.delete(inbox);
          if (mb.size === 0 && archive) mb.add(archive);
          break;
        case 'inbox':
          if (onlySystem) break;
          for (const r of ['archive', 'trash', 'junk']) {
            const rid = roleId(r);
            if (rid) mb.delete(rid);
          }
          mb.add(inbox!);
          break;
        case 'trash':
          if (onlySystem && !m.mailboxIds.includes(drafts ?? '')) break;
          mb = new Set([trash!]);
          break;
        case 'move':
          if (onlySystem) break;
          mb = new Set([target!]);
          break;
        case 'label_add':
          kw.add(keyword!);
          break;
        case 'label_remove':
          kw.delete(keyword!);
          break;
        case 'read':
          kw.add('$seen');
          break;
        case 'unread':
          kw.delete('$seen');
          break;
        case 'star':
          kw.add('$flagged');
          break;
        case 'unstar':
          kw.delete('$flagged');
          break;
        case 'spam':
          if (onlySystem) break;
          mb = new Set([junk!]);
          kw.add('$junk');
          kw.delete('$notjunk');
          break;
        case 'not_spam':
          for (const r of ['junk', 'trash']) {
            const rid = roleId(r);
            if (rid) mb.delete(rid);
          }
          mb.add(inbox!);
          kw.delete('$junk');
          kw.add('$notjunk');
          break;
      }
      const patch: Record<string, boolean | null> = {};
      for (const k of kw) if (!m.keywords.includes(k)) patch[`keywords/${pointer(k)}`] = true;
      for (const k of m.keywords) if (!kw.has(k)) patch[`keywords/${pointer(k)}`] = null;
      for (const x of mb) if (!m.mailboxIds.includes(x)) patch[`mailboxIds/${pointer(x)}`] = true;
      for (const x of m.mailboxIds) if (!mb.has(x)) patch[`mailboxIds/${pointer(x)}`] = null;
      if (Object.keys(patch).length === 0) continue;
      update[id] = patch;
      prevItems.push({ emailId: id, keywords: [...m.keywords].sort(), mailboxIds: [...m.mailboxIds].sort() });
      nextItems.push({ emailId: id, keywords: [...kw].sort(), mailboxIds: [...mb].sort() });
    }
    if (Object.keys(update).length === 0) return { auditId: null, changed: 0, emailIds: [] };
    const res = await this.call('Email/set', { update });
    const notUpdated = (res.notUpdated ?? {}) as Record<string, { type?: string; description?: string }>;
    const ok = nextItems.filter((it) => !notUpdated[it.emailId]);
    const failed = Object.keys(notUpdated);
    let auditId: number | null = null;
    if (ok.length > 0) {
      const okIds = new Set(ok.map((x) => x.emailId));
      auditId = this.runtime.store.insertAudit({
        actionId: null,
        toolName: opts.toolName ?? `inbox_${action}`,
        emailId: null,
        previousState: { items: prevItems.filter((x) => okIds.has(x.emailId)), ...(keyword ? { label: keyword } : {}) },
        newState: { items: ok, ...(keyword ? { label: keyword } : {}), ...(target ? { mailbox_id: target } : {}) },
        undoable: true,
        createdAt: this.now(),
      });
    }
    this.mailboxCache = null;
    this.emit('changed', { at: this.now(), local: true });
    if (ok.length === 0) throw new InboxError(409, `The mail server refused the change: ${Object.values(notUpdated)[0]?.description ?? Object.values(notUpdated)[0]?.type ?? 'unknown error'}`);
    return { auditId, changed: ok.length, emailIds: ok.map((x) => x.emailId), failed };
  }

  async undo(auditIdRaw: unknown): Promise<Record<string, unknown>> {
    const auditId = Number(auditIdRaw);
    if (!Number.isInteger(auditId) || auditId <= 0) throw new InboxError(400, 'audit id is not valid');
    try {
      const res = await this.runtime.undoAudit(auditId);
      this.mailboxCache = null;
      this.emit('changed', { at: this.now(), local: true });
      return res as unknown as Record<string, unknown>;
    } catch (err) {
      if (err instanceof AgentError) throw new InboxError(err.status, err.message);
      throw err;
    }
  }

  // ---------- mute ----------

  async mute(threadIdRaw: unknown): Promise<Record<string, unknown>> {
    const threadId = checkId(threadIdRaw, 'thread id');
    const ids = await this.threadEmailIds([threadId]);
    if (ids.length === 0) throw new InboxError(404, 'Thread not found');
    const meta = await this.metaFor(ids.slice(0, 1));
    this.store.mute(threadId, meta.get(ids[0])?.subject ?? null, this.now());
    const res = await this.act({ action: 'archive', threadIds: [threadId] }, { toolName: 'inbox_mute' }).catch(() => ({ auditId: null }));
    return { muted: true, threadId, auditId: (res as { auditId: number | null }).auditId };
  }

  unmute(threadIdRaw: unknown): Record<string, unknown> {
    const threadId = checkId(threadIdRaw, 'thread id');
    return { muted: false, removed: this.store.unmute(threadId) };
  }

  /** Archive new Inbox mail that belongs to a muted thread. */
  async sweepMuted(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    this.sweeping = (async () => {
      const muted = this.store.mutedThreadIds();
      if (muted.size === 0) return;
      const inbox = await this.roleMailbox('inbox');
      if (!inbox) return;
      const q = await this.call('Email/query', { filter: { inMailbox: inbox.id }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 200 });
      const ids: string[] = Array.isArray(q.ids) ? q.ids : [];
      if (ids.length === 0) return;
      const meta = await this.metaFor(ids);
      const hit = ids.filter((id) => muted.has(meta.get(id)?.threadId ?? ''));
      if (hit.length === 0) return;
      await this.act({ action: 'archive', emailIds: hit }, { toolName: 'inbox_mute_archive' });
    })().finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  // ---------- unsubscribe ----------

  async unsubscribe(emailIdRaw: unknown): Promise<Record<string, unknown>> {
    const emailId = checkId(emailIdRaw, 'email id');
    const res = await this.runtime.callTool('unsubscribe', { email_id: emailId }, { approved: true });
    if (res.isError) throw new InboxError(409, res.errorMessage ?? 'Unsubscribing failed');
    return { ok: true, result: res.data ?? null, auditId: res.auditId ?? null };
  }

  // ---------- snooze ----------

  async snooze(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const cfg = this.config.snooze;
    if (!cfg.enabled || cfg.options.length === 0) throw new InboxError(409, 'Snooze is switched off. Turn it on in Inbox settings first.');
    const threadId = checkId(input.threadId, 'thread id');
    const now = this.now();
    let option: SnoozeOptionConfig | undefined;
    let wakeAt: number;
    if (input.until !== undefined && input.until !== null) {
      const at = Date.parse(String(input.until));
      if (Number.isNaN(at) || at <= now + 60_000) throw new InboxError(400, 'Pick a time at least a minute from now');
      if (at > now + 366 * 86_400_000) throw new InboxError(400, 'Pick a time within a year');
      wakeAt = at;
      // A custom time still needs a Snoozed folder; use the closest option's folder.
      const scored = cfg.options.map((o) => ({ o, d: Math.abs(computeSnoozeWakeAt(o, now, this.config.timezone) - at) }));
      scored.sort((a, b) => a.d - b.d);
      option = scored[0].o;
    } else {
      option = cfg.options.find((o) => o.id === input.optionId);
      if (!option) throw new InboxError(400, 'Unknown snooze option');
      wakeAt = computeSnoozeWakeAt(option, now, this.config.timezone);
    }
    const inbox = await this.requireRole('inbox');
    const ids = await this.threadEmailIds([threadId]);
    const meta = await this.metaFor(ids);
    const inInbox = ids.filter((id) => meta.get(id)?.mailboxIds.includes(inbox.id));
    if (inInbox.length === 0) throw new InboxError(409, 'Only mail in the Inbox can be snoozed');
    const worker = this.worker();
    const manager = new MailboxManager(this.runtime.mail as unknown as MailStore, worker, this.config);
    const folderId = await manager.ensurePath([cfg.parent, option.name]);
    // Record the wake time before the move, so the worker sees a matching pending snooze and
    // keeps this (possibly custom) time instead of computing its own.
    for (const id of inInbox) {
      const pending = worker.getPendingSnoozeForEmail(id);
      const subject = meta.get(id)?.subject ?? null;
      if (pending) worker.rescheduleSnooze(pending.id, { mailboxId: folderId, optionId: option.id, wakeAt, subject, now });
      else worker.insertSnooze({ emailId: id, mailboxId: folderId, optionId: option.id, wakeAt, subject, now });
    }
    this.mailboxCache = null;
    const res = await this.act({ action: 'move', emailIds: inInbox, mailboxId: folderId }, { toolName: 'inbox_snooze' });
    return { ...res, wakeAt: new Date(wakeAt).toISOString(), option: option.id, workerRunning: this.workerRunning() };
  }

  // ---------- compose ----------

  private async source(emailId: string): Promise<ComposeSource> {
    const e = (await this.fullEmails([emailId]))[0];
    if (!e) throw new InboxError(404, 'Email not found');
    return {
      id: String(e.id),
      threadId: typeof e.threadId === 'string' ? e.threadId : null,
      // Kept exactly as the server gives them (RFC 8621: without angle brackets).
      messageId: (Array.isArray(e.messageId) ? e.messageId : []).map((x: unknown) => String(x)),
      references: (Array.isArray(e.references) ? e.references : []).map((x: unknown) => String(x)),
      from: addr(e.from),
      to: addr(e.to),
      cc: addr(e.cc),
      subject: typeof e.subject === 'string' ? e.subject : '',
      sentAt: typeof e.sentAt === 'string' ? e.sentAt : null,
      receivedAt: typeof e.receivedAt === 'string' ? e.receivedAt : null,
      text: this.bodyText(e),
      attachments: this.attachmentsOf(e).filter((a) => !a.inline).map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size })),
    };
  }

  async composeDefaults(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const mode = input.mode as ComposeMode;
    if (!['reply', 'replyAll', 'forward', 'intro'].includes(mode)) throw new InboxError(400, 'Unknown compose mode');
    const emailId = checkId(input.emailId, 'email id');
    const quote = input.quote === undefined || input.quote === null ? null : cleanString(input.quote, 'quote', 20_000, { allowEmpty: true });
    const src = await this.source(emailId);
    try {
      return { ...composeDefaults(mode, src, await this.identities(), { signature: this.config.inbox.signature, quote }) };
    } catch (err) {
      if (err instanceof ComposeError) throw new InboxError(409, err.message);
      throw err;
    }
  }

  private async chooseIdentity(raw: unknown): Promise<AgentIdentity> {
    const ids = await this.identities();
    if (ids.length === 0) throw new InboxError(409, 'This account has no sending identity');
    if (raw === undefined || raw === null || raw === '') return ids.find((i) => i.isDefault) ?? ids[0];
    const id = checkId(raw, 'identity');
    const found = ids.find((i) => i.id === id);
    if (!found) throw new InboxError(400, 'Unknown sending identity');
    return found;
  }

  private attachmentsInput(value: unknown): Array<{ blobId: string; name: string; type: string; size: number }> {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 50) throw new InboxError(400, 'attachments must be a list of at most 50 files');
    return value.map((a, i) => {
      if (!a || typeof a !== 'object') throw new InboxError(400, `attachment ${i + 1} is not valid`);
      const o = a as Record<string, unknown>;
      const type = typeof o.type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(o.type) ? o.type.toLowerCase() : 'application/octet-stream';
      return {
        blobId: checkId(o.blobId, 'attachment blob'),
        name: cleanString(o.name, 'attachment name', 200).replace(/[\u0000-\u001f\u007f/\\]/g, '_'),
        type,
        size: typeof o.size === 'number' && o.size >= 0 ? Math.floor(o.size) : 0,
      };
    });
  }

  /** Queue a message from the compose window (undo window, send later, remind me, read status). */
  async send(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const mode = typeof input.mode === 'string' ? input.mode : 'new';
    if (!['new', 'reply', 'replyAll', 'forward', 'intro'].includes(mode)) throw new InboxError(400, 'Unknown compose mode');
    const to = addressList(input.to, 'to');
    const cc = addressList(input.cc, 'cc');
    const bcc = addressList(input.bcc, 'bcc');
    if (to.length + cc.length + bcc.length === 0) throw new InboxError(400, 'Add at least one recipient');
    if (to.length + cc.length + bcc.length > 100) throw new InboxError(400, 'Too many recipients (max 100)');
    const subject = cleanString(input.subject, 'subject', 998, { allowEmpty: true }).replace(/[\r\n]+/g, ' ');
    const text = cleanString(input.text, 'text', 1_000_000, { allowEmpty: true });
    const htmlIn = input.html === undefined || input.html === null || input.html === '' ? null : cleanString(input.html, 'html', 2_000_000);
    const attachments = this.attachmentsInput(input.attachments);
    if (text.trim().length === 0 && !htmlIn && attachments.length === 0 && subject.trim().length === 0) throw new InboxError(400, 'The message is empty');
    let sendAt: string | null = null;
    if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
      const at = Date.parse(String(input.sendAt));
      if (Number.isNaN(at) || at <= this.now() + 30_000) throw new InboxError(400, 'Pick a send time in the future');
      if (at > this.now() + 366 * 86_400_000) throw new InboxError(400, 'Pick a send time within a year');
      sendAt = new Date(at).toISOString();
    }
    let remindDays: number | null = null;
    if (input.remindDays !== undefined && input.remindDays !== null && input.remindDays !== '') {
      const d = Number(input.remindDays);
      if (!Number.isInteger(d) || d < 1 || d > 60) throw new InboxError(400, 'Remind me must be 1 to 60 days');
      remindDays = d;
    }
    const wantReceipt = input.readReceipt === true;
    const wantPixel = input.track === true;
    if (wantReceipt && !this.config.inbox.readReceipts) throw new InboxError(400, 'Read receipts are switched off in Inbox settings');
    const tracking = this.config.inbox.tracking;
    if (wantPixel && !(tracking.enabled && tracking.publicBaseUrl)) throw new InboxError(400, 'Open tracking is switched off in Inbox settings');
    const draftId = input.draftId === undefined || input.draftId === null || input.draftId === '' ? null : checkId(input.draftId, 'draft id');
    const identity = await this.chooseIdentity(input.identityId);

    let inReplyTo: string[] = [];
    let references: string[] = [];
    let replyTo: string | null = null;
    if (input.replyToEmailId !== undefined && input.replyToEmailId !== null && input.replyToEmailId !== '') {
      replyTo = checkId(input.replyToEmailId, 'replyToEmailId');
      if (mode !== 'forward') {
        const src = await this.source(replyTo);
        inReplyTo = src.messageId.length > 0 ? [src.messageId[src.messageId.length - 1]] : [];
        references = [...new Set([...src.references, ...src.messageId])].slice(-20);
      }
    }
    const domain = identity.email.split('@')[1] || 'localhost';
    const messageId = `${randomUUID()}@${domain}`;
    let html: string | null = htmlIn ? sanitizeEmailHtml(htmlIn, { allowRemote: true, collapseQuotes: false }).html : null;
    let token: string | null = null;
    if (wantPixel) {
      token = randomBytes(18).toString('base64url');
      const base = (tracking.publicBaseUrl as string).replace(/\/+$/, '');
      if (!html) html = textToHtml(text);
      html += `<img src="${base}/t/${token}.gif" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
    }
    const payload: SendPayload = {
      to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(bcc.length > 0 ? { bcc } : {}),
      subject,
      textBody: text,
      from: identity.email,
      messageId,
      ...(inReplyTo.length > 0 ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
      ...(html ? { htmlBody: html } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(wantReceipt ? { requestReceipt: true } : {}),
    };
    const kind = mode === 'new' ? 'send_email' : mode === 'replyAll' ? 'reply_all' : mode;
    let res;
    try {
      res = await this.runtime.enqueueOwnerSend({
        kind,
        emailId: replyTo,
        payload,
        sendAt,
        undoSeconds: this.config.inbox.undoSendSeconds,
      });
    } catch (err) {
      if (err instanceof ToolError || err instanceof AgentError) throw new InboxError(400, err.message);
      throw err;
    }
    const row = res.send;
    this.store.insertSendMeta({ sendId: row.id, remindDays, draftId, messageId });
    if (wantReceipt || token) {
      this.store.insertTracked({ sendId: row.id, messageId, token, subject, toText: [...to, ...cc].join(', '), mdn: wantReceipt }, this.now());
    }
    // The send may already be done (undo window 0); run the after-send steps now in that case.
    const fresh = this.runtime.store.getSend(row.id) ?? row;
    if (fresh.status === 'sent' || fresh.status === 'failed') await this.afterSend(fresh);
    return {
      sendId: row.id,
      status: fresh.status,
      mode: res.mode,
      releaseAt: new Date(fresh.releaseAt).toISOString(),
      sendAt: fresh.sendAt,
      undoSeconds: this.config.inbox.undoSendSeconds,
      error: fresh.error,
    };
  }

  /** After a send went out: set up the reminder, drop the draft, tell the browsers. */
  private async afterSend(row: SendRow): Promise<void> {
    const meta = this.store.getSendMeta(row.id);
    if (!meta) return;
    if (row.status === 'failed') {
      this.emit('send', { sendId: row.id, status: 'failed', error: row.error });
      return;
    }
    if (row.status !== 'sent') return;
    if (!this.store.claimSendMeta(row.id, this.now())) return;
    if (meta.remindDays !== null && row.emailId) {
      let threadId: string | null = null;
      try {
        threadId = (await this.metaFor([row.emailId])).get(row.emailId)?.threadId ?? null;
      } catch {
        threadId = null;
      }
      const base = row.sendAt ? Date.parse(row.sendAt) : row.sentAt ?? this.now();
      this.worker().insertFollowUp({
        emailId: row.emailId,
        threadId,
        contentHash: null,
        subject: row.payload.subject,
        toText: row.payload.to.join(', '),
        asks: true,
        confidence: null,
        reason: 'You asked to be reminded if nobody replies.',
        dueAt: base + meta.remindDays * 86_400_000,
        now: this.now(),
      });
    }
    if (meta.draftId) await this.discardDraftCopy(meta.draftId).catch(() => undefined);
    this.emit('send', { sendId: row.id, status: 'sent' });
    this.emit('changed', { at: this.now(), local: true });
  }

  async cancelSend(sendIdRaw: unknown): Promise<Record<string, unknown>> {
    const sendId = checkId(sendIdRaw, 'send id');
    try {
      const res = await this.runtime.cancelScheduledSend(sendId);
      this.store.deleteTracked(sendId);
      this.emit('changed', { at: this.now(), local: true });
      return { sendId, status: res.send.status };
    } catch (err) {
      if (err instanceof AgentError) throw new InboxError(err.status, err.message);
      throw err;
    }
  }

  sendStatus(sendIdRaw: unknown): Record<string, unknown> {
    const sendId = checkId(sendIdRaw, 'send id');
    const row = this.runtime.store.getSend(sendId);
    if (!row) throw new InboxError(404, 'Send not found');
    return { sendId, status: row.status, sendAt: row.sendAt, releaseAt: new Date(row.releaseAt).toISOString(), error: row.error };
  }

  scheduled(): Record<string, unknown> {
    const rows = this.runtime.listScheduledSends();
    return {
      sends: rows.map((r) => ({
        sendId: r.id,
        to: r.payload.to,
        cc: r.payload.cc ?? [],
        subject: r.payload.subject,
        sendAt: r.sendAt,
        status: r.status,
        heldBy: r.status === 'sent' ? 'mail server' : 'Unburdened',
        tool: r.toolName,
      })),
    };
  }

  // ---------- drafts ----------

  async saveDraft(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const to = addressList(input.to, 'to');
    const cc = addressList(input.cc, 'cc');
    const bcc = addressList(input.bcc, 'bcc');
    const subject = cleanString(input.subject, 'subject', 998, { allowEmpty: true }).replace(/[\r\n]+/g, ' ');
    const text = cleanString(input.text, 'text', 1_000_000, { allowEmpty: true });
    const htmlIn = input.html === undefined || input.html === null || input.html === '' ? null : cleanString(input.html, 'html', 2_000_000);
    const attachments = this.attachmentsInput(input.attachments);
    const previous = input.draftId === undefined || input.draftId === null || input.draftId === '' ? null : checkId(input.draftId, 'draft id');
    const identity = await this.chooseIdentity(input.identityId);
    let inReplyTo: string[] = [];
    let references: string[] = [];
    if (typeof input.replyToEmailId === 'string' && input.replyToEmailId && input.mode !== 'forward') {
      const src = await this.source(checkId(input.replyToEmailId, 'replyToEmailId'));
      inReplyTo = src.messageId.length > 0 ? [src.messageId[src.messageId.length - 1]] : [];
      references = [...new Set([...src.references, ...src.messageId])].slice(-20);
    }
    const created = await this.runtime.mail.createDraft({
      to,
      ...(cc.length > 0 ? { cc } : {}),
      ...(bcc.length > 0 ? { bcc } : {}),
      subject,
      textBody: text,
      from: identity.name ? `${identity.name} <${identity.email}>` : identity.email,
      ...(inReplyTo.length > 0 ? { inReplyTo } : {}),
      ...(references.length > 0 ? { references } : {}),
      ...(htmlIn ? { htmlBody: sanitizeEmailHtml(htmlIn, { allowRemote: true, collapseQuotes: false }).html } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    if (previous) await this.discardDraftCopy(previous).catch(() => undefined);
    else {
      this.runtime.store.insertAudit({
        actionId: null,
        toolName: 'inbox_draft',
        emailId: created.id,
        previousState: null,
        newState: { draft_id: created.id, subject, to },
        undoable: false,
        createdAt: this.now(),
      });
    }
    return { draftId: created.id, savedAt: new Date(this.now()).toISOString() };
  }

  /**
   * Remove an autosaved draft copy that a newer copy (or the sent message) replaced. Only an
   * email that is a draft and sits only in Drafts is removed; anything else is left alone.
   */
  private async discardDraftCopy(draftId: string): Promise<void> {
    const meta = (await this.metaFor([draftId])).get(draftId);
    const drafts = await this.roleMailbox('drafts');
    if (!meta || !drafts) return;
    if (!meta.keywords.includes('$draft') || meta.mailboxIds.length !== 1 || meta.mailboxIds[0] !== drafts.id) return;
    await this.runtime.mail.deleteEmail(draftId);
  }

  /** The owner discards a draft: it goes to Trash, like any other email. */
  async discardDraft(draftIdRaw: unknown): Promise<Record<string, unknown>> {
    const draftId = checkId(draftIdRaw, 'draft id');
    const meta = (await this.metaFor([draftId])).get(draftId);
    if (!meta || !meta.keywords.includes('$draft')) throw new InboxError(404, 'Draft not found');
    return this.act({ action: 'trash', emailIds: [draftId] }, { toolName: 'inbox_discard_draft' });
  }

  async openDraft(draftIdRaw: unknown): Promise<Record<string, unknown>> {
    const draftId = checkId(draftIdRaw, 'draft id');
    const e = (await this.fullEmails([draftId]))[0];
    if (!e || !keys(e.keywords).includes('$draft')) throw new InboxError(404, 'Draft not found');
    return {
      draftId,
      to: addr(e.to).map((a) => a.email),
      cc: addr(e.cc).map((a) => a.email),
      bcc: addr(e.bcc).map((a) => a.email),
      subject: typeof e.subject === 'string' ? e.subject : '',
      text: this.bodyText(e),
      attachments: this.attachmentsOf(e).map((a) => ({ blobId: a.blobId, name: a.name, type: a.type, size: a.size })),
    };
  }

  // ---------- contacts ----------

  async contacts(qRaw: unknown): Promise<Record<string, unknown>> {
    const q = typeof qRaw === 'string' ? qRaw.trim().slice(0, 100) : '';
    if (q.length < 1) return { matches: [] };
    const cached = this.contactCache.get(q.toLowerCase());
    if (cached && this.now() - cached.at < 60_000) return cached.value as Record<string, unknown>;
    const res = await this.runtime.mail.resolveContact(q);
    const value = { matches: res.matches.slice(0, 10) };
    this.contactCache.set(q.toLowerCase(), { at: this.now(), value });
    if (this.contactCache.size > 500) this.contactCache.delete(this.contactCache.keys().next().value as string);
    return value;
  }

  async person(emailRaw: unknown): Promise<Record<string, unknown>> {
    const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
    if (!isValidEmailAddress(email)) throw new InboxError(400, 'email is not a valid address');
    const both = { operator: 'OR', conditions: [{ from: email }, { to: email }] };
    const [threads, recent] = await Promise.all([
      this.call('Email/query', { filter: both, collapseThreads: true, limit: 1, calculateTotal: true }),
      this.call('Email/query', { filter: both, sort: [{ property: 'receivedAt', isAscending: false }], collapseThreads: true, limit: 5 }),
    ]);
    const ids: string[] = Array.isArray(recent.ids) ? recent.ids : [];
    const got = ids.length > 0 ? await this.call('Email/get', { ids, properties: ['id', 'threadId', 'subject', 'receivedAt', 'from'] }) : { list: [] };
    const list = ((Array.isArray(got.list) ? got.list : []) as JmapRecord[]).sort((a, b) => (Date.parse(b.receivedAt ?? '') || 0) - (Date.parse(a.receivedAt ?? '') || 0));
    let name: string | null = null;
    for (const e of list) {
      const f = addr(e.from).find((a) => a.email.toLowerCase() === email);
      if (f?.name) {
        name = f.name;
        break;
      }
    }
    let card: { name: string | null; emails: string[] } | null = null;
    try {
      const caps = await this.capabilities();
      if (caps.contacts) {
        const res = await this.runtime.mail.resolveContact(email);
        const hits = res.matches.filter((m) => m.source === 'contacts');
        const mine = hits.find((m) => m.email.toLowerCase() === email);
        if (mine) card = { name: mine.name, emails: hits.filter((m) => m.name === mine.name).map((m) => m.email) };
      }
    } catch {
      card = null;
    }
    return {
      email,
      name: card?.name ?? name,
      threads: typeof threads.total === 'number' ? threads.total : null,
      lastContact: list[0]?.receivedAt ?? null,
      recent: list.map((e) => ({ threadId: String(e.threadId ?? ''), subject: String(e.subject ?? ''), receivedAt: e.receivedAt ?? null })),
      card,
    };
  }

  // ---------- read status ----------

  /** Look for read receipts (MDNs) that answer messages sent with "request read receipt". */
  async scanReceipts(): Promise<number> {
    const waiting = this.store.listTracked(200).filter((t) => t.mdn && t.mdnAt === null);
    if (waiting.length === 0) return 0;
    const caps = await this.capabilities();
    if (!caps.mdn) return 0;
    const oldest = Math.min(...waiting.map((t) => t.createdAt));
    const q = await this.call('Email/query', {
      filter: { operator: 'AND', conditions: [{ header: ['Content-Type', 'disposition-notification'] }, { after: new Date(oldest - 86_400_000).toISOString() }] },
      sort: [{ property: 'receivedAt', isAscending: false }],
      limit: 100,
    });
    const ids: string[] = Array.isArray(q.ids) ? q.ids : [];
    if (ids.length === 0) return 0;
    const got = await this.call('Email/get', { ids, properties: ['id', 'blobId', 'receivedAt'] });
    const emails = (Array.isArray(got.list) ? got.list : []) as JmapRecord[];
    const blobIds = emails.map((e) => String(e.blobId)).filter(Boolean);
    if (blobIds.length === 0) return 0;
    const parsed = await this.call('MDN/parse', { blobIds }, [CORE, MAIL, MDN]);
    const map = (parsed.parsed ?? {}) as Record<string, JmapRecord>;
    let found = 0;
    for (const e of emails) {
      const mdn = map[String(e.blobId)];
      if (!mdn || typeof mdn.originalMessageId !== 'string') continue;
      const type = String(mdn.disposition?.type ?? '').toLowerCase();
      if (type !== 'displayed') continue;
      const at = Date.parse(e.receivedAt ?? '') || this.now();
      if (this.store.markMdn(stripAngle(mdn.originalMessageId), at)) found += 1;
    }
    return found;
  }

  async readStatus(): Promise<Record<string, unknown>> {
    try {
      await this.scanReceipts();
    } catch (err) {
      this.log(`inbox: read receipt scan failed: ${(err as Error).message}\n`);
    }
    const tracked = this.store.listTracked(100);
    return {
      readReceipts: this.config.inbox.readReceipts,
      tracking: this.config.inbox.tracking.enabled && this.config.inbox.tracking.publicBaseUrl !== null,
      messages: tracked.map((t) => {
        const send = this.runtime.store.getSend(t.sendId);
        return {
          sendId: t.sendId,
          subject: t.subject,
          to: t.toText,
          status: send?.status ?? 'unknown',
          sentAt: send?.sentAt ? new Date(send.sentAt).toISOString() : null,
          receiptRequested: t.mdn,
          readAt: t.mdnAt ? new Date(t.mdnAt).toISOString() : null,
          opens: t.token ? this.store.opensFor(t.token).map((x) => new Date(x).toISOString()) : [],
          tracked: t.token !== null,
        };
      }),
    };
  }

  recentOpens(): Record<string, unknown> {
    const byToken = new Map(this.store.listTracked(500).filter((t) => t.token).map((t) => [t.token as string, t]));
    return {
      opens: this.store
        .listOpens(100)
        .map((o) => ({ at: new Date(o.at).toISOString(), subject: byToken.get(o.token)?.subject ?? null, to: byToken.get(o.token)?.toText ?? null }))
        .filter((o) => o.subject !== null),
    };
  }

  /** Public pixel endpoint: records the open of a known token; reveals nothing either way. */
  recordOpen(token: string): void {
    if (!(this.config.inbox.tracking.enabled && this.config.inbox.tracking.publicBaseUrl)) return;
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return;
    this.store.recordOpen(token, this.now());
  }

  // ---------- snippets, colours, images ----------

  private snippetInput(input: Record<string, unknown>): { name: string; shortcut: string; subject: string; body: string } {
    const name = cleanString(input.name, 'name', 80).trim();
    const shortcut = cleanString(input.shortcut, 'shortcut', 30, { allowEmpty: true }).trim().toLowerCase();
    if (shortcut && !/^[a-z0-9-]+$/.test(shortcut)) throw new InboxError(400, 'shortcut may use only a-z, 0-9 and hyphens');
    const subject = cleanString(input.subject, 'subject', 200, { allowEmpty: true }).replace(/[\r\n]+/g, ' ');
    const body = cleanString(input.body, 'body', 20_000);
    return { name, shortcut, subject, body };
  }

  listSnippets(): Record<string, unknown> {
    return { snippets: this.store.listSnippets().map(snippetView) };
  }

  createSnippet(input: Record<string, unknown>): Record<string, unknown> {
    if (this.store.listSnippets().length >= 500) throw new InboxError(409, 'You have the maximum of 500 snippets');
    return { snippet: snippetView(this.store.insertSnippet(this.snippetInput(input), this.now())) };
  }

  updateSnippet(idRaw: unknown, input: Record<string, unknown>): Record<string, unknown> {
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) throw new InboxError(400, 'snippet id is not valid');
    const row = this.store.updateSnippet(id, this.snippetInput(input), this.now());
    if (!row) throw new InboxError(404, 'Snippet not found');
    return { snippet: snippetView(row) };
  }

  deleteSnippet(idRaw: unknown): Record<string, unknown> {
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) throw new InboxError(400, 'snippet id is not valid');
    if (!this.store.deleteSnippet(id)) throw new InboxError(404, 'Snippet not found');
    return { deleted: true };
  }

  setLabelColor(input: Record<string, unknown>): Record<string, unknown> {
    const keyword = cleanString(input.keyword, 'keyword', 200);
    if (!this.labels().some((l) => l.keyword === keyword)) throw new InboxError(404, 'There is no such label');
    const color = input.color === null || input.color === '' ? null : cleanString(input.color, 'color', 7);
    if (color !== null && !COLOR_RE.test(color)) throw new InboxError(400, 'color must look like #3366cc');
    this.store.setLabelColor(keyword, color);
    return { keyword, color };
  }

  setImages(input: Record<string, unknown>): Record<string, unknown> {
    const sender = cleanString(input.sender, 'sender', 254).trim().toLowerCase();
    if (!isValidEmailAddress(sender)) throw new InboxError(400, 'sender is not a valid address');
    if (input.allow === true) this.store.allowImagesFrom(sender, this.now());
    else this.store.disallowImagesFrom(sender);
    return { sender, allow: input.allow === true };
  }

  mutes(): Record<string, unknown> {
    return { mutes: this.store.listMutes() };
  }
}

function snippetView(s: SnippetRow): Record<string, unknown> {
  return { id: s.id, name: s.name, shortcut: s.shortcut, subject: s.subject, body: s.body, updatedAt: new Date(s.updatedAt).toISOString() };
}

function pointer(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}
