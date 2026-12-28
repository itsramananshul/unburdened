// A small in-process fake JMAP server (RFC 8620 / 8621 subset) for tests.
// It speaks real HTTP on 127.0.0.1 with a random port, supports Basic/Bearer auth,
// Mailbox/get|changes|set, Email/query|get|changes|set with JMAP patches (including
// JSON-pointer token escaping), Email/changes state tracking with
// cannotCalculateChanges, and EventSource push (SSE "state" events).
//
// Seeding and simulated user actions go through methods on FakeJmapServer.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';

export interface FakeServerOptions {
  username?: string;
  password?: string;
  /** When set, this bearer token is also accepted. */
  token?: string | null;
  accountId?: string;
  maxQueryLimit?: number;
}

export interface SeedAddress {
  name?: string;
  email: string;
}

export interface SeedEmailInput {
  mailboxId?: string;
  mailboxIds?: string[];
  keywords?: string[];
  from: string | SeedAddress;
  to?: (string | SeedAddress)[];
  cc?: (string | SeedAddress)[];
  subject: string;
  text?: string;
  receivedAt?: string;
  sentAt?: string;
  headers?: Record<string, string | string[]>;
  attachments?: { name: string; type?: string; size?: number }[];
  messageId?: string;
}

export interface FakeMailboxRecord {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
}

export interface FakeEmailRecord {
  id: string;
  blobId: string;
  threadId: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  size: number;
  receivedAt: string;
  sentAt: string;
  messageId: string[];
  from: SeedAddress[];
  to: SeedAddress[];
  cc: SeedAddress[];
  subject: string;
  text: string;
  preview: string;
  extraHeaders: Record<string, { name: string; values: string[] }>; // keyed by lowercase name
  attachments: { name: string; type: string; size: number }[];
}

class MethodError extends Error {
  type: string;
  description?: string;
  constructor(type: string, description?: string) {
    super(description ? `${type}: ${description}` : type);
    this.type = type;
    this.description = description;
  }
}

interface ChangeEntry {
  state: number;
  id: string;
  kind: 'created' | 'updated' | 'destroyed';
}

interface SseClient {
  res: ServerResponse;
  types: Set<string> | null;
  closeAfterState: boolean;
  pingTimer: NodeJS.Timeout | null;
}

export interface RequestLogEntry {
  method: string;
  path: string;
  auth: 'basic' | 'bearer' | null;
}

const BASIC_AUTH = 'basic';
const BEARER_AUTH = 'bearer';

const SUPPORTED_EMAIL_PROPS = new Set([
  'id',
  'blobId',
  'threadId',
  'mailboxIds',
  'keywords',
  'size',
  'receivedAt',
  'sentAt',
  'messageId',
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'preview',
  'textBody',
  'htmlBody',
  'bodyValues',
  'attachments',
  'hasAttachment',
  'headers',
]);

// RFC 8621 keywords: no control chars/space and none of ( ) { ] % * " \
// eslint-disable-next-line no-control-regex
const KEYWORD_FORBIDDEN_RE = /[\u0000-\u0020()\]{%*"\\\u007f]/;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function toAddressList(v: string | SeedAddress | (string | SeedAddress)[] | undefined): SeedAddress[] {
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((a) => (typeof a === 'string' ? { email: a } : { ...a }));
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/** Decode one JMAP patch path token (RFC 6901 unescaping as used by JMAP patches). */
function decodePatchToken(token: string): string | null {
  let out = '';
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === '~') {
      const next = token[i + 1];
      if (next === '0') out += '~';
      else if (next === '1') out += '/';
      else return null;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

export class FakeJmapServer {
  readonly username: string;
  readonly password: string;
  readonly token: string | null;
  readonly accountId: string;
  baseUrl = '';
  inboxId = '';
  archiveId = '';
  trashId = '';

  emails = new Map<string, FakeEmailRecord>();
  mailboxes = new Map<string, FakeMailboxRecord>();

  /** Number of mutating JMAP calls received (Email/set, Mailbox/set). */
  mutatingCalls = 0;
  requests: RequestLogEntry[] = [];

  private server: Server | null = null;
  private emailCounter = 0;
  private mailboxCounter = 0;
  private threadCounter = 0;
  private emailStateNum = 0;
  private mailboxStateNum = 0;
  private emailLog: ChangeEntry[] = [];
  private mailboxLog: ChangeEntry[] = [];
  private oldestEmailValidSince = 0;
  private oldestMailboxValidSince = 0;
  private sseClients = new Set<SseClient>();
  private sseWaiters: { count: number; resolve: () => void }[] = [];
  private maxQueryLimit: number;

  constructor(opts: FakeServerOptions = {}) {
    this.username = opts.username ?? 'tester@example.test';
    this.password = opts.password ?? 'test-pass';
    this.token = opts.token ?? null;
    this.accountId = opts.accountId ?? 'acc1';
    this.maxQueryLimit = opts.maxQueryLimit ?? 50;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        try {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'fake server internal error' }));
        } catch {
          /* ignore */
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    this.inboxId = this.addMailbox('Inbox', null, 'inbox');
    this.archiveId = this.addMailbox('Archive', null, 'archive');
    this.trashId = this.addMailbox('Trash', null, 'trash');
  }

  async stop(): Promise<void> {
    for (const c of this.sseClients) {
      if (c.pingTimer) clearInterval(c.pingTimer);
      try {
        c.res.end();
      } catch {
        /* ignore */
      }
    }
    this.sseClients.clear();
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // ---------- seeding / simulation helpers ----------

  addMailbox(name: string, parentId: string | null = null, role: string | null = null): string {
    const id = `mb${++this.mailboxCounter}`;
    this.mailboxes.set(id, { id, name, parentId, role, sortOrder: this.mailboxCounter });
    this.bumpMailboxState('created', id);
    return id;
  }

  addEmail(input: SeedEmailInput): string {
    const id = `M${++this.emailCounter}`;
    const mailboxIds: Record<string, true> = {};
    for (const mb of input.mailboxIds ?? [input.mailboxId ?? this.inboxId]) {
      if (!this.mailboxes.has(mb)) throw new Error(`seed: unknown mailbox ${mb}`);
      mailboxIds[mb] = true;
    }
    if (Object.keys(mailboxIds).length === 0) throw new Error('seed: email needs a mailbox');
    const keywords: Record<string, true> = {};
    for (const k of input.keywords ?? []) keywords[k] = true;
    const text = input.text ?? '';
    const receivedAt = input.receivedAt ?? new Date(Date.UTC(2026, 0, 1) + this.emailCounter * 60_000).toISOString();
    const extraHeaders: FakeEmailRecord['extraHeaders'] = {};
    for (const [name, val] of Object.entries(input.headers ?? {})) {
      extraHeaders[name.toLowerCase()] = { name, values: Array.isArray(val) ? [...val] : [val] };
    }
    const rec: FakeEmailRecord = {
      id,
      blobId: `blob-${id}-1`,
      threadId: `T${++this.threadCounter}`,
      mailboxIds,
      keywords,
      size: 200 + Buffer.byteLength(text, 'utf8') + Buffer.byteLength(input.subject, 'utf8'),
      receivedAt,
      sentAt: input.sentAt ?? receivedAt,
      messageId: [input.messageId ?? `<${id.toLowerCase()}@example.test>`],
      from: toAddressList(input.from),
      to: toAddressList(input.to ?? [this.username]),
      cc: toAddressList(input.cc),
      subject: input.subject,
      text,
      preview: previewOf(text),
      extraHeaders,
      attachments: (input.attachments ?? []).map((a) => ({ name: a.name, type: a.type ?? 'application/octet-stream', size: a.size ?? 1000 })),
    };
    this.emails.set(id, rec);
    this.bumpEmailState('created', id);
    return id;
  }

  /** Simulates a user/Mailspring/other-client change to keywords; bumps state and notifies push. */
  setKeywords(id: string, keywords: string[]): void {
    const rec = this.requireEmail(id);
    const next: Record<string, true> = {};
    for (const k of keywords) next[k] = true;
    rec.keywords = next;
    this.bumpEmailState('updated', id);
  }

  /** Simulates a user/Mailspring change to mailbox membership; bumps state and notifies push. */
  setMailboxes(id: string, mailboxIds: string[]): void {
    const rec = this.requireEmail(id);
    for (const mb of mailboxIds) {
      if (!this.mailboxes.has(mb)) throw new Error(`setMailboxes: unknown mailbox ${mb}`);
    }
    if (mailboxIds.length === 0) throw new Error('setMailboxes: an email must stay in at least one mailbox');
    const next: Record<string, true> = {};
    for (const mb of mailboxIds) next[mb] = true;
    rec.mailboxIds = next;
    this.bumpEmailState('updated', id);
  }

  /** Simulates an incoming updated message (new content): new blobId, new state, push notification. */
  replaceEmailContent(id: string, patch: { subject?: string; text?: string; from?: string | SeedAddress; receivedAt?: string; headers?: Record<string, string | string[]> }): void {
    const rec = this.requireEmail(id);
    if (patch.subject !== undefined) rec.subject = patch.subject;
    if (patch.text !== undefined) {
      rec.text = patch.text;
      rec.preview = previewOf(patch.text);
    }
    if (patch.from !== undefined) rec.from = toAddressList(patch.from);
    if (patch.receivedAt !== undefined) rec.receivedAt = patch.receivedAt;
    if (patch.headers !== undefined) {
      for (const [name, val] of Object.entries(patch.headers)) {
        rec.extraHeaders[name.toLowerCase()] = { name, values: Array.isArray(val) ? [...val] : [val] };
      }
    }
    const gen = Number(rec.blobId.split('-').pop() ?? '1') + 1;
    rec.blobId = `blob-${rec.id}-${gen}`;
    rec.size = 200 + Buffer.byteLength(rec.text, 'utf8') + Buffer.byteLength(rec.subject, 'utf8');
    this.bumpEmailState('updated', id);
  }

  removeEmail(id: string): void {
    this.requireEmail(id);
    this.emails.delete(id);
    this.bumpEmailState('destroyed', id);
  }

  /** Change an email without bumping state or pushing (simulates a missed change). */
  mutateEmailSilently(id: string, mutator: (rec: FakeEmailRecord) => void): void {
    mutator(this.requireEmail(id));
  }

  /**
   * Forget change-log details for states <= state: Email/changes with sinceState < state
   * then fails with cannotCalculateChanges (used to test the full-resync fallback).
   */
  trimEmailChangesBefore(state: number): void {
    this.oldestEmailValidSince = Math.max(this.oldestEmailValidSince, state);
    this.emailLog = this.emailLog.filter((e) => e.state > state);
  }

  trimMailboxChangesBefore(state: number): void {
    this.oldestMailboxValidSince = Math.max(this.oldestMailboxValidSince, state);
    this.mailboxLog = this.mailboxLog.filter((e) => e.state > state);
  }

  get emailState(): string {
    return String(this.emailStateNum);
  }

  get mailboxState(): string {
    return String(this.mailboxStateNum);
  }

  resetMutatingCalls(): void {
    this.mutatingCalls = 0;
  }

  sseClientCount(): number {
    return this.sseClients.size;
  }

  waitForSseClients(count: number, timeoutMs = 3000): Promise<void> {
    if (this.sseClients.size >= count) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${count} SSE client(s); have ${this.sseClients.size}`)), timeoutMs);
      this.sseWaiters.push({
        count,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
  }

  /** Drop all open push streams without stopping the server (tests reconnect/backoff). */
  dropSseConnections(): void {
    for (const c of [...this.sseClients]) {
      if (c.pingTimer) clearInterval(c.pingTimer);
      this.sseClients.delete(c);
      try {
        c.res.end();
      } catch {
        /* ignore */
      }
    }
  }

  snapshot(id: string): { keywords: string[]; mailboxIds: string[]; subject: string } {
    const rec = this.requireEmail(id);
    return {
      keywords: Object.keys(rec.keywords).sort(),
      mailboxIds: Object.keys(rec.mailboxIds).sort(),
      subject: rec.subject,
    };
  }

  mailboxChildren(parentId: string | null): FakeMailboxRecord[] {
    return [...this.mailboxes.values()].filter((m) => m.parentId === parentId);
  }

  /** Find a mailbox by path of names starting at root, e.g. ["AI", "Career", "Interviews"]. */
  findMailboxByPath(path: string[]): FakeMailboxRecord | null {
    let parentId: string | null = null;
    let found: FakeMailboxRecord | null = null;
    for (const name of path) {
      found = this.mailboxChildren(parentId).find((m) => m.name === name) ?? null;
      if (!found) return null;
      parentId = found.id;
    }
    return found;
  }

  private requireEmail(id: string): FakeEmailRecord {
    const rec = this.emails.get(id);
    if (!rec) throw new Error(`fake server: unknown email ${id}`);
    return rec;
  }

  private bumpEmailState(kind: ChangeEntry['kind'], id: string): void {
    this.emailStateNum++;
    this.emailLog.push({ state: this.emailStateNum, id, kind });
    this.notifyState(['Email']);
  }

  private bumpMailboxState(kind: ChangeEntry['kind'], id: string): void {
    this.mailboxStateNum++;
    this.mailboxLog.push({ state: this.mailboxStateNum, id, kind });
    this.notifyState(['Mailbox']);
  }

  private notifyState(types: ('Email' | 'Mailbox')[]): void {
    for (const client of [...this.sseClients]) {
      const changed: Record<string, string> = {};
      for (const t of types) {
        if (!client.types || client.types.has(t)) changed[t] = t === 'Email' ? String(this.emailStateNum) : String(this.mailboxStateNum);
      }
      if (Object.keys(changed).length === 0) continue;
      const payload = JSON.stringify({ '@type': 'StateChange', changed: { [this.accountId]: changed } });
      try {
        client.res.write(`event: state\ndata: ${payload}\n\n`);
      } catch {
        /* close handler removes it */
      }
      if (client.closeAfterState) {
        if (client.pingTimer) clearInterval(client.pingTimer);
        this.sseClients.delete(client);
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ---------- HTTP ----------

  private checkAuth(req: IncomingMessage): 'basic' | 'bearer' | null {
    const header = req.headers.authorization;
    if (!header || typeof header !== 'string') return null;
    const sp = header.indexOf(' ');
    if (sp < 0) return null;
    const scheme = header.slice(0, sp).toLowerCase();
    const value = header.slice(sp + 1);
    if (scheme === 'basic') {
      const decoded = Buffer.from(value, 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx < 0) return null;
      const user = decoded.slice(0, idx);
      const pass = decoded.slice(idx + 1);
      return safeEqual(user, this.username) && safeEqual(pass, this.password) ? 'basic' : null;
    }
    if (scheme === 'bearer') {
      if (this.token && safeEqual(value, this.token)) return 'bearer';
      return null;
    }
    return null;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > 10 * 1024 * 1024) throw new MethodError('invalidArguments', 'request too large');
      chunks.push(b);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), ...extraHeaders });
    res.end(text);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const auth = this.checkAuth(req);
    this.requests.push({ method: req.method ?? '', path: pathname, auth });
    if (!auth) {
      await this.readBody(req).catch(() => undefined);
      this.sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="jmap"' });
      return;
    }
    if (req.method === 'GET' && (pathname === '/.well-known/jmap' || pathname === '/jmap/session')) {
      this.sendJson(res, 200, this.sessionJson());
      return;
    }
    if (req.method === 'GET' && (pathname === '/jmap/eventsource/' || pathname === '/jmap/eventsource' || pathname === '/jmap/eventsource/ws')) {
      this.handleEventSource(url, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/jmap/api') {
      const raw = await this.readBody(req);
      let body: any;
      try {
        body = JSON.parse(raw);
      } catch {
        this.sendJson(res, 400, { type: 'urn:ietf:params:jmap:error:notJSON' });
        return;
      }
      if (!body || !Array.isArray(body.methodCalls)) {
        this.sendJson(res, 400, { type: 'urn:ietf:params:jmap:error:notRequest' });
        return;
      }
      const methodResponses = body.methodCalls.map((call: unknown) => {
        if (!Array.isArray(call) || call.length !== 3) {
          return ['error', { type: 'invalidArguments' }, '0'];
        }
        const [name, args, callId] = call as [unknown, unknown, unknown];
        try {
          const result = this.dispatch(String(name), (args ?? {}) as Record<string, any>);
          return [String(name), result, String(callId)];
        } catch (err) {
          if (err instanceof MethodError) {
            return ['error', { type: err.type, ...(err.description ? { description: err.description } : {}) }, String(callId)];
          }
          return ['error', { type: 'serverFail' }, String(callId)];
        }
      });
      this.sendJson(res, 200, { methodResponses, sessionState: '1' });
      return;
    }
    await this.readBody(req).catch(() => undefined);
    this.sendJson(res, 404, { error: 'not found' });
  }

  private sessionJson(): Record<string, unknown> {
    return {
      capabilities: {
        'urn:ietf:params:jmap:core': {
          maxSizeUpload: 50_000_000,
          maxConcurrentUpload: 4,
          maxSizeRequest: 10_000_000,
          maxConcurrentRequests: 4,
          maxCallsInRequest: 64,
          maxObjectsInGet: 500,
          maxObjectsInSet: 500,
          collationAlgorithms: [],
        },
        'urn:ietf:params:jmap:mail': {},
      },
      accounts: {
        [this.accountId]: {
          name: this.username,
          isPersonal: true,
          isReadOnly: false,
          accountCapabilities: { 'urn:ietf:params:jmap:mail': {}, 'urn:ietf:params:jmap:core': {} },
        },
      },
      primaryAccounts: { 'urn:ietf:params:jmap:mail': this.accountId, 'urn:ietf:params:jmap:core': this.accountId },
      username: this.username,
      apiUrl: `${this.baseUrl}/jmap/api`,
      downloadUrl: `${this.baseUrl}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
      uploadUrl: `${this.baseUrl}/jmap/upload/{accountId}/`,
      eventSourceUrl: `${this.baseUrl}/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}`,
      state: '1',
    };
  }

  private handleEventSource(url: URL, res: ServerResponse): void {
    const typesParam = url.searchParams.get('types');
    let types: Set<string> | null = null;
    if (typesParam && typesParam !== '*') {
      const list = typesParam
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== '*');
      if (list.length > 0) types = new Set(list);
    }
    const closeAfterState = url.searchParams.get('closeafter') === 'state';
    const ping = Number(url.searchParams.get('ping') ?? '0');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    const client: SseClient = { res, types, closeAfterState, pingTimer: null };
    if (Number.isFinite(ping) && ping > 0) {
      client.pingTimer = setInterval(() => {
        try {
          res.write('event: ping\ndata: {}\n\n');
        } catch {
          /* ignore */
        }
      }, Math.max(10, ping * 1000));
      client.pingTimer.unref?.();
    }
    this.sseClients.add(client);
    res.on('close', () => {
      if (client.pingTimer) clearInterval(client.pingTimer);
      this.sseClients.delete(client);
      for (const w of [...this.sseWaiters]) {
        if (this.sseClients.size >= w.count) {
          this.sseWaiters.splice(this.sseWaiters.indexOf(w), 1);
          w.resolve();
        }
      }
    });
    for (const w of [...this.sseWaiters]) {
      if (this.sseClients.size >= w.count) {
        this.sseWaiters.splice(this.sseWaiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }

  // ---------- JMAP methods ----------

  private requireAccount(args: Record<string, any>): void {
    if (args.accountId !== this.accountId) throw new MethodError('accountNotFound', 'unknown accountId');
  }

  private dispatch(method: string, args: Record<string, any>): Record<string, any> {
    switch (method) {
      case 'Core/echo':
        return args;
      case 'Mailbox/get':
        return this.mailboxGet(args);
      case 'Mailbox/changes':
        return this.changes('Mailbox', args);
      case 'Mailbox/set':
        return this.mailboxSet(args);
      case 'Email/query':
        return this.emailQuery(args);
      case 'Email/get':
        return this.emailGet(args);
      case 'Email/changes':
        return this.changes('Email', args);
      case 'Email/set':
        return this.emailSet(args);
      default:
        throw new MethodError('unknownMethod', `fake server does not implement ${method}`);
    }
  }

  private mailboxJmap(m: FakeMailboxRecord): Record<string, unknown> {
    let total = 0;
    let unread = 0;
    for (const e of this.emails.values()) {
      if (e.mailboxIds[m.id]) {
        total++;
        if (!e.keywords.$seen) unread++;
      }
    }
    return {
      id: m.id,
      name: m.name,
      parentId: m.parentId,
      role: m.role,
      sortOrder: m.sortOrder,
      totalEmails: total,
      unreadEmails: unread,
      isSubscribed: true,
    };
  }

  private mailboxGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    const ids: string[] | null = Array.isArray(args.ids) ? (args.ids as string[]) : null;
    const list: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    if (ids === null) {
      for (const m of this.mailboxes.values()) list.push(this.mailboxJmap(m));
    } else {
      for (const id of ids) {
        const m = this.mailboxes.get(id);
        if (m) list.push(this.mailboxJmap(m));
        else notFound.push(id);
      }
    }
    list.sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0));
    return { accountId: this.accountId, state: String(this.mailboxStateNum), list, notFound };
  }

  private mailboxSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    if (args.destroy !== undefined) {
      throw new MethodError('forbidden', 'fake server refuses to destroy mailboxes');
    }
    if (args.update !== undefined) {
      throw new MethodError('unsupported', 'fake server does not support Mailbox/set update');
    }
    const oldState = String(this.mailboxStateNum);
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    if (args.create !== undefined) {
      if (typeof args.create !== 'object' || args.create === null || Array.isArray(args.create)) {
        throw new MethodError('invalidArguments', 'create must be an object');
      }
      for (const [clientId, spec] of Object.entries(args.create as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'create value must be an object' };
          continue;
        }
        const name = spec.name;
        if (typeof name !== 'string' || name.length === 0 || name !== name.trim() || /[\/\\\u0000-\u001f\u007f]/.test(name) || name === '.' || name === '..') {
          notCreated[clientId] = { type: 'invalidProperties', description: 'invalid mailbox name' };
          continue;
        }
        const parentId = spec.parentId ?? null;
        if (parentId !== null && !this.mailboxes.has(parentId)) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'parentId does not exist' };
          continue;
        }
        const clash = this.mailboxChildren(parentId).find((m) => m.name.toLowerCase() === name.toLowerCase());
        if (clash) {
          notCreated[clientId] = { type: 'invalidProperties', description: `mailbox "${name}" already exists under this parent` };
          continue;
        }
        const id = `mb${++this.mailboxCounter}`;
        const rec: FakeMailboxRecord = { id, name, parentId, role: null, sortOrder: this.mailboxCounter };
        this.mailboxes.set(id, rec);
        this.mailboxLog.push({ state: ++this.mailboxStateNum, id, kind: 'created' });
        created[clientId] = { id, name, parentId, role: null };
      }
      if (Object.keys(created).length > 0) this.notifyState(['Mailbox']);
    }
    return {
      accountId: this.accountId,
      oldState,
      newState: String(this.mailboxStateNum),
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
    };
  }

  private computeChanges(kind: 'Email' | 'Mailbox', args: Record<string, any>): Record<string, any> {
    const current = kind === 'Email' ? this.emailStateNum : this.mailboxStateNum;
    const oldest = kind === 'Email' ? this.oldestEmailValidSince : this.oldestMailboxValidSince;
    const log = kind === 'Email' ? this.emailLog : this.mailboxLog;
    const sinceState = args.sinceState;
    if (typeof sinceState !== 'string' || !/^\d+$/.test(sinceState)) {
      throw new MethodError('cannotCalculateChanges');
    }
    const since = Number(sinceState);
    if (since > current || since < oldest) {
      throw new MethodError('cannotCalculateChanges');
    }
    let maxChanges: number | undefined;
    if (args.maxChanges !== undefined) {
      if (typeof args.maxChanges !== 'number' || !Number.isInteger(args.maxChanges) || args.maxChanges <= 0) {
        throw new MethodError('invalidArguments', 'maxChanges must be a positive integer');
      }
      maxChanges = args.maxChanges;
    }
    const status = new Map<string, 'created' | 'updated' | 'destroyed'>();
    const order: string[] = [];
    let newState = since;
    let hasMoreChanges = false;
    for (const entry of log) {
      if (entry.state <= since) continue;
      const prev = status.get(entry.id);
      if (prev === undefined) {
        if (maxChanges !== undefined && order.length >= maxChanges) {
          hasMoreChanges = true;
          break;
        }
        order.push(entry.id);
      }
      let next: 'created' | 'updated' | 'destroyed';
      if (entry.kind === 'created') next = 'created';
      else if (entry.kind === 'destroyed') next = 'destroyed';
      else next = prev === 'created' ? 'created' : 'updated';
      status.set(entry.id, next);
      newState = entry.state;
    }
    const created: string[] = [];
    const updated: string[] = [];
    const destroyed: string[] = [];
    for (const id of order) {
      const s = status.get(id);
      if (s === 'created') created.push(id);
      else if (s === 'destroyed') destroyed.push(id);
      else updated.push(id);
    }
    return {
      accountId: this.accountId,
      oldState: sinceState,
      newState: String(newState),
      hasMoreChanges,
      created,
      updated,
      destroyed,
    };
  }

  private changes(kind: 'Email' | 'Mailbox', args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    return this.computeChanges(kind, args);
  }

  private emailQuery(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    let list = [...this.emails.values()];
    const filter = args.filter;
    if (filter !== undefined) {
      if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) throw new MethodError('invalidArguments', 'filter must be an object');
      for (const key of Object.keys(filter)) {
        if (key === 'after') {
          const after = filter.after;
          if (typeof after !== 'string' || Number.isNaN(Date.parse(after))) throw new MethodError('invalidArguments', 'filter.after must be a date');
          const cutoff = Date.parse(after);
          list = list.filter((e) => Date.parse(e.receivedAt) > cutoff);
        } else {
          throw new MethodError('unsupportedFilter', `fake server does not support filter.${key}`);
        }
      }
    }
    let sortProp = 'receivedAt';
    let ascending = false;
    if (args.sort !== undefined) {
      if (!Array.isArray(args.sort) || args.sort.length === 0) throw new MethodError('invalidArguments', 'sort must be a non-empty array');
      const s = args.sort[0];
      if (!s || typeof s !== 'object') throw new MethodError('invalidArguments', 'bad sort');
      if (s.property !== 'receivedAt') throw new MethodError('unsupportedSort', `fake server does not sort by ${String(s.property)}`);
      sortProp = s.property;
      ascending = s.isAscending === true;
    }
    list.sort((a, b) => {
      const ta = Date.parse(sortProp === 'receivedAt' ? a.receivedAt : a.id);
      const tb = Date.parse(sortProp === 'receivedAt' ? b.receivedAt : b.id);
      if (ta !== tb) return ascending ? ta - tb : tb - ta;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const position = args.position === undefined ? 0 : args.position;
    if (!Number.isInteger(position) || position < 0) throw new MethodError('invalidArguments', 'position must be a non-negative integer');
    let requestedLimit: number | undefined;
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit <= 0) throw new MethodError('invalidArguments', 'limit must be a positive integer');
      requestedLimit = args.limit;
    }
    const effLimit = Math.min(requestedLimit ?? this.maxQueryLimit, this.maxQueryLimit);
    const page = list.slice(position, position + effLimit);
    const result: Record<string, any> = {
      accountId: this.accountId,
      queryState: `q${this.emailStateNum}`,
      canCalculateChanges: false,
      position,
      ids: page.map((e) => e.id),
      limit: effLimit,
    };
    if (args.calculateTotal === true) result.total = list.length;
    return result;
  }

  private headerNames(rec: FakeEmailRecord): string[] {
    const names = ['From', 'To', 'Subject', 'Date', 'Message-ID'];
    if (rec.cc.length > 0) names.push('Cc');
    for (const h of Object.values(rec.extraHeaders)) names.push(h.name);
    return names;
  }

  private headerValues(rec: FakeEmailRecord, name: string): string[] {
    const lower = name.toLowerCase();
    const fmt = (a: SeedAddress) => (a.name ? `${a.name} <${a.email}>` : a.email);
    switch (lower) {
      case 'from':
        return [rec.from.map(fmt).join(', ')];
      case 'to':
        return [rec.to.map(fmt).join(', ')];
      case 'cc':
        return rec.cc.length > 0 ? [rec.cc.map(fmt).join(', ')] : [];
      case 'subject':
        return [rec.subject];
      case 'date':
        return [new Date(rec.sentAt).toUTCString()];
      case 'message-id':
        return [rec.messageId.join(', ')];
      default:
        return rec.extraHeaders[lower]?.values ?? [];
    }
  }

  private emailToJmap(rec: FakeEmailRecord, properties: string[] | undefined): Record<string, unknown> {
    const all = properties === undefined;
    const props = properties ?? [];
    const want = (p: string) => all || props.includes(p);
    const out: Record<string, unknown> = { id: rec.id };
    if (want('blobId')) out.blobId = rec.blobId;
    if (want('threadId')) out.threadId = rec.threadId;
    if (want('mailboxIds')) out.mailboxIds = { ...rec.mailboxIds };
    if (want('keywords')) out.keywords = { ...rec.keywords };
    if (want('size')) out.size = rec.size;
    if (want('receivedAt')) out.receivedAt = rec.receivedAt;
    if (want('sentAt')) out.sentAt = rec.sentAt;
    if (want('messageId')) out.messageId = [...rec.messageId];
    if (want('from')) out.from = rec.from.map((a) => ({ ...a }));
    if (want('to')) out.to = rec.to.map((a) => ({ ...a }));
    if (want('cc')) out.cc = rec.cc.map((a) => ({ ...a }));
    if (want('bcc')) out.bcc = [];
    if (want('subject')) out.subject = rec.subject;
    if (want('preview')) out.preview = rec.preview;
    if (want('hasAttachment')) out.hasAttachment = rec.attachments.length > 0;
    if (want('attachments')) {
      out.attachments = rec.attachments.map((a, i) => ({
        partId: String(i + 2),
        blobId: `att-${rec.id}-${i}`,
        name: a.name,
        type: a.type,
        size: a.size,
        disposition: 'attachment',
      }));
    }
    if (want('textBody')) {
      out.textBody = [{ partId: '1', blobId: rec.blobId, size: Buffer.byteLength(rec.text, 'utf8'), type: 'text/plain', charset: 'utf-8', disposition: null, name: null }];
    }
    if (want('htmlBody')) out.htmlBody = [];
    if (want('bodyValues')) out.bodyValues = { '1': { value: rec.text, isEncodingProblem: false, isTruncated: false } };
    if (want('headers')) out.headers = this.headerNames(rec);
    for (const prop of props) {
      if (SUPPORTED_EMAIL_PROPS.has(prop)) continue;
      const m = /^header:(.+):(asRaw|asText|asMessageIds|asURLs|asDate|asAddresses|all)$/.exec(prop);
      if (!m) throw new MethodError('invalidArguments', `unsupported Email property "${prop}"`);
      const raw = this.headerValues(rec, m[1]);
      if (raw.length === 0) continue;
      const form = m[2];
      if (form === 'asText' || form === 'asRaw') out[prop] = raw.join(', ');
      else if (form === 'asMessageIds') out[prop] = raw.join(',').split(',').map((s) => s.trim()).filter(Boolean);
      else out[prop] = raw;
    }
    return out;
  }

  private emailGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    let ids: string[];
    if (args.ids === undefined || args.ids === null) {
      ids = [...this.emails.keys()];
    } else if (Array.isArray(args.ids)) {
      ids = args.ids as string[];
    } else {
      throw new MethodError('invalidArguments', 'ids must be an array or null');
    }
    let properties: string[] | undefined;
    if (args.properties !== undefined) {
      if (!Array.isArray(args.properties)) throw new MethodError('invalidArguments', 'properties must be an array');
      properties = args.properties as string[];
    }
    const list: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const rec = this.emails.get(id);
      if (!rec) {
        notFound.push(id);
        continue;
      }
      list.push(this.emailToJmap(rec, properties));
    }
    return { accountId: this.accountId, state: String(this.emailStateNum), list, notFound };
  }

  private emailSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    if (args.create !== undefined || args.destroy !== undefined) {
      throw new MethodError('forbidden', 'fake server only supports Email/set update patches');
    }
    if (args.update === undefined || typeof args.update !== 'object' || args.update === null || Array.isArray(args.update)) {
      throw new MethodError('invalidArguments', 'update must be an object');
    }
    const oldState = String(this.emailStateNum);
    const updated: Record<string, null> = {};
    const notUpdated: Record<string, { type: string; description?: string }> = {};
    for (const [id, patch] of Object.entries(args.update as Record<string, unknown>)) {
      const rec = this.emails.get(id);
      if (!rec) {
        notUpdated[id] = { type: 'notFound', description: 'email not found' };
        continue;
      }
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        notUpdated[id] = { type: 'invalidPatch', description: 'patch must be an object' };
        continue;
      }
      const res = this.applyEmailPatch(rec, patch as Record<string, unknown>);
      if (res.error) {
        notUpdated[id] = res.error;
        continue;
      }
      updated[id] = null;
      if (res.changed) this.bumpEmailState('updated', id);
    }
    return {
      accountId: this.accountId,
      oldState,
      newState: String(this.emailStateNum),
      ...(Object.keys(updated).length > 0 ? { updated } : {}),
      ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
    };
  }

  private applyEmailPatch(rec: FakeEmailRecord, patch: Record<string, unknown>): { changed: boolean; error?: undefined } | { changed?: undefined; error: { type: string; description?: string } } {
    const keywords: Record<string, true> = { ...rec.keywords };
    const mailboxIds: Record<string, true> = { ...rec.mailboxIds };
    for (const [path, value] of Object.entries(patch)) {
      const parts = path.split('/');
      if (parts.length !== 2) {
        return { error: { type: 'invalidPatch', description: `unsupported patch path "${path}"` } };
      }
      const [container, rawToken] = parts;
      const token = decodePatchToken(rawToken);
      if (token === null || token.length === 0) {
        return { error: { type: 'invalidPatch', description: `invalid patch token in "${path}"` } };
      }
      if (value !== true && value !== null) {
        return { error: { type: 'invalidPatch', description: 'patch value must be true or null' } };
      }
      if (container === 'keywords') {
        if (token.length > 128 || KEYWORD_FORBIDDEN_RE.test(token)) {
          return { error: { type: 'invalidProperties', description: `invalid keyword "${token}"` } };
        }
        if (value === true) keywords[token] = true;
        else delete keywords[token];
      } else if (container === 'mailboxIds') {
        if (value === true) {
          if (!this.mailboxes.has(token)) {
            return { error: { type: 'invalidProperties', description: `mailbox ${token} does not exist` } };
          }
          mailboxIds[token] = true;
        } else {
          delete mailboxIds[token];
        }
      } else {
        return { error: { type: 'invalidPatch', description: `unsupported patch path "${path}"` } };
      }
    }
    if (Object.keys(mailboxIds).length === 0) {
      return { error: { type: 'invalidProperties', description: 'an email must belong to at least one mailbox' } };
    }
    const changed = !sameSet(Object.keys(keywords), Object.keys(rec.keywords)) || !sameSet(Object.keys(mailboxIds), Object.keys(rec.mailboxIds));
    rec.keywords = keywords;
    rec.mailboxIds = mailboxIds;
    return { changed };
  }
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sb = new Set(b);
  return a.every((x) => sb.has(x));
}
