// A fake JMAP server for the agent-layer tests. It is independent of
// test/helpers/fake-jmap-server.ts (which is owned by the worker tests and left untouched).
//
// Speaks real HTTP on 127.0.0.1 with a random port and implements the JMAP subset the agent
// layer uses: session discovery, Mailbox/get|set (create, update, destroy), Email/query|get|
// set|import, Thread/get, Identity/get, EmailSubmission/set (with RFC 4865 sendAt when
// FUTURERELEASE is enabled), Contact/query|get, Calendar/get, CalendarEvent/query|get|set|parse
// (JSCalendar events) and Principal/query|get|getAvailability.
// Capabilities (submission, FUTURERELEASE, contacts, calendars, parse, principals,
// availability) can be switched off to test
// the "not supported" paths. Nothing here talks to a real server.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { type BodyFetch, bodyFetchFrom, bodyValue } from './jmap-body-values.ts';

// RFC 8621 4.1.2 header fields that may not be fetched in the Text form.
const RAW_ONLY_HEADER_FIELDS = new Set(['from', 'sender', 'reply-to', 'to', 'cc', 'bcc', 'resent-from', 'resent-sender', 'resent-reply-to', 'resent-to', 'resent-cc', 'resent-bcc', 'date', 'resent-date', 'message-id', 'in-reply-to', 'references', 'resent-message-id', 'list-help', 'list-unsubscribe', 'list-subscribe', 'list-post', 'list-owner', 'list-archive']);

export interface FakeAddress {
  name?: string;
  email: string;
}

export type FakeAddressInput = string | FakeAddress;

export interface AgentFakeEmailInput {
  mailboxId?: string;
  mailboxIds?: string[];
  keywords?: string[];
  from?: FakeAddressInput;
  to?: FakeAddressInput[];
  cc?: FakeAddressInput[];
  bcc?: FakeAddressInput[];
  subject: string;
  text?: string;
  receivedAt?: string;
  sentAt?: string;
  messageId?: string;
  threadId?: string;
  inReplyTo?: string[];
  references?: string[];
  headers?: Record<string, string | string[]>;
  attachments?: { name: string; type?: string; size?: number; content?: string; cid?: string }[];
  /** HTML body, served as a text/html part next to the text part. */
  html?: string;
  /** Makes this email a read receipt (MDN) answering the given Message-ID, for MDN/parse. */
  mdnFor?: { originalMessageId: string; disposition?: string };
}

export interface AgentFakeMailbox {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number;
}

export interface AgentFakeEmailRecord {
  id: string;
  blobId: string;
  threadId: string;
  mailboxIds: Record<string, true>;
  keywords: Record<string, true>;
  size: number;
  receivedAt: string;
  sentAt: string;
  messageId: string[];
  from: FakeAddress[];
  to: FakeAddress[];
  cc: FakeAddress[];
  bcc: FakeAddress[];
  subject: string;
  text: string;
  preview: string;
  extraHeaders: Record<string, { name: string; values: string[] }>;
  attachments: { name: string; type: string; size: number; blobId?: string; content?: string; cid?: string | null }[];
  inReplyTo: string[];
  references: string[];
  html?: string | null;
  mdnFor?: { originalMessageId: string; disposition?: string } | null;
}

export interface AgentFakeIdentityInput {
  id: string;
  name?: string;
  email: string;
  replyTo?: string[];
  bcc?: string[];
  isDefault?: boolean;
}

export interface AgentFakeIdentity {
  id: string;
  name: string | null;
  email: string;
  replyTo: string[];
  bcc: string[];
  isDefault: boolean;
}

export interface AgentFakeContact {
  id: string;
  name: string;
  emails: string[];
}

/** A JSCalendar event as the fake stores it (id, uid, start, timeZone, duration, ...). */
export type AgentFakeEvent = Record<string, any> & { id: string };

export interface AgentFakeCalendar {
  id: string;
  name: string;
  color: string | null;
  isDefault: boolean;
  myRights: { mayReadItems: boolean; mayWriteAll: boolean; mayWriteOwn: boolean; mayDelete: boolean; mayRSVP: boolean };
}

export interface AgentFakePrincipal {
  id: string;
  name: string;
  email: string;
  /** Busy times served by Principal/getAvailability; null: computed from the account's events. */
  busy: Array<{ utcStart: string; utcEnd: string }> | null;
}

export interface AgentFakeSubmission {
  id: string;
  emailId: string;
  identityId: string;
  envelope: { mailFrom: { email: string }; rcptTo: Array<{ email: string }> } | null;
  sendAt: string | null;
  createdAt: string;
  /** "pending" while a delayed send can still be cancelled. */
  undoStatus?: 'pending' | 'final' | 'canceled';
}

export interface AgentFakeOptions {
  username?: string;
  password?: string;
  accountId?: string;
  /** Default true. */
  submission?: boolean;
  /** Default true. RFC 4865 FUTURERELEASE. */
  futureRelease?: boolean;
  /** Default true. */
  contacts?: boolean;
  /** Default true. */
  calendars?: boolean;
  /** Default true (with calendars). urn:ietf:params:jmap:calendars:parse, CalendarEvent/parse. */
  calendarParse?: boolean;
  /** Default true (with calendars). urn:ietf:params:jmap:principals, Principal/query|get. */
  principals?: boolean;
  /** Default true (with principals). urn:ietf:params:jmap:principals:availability. */
  availability?: boolean;
  maxQueryLimit?: number;
  identities?: AgentFakeIdentityInput[];
  /** Seconds; advertised as submission maxDelayedSend when set. */
  maxDelayedSend?: number;
  /** Default false. Advertise urn:ietf:params:jmap:mdn and answer MDN/parse. */
  mdn?: boolean;
  /** Clock used to check sendAt (default Date.now). */
  now?: () => number;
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

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const CONTACTS = 'urn:ietf:params:jmap:contacts';
const CALENDARS = 'urn:ietf:params:jmap:calendars';
const CALENDARS_PARSE = 'urn:ietf:params:jmap:calendars:parse';
const PRINCIPALS = 'urn:ietf:params:jmap:principals';
const AVAILABILITY = 'urn:ietf:params:jmap:principals:availability';
const MDN = 'urn:ietf:params:jmap:mdn';

// RFC 8621 keywords: no control chars/space and none of ( ) { ] % * " \
// eslint-disable-next-line no-control-regex
const KEYWORD_FORBIDDEN_RE = /[\u0000-\u0020()\]{%*"\\\u007f]/;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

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

function toAddress(value: FakeAddressInput | undefined): FakeAddress | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') {
    const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(value);
    if (m) {
      const name = m[1].replace(/^"|"$/g, '').trim();
      const email = m[2].trim().toLowerCase();
      return name.length > 0 ? { name, email } : { email };
    }
    const email = value.trim().toLowerCase();
    return email.length > 0 ? { email } : null;
  }
  const email = String(value.email ?? '').trim().toLowerCase();
  const name = typeof value.name === 'string' && value.name.trim().length > 0 ? value.name.trim() : undefined;
  if (!email) return null;
  return name ? { name, email } : { email };
}

function toAddressList(value: FakeAddressInput | FakeAddressInput[] | undefined): FakeAddress[] {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  const out: FakeAddress[] = [];
  for (const v of arr) {
    const a = toAddress(v);
    if (a) out.push(a);
  }
  return out;
}

function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((x) => set.has(x));
}

export class AgentFakeJmapServer {
  readonly username: string;
  readonly password: string;
  readonly accountId: string;
  baseUrl = '';
  inboxId = '';
  archiveId = '';
  draftsId = '';
  sentId = '';
  trashId = '';
  junkId = '';

  mailboxes = new Map<string, AgentFakeMailbox>();
  emails = new Map<string, AgentFakeEmailRecord>();
  identities: AgentFakeIdentity[] = [];
  contacts: AgentFakeContact[] = [];
  events: AgentFakeEvent[] = [];
  calendarList: AgentFakeCalendar[] = [];
  principals: AgentFakePrincipal[] = [];
  /** Every CalendarEvent/set call, with its sendSchedulingMessages argument. */
  calendarSets: Array<{ args: Record<string, any>; sendSchedulingMessages: unknown }> = [];
  submissions: AgentFakeSubmission[] = [];
  uploads = new Map<string, string>();
  /** Ids of emails removed with Email/set destroy. */
  deletedIds: string[] = [];
  /** Ids of mailboxes removed with Mailbox/set destroy. */
  deletedMailboxIds: string[] = [];
  /** Log of JMAP method calls received (method name + arguments). */
  apiCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
  requests: Array<{ method: string; path: string }> = [];
  /** Incremented for every Email/set, Mailbox/set, EmailSubmission/set and CalendarEvent/set. */
  mutatingCalls = 0;

  private readonly opts: Required<Omit<AgentFakeOptions, 'identities' | 'maxDelayedSend' | 'mdn' | 'now' | 'calendarParse' | 'principals' | 'availability'>>;
  private readonly calendarOpts: { parse: boolean; principals: boolean; availability: boolean };
  private readonly extra: { maxDelayedSend: number | null; mdn: boolean; now: () => number };
  private server: Server | null = null;
  private emailCounter = 0;
  private mailboxCounter = 0;
  private threadCounter = 0;
  private contactCounter = 0;
  private eventCounter = 0;
  private submissionCounter = 0;
  private uploadCounter = 0;
  private emailStateNum = 0;
  private mailboxStateNum = 0;

  constructor(opts: AgentFakeOptions = {}) {
    this.username = opts.username ?? 'owner@example.test';
    this.password = opts.password ?? 'test-pass';
    this.accountId = opts.accountId ?? 'acc1';
    this.opts = {
      username: this.username,
      password: this.password,
      accountId: this.accountId,
      submission: opts.submission ?? true,
      futureRelease: opts.futureRelease ?? true,
      contacts: opts.contacts ?? true,
      calendars: opts.calendars ?? true,
      maxQueryLimit: opts.maxQueryLimit ?? 500,
    };
    this.extra = { maxDelayedSend: opts.maxDelayedSend ?? null, mdn: opts.mdn ?? false, now: opts.now ?? (() => Date.now()) };
    const cal = this.opts.calendars;
    this.calendarOpts = { parse: cal && (opts.calendarParse ?? true), principals: cal && (opts.principals ?? true), availability: cal && (opts.principals ?? true) && (opts.availability ?? true) };
    this.calendarList.push({ id: 'cal1', name: 'Personal', color: '#3b82f6', isDefault: true, myRights: { mayReadItems: true, mayWriteAll: true, mayWriteOwn: true, mayDelete: true, mayRSVP: true } });
    this.principals.push({ id: 'p-owner', name: 'Owner Example', email: this.username.toLowerCase(), busy: null });
    const ids = opts.identities ?? [{ id: 'id1', name: 'Owner Example', email: this.username, isDefault: true }];
    for (const i of ids) this.addIdentity(i);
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
    this.draftsId = this.addMailbox('Drafts', null, 'drafts');
    this.sentId = this.addMailbox('Sent', null, 'sent');
    this.trashId = this.addMailbox('Trash', null, 'trash');
    this.junkId = this.addMailbox('Junk', null, 'junk');
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  // ---------- seeding helpers ----------

  addMailbox(name: string, parentId: string | null = null, role: string | null = null): string {
    const id = `mb${++this.mailboxCounter}`;
    this.mailboxes.set(id, { id, name, parentId, role, sortOrder: this.mailboxCounter });
    this.mailboxStateNum++;
    return id;
  }

  addIdentity(input: AgentFakeIdentityInput): void {
    this.identities.push({
      id: input.id,
      name: input.name ?? null,
      email: input.email,
      replyTo: input.replyTo ?? [],
      bcc: input.bcc ?? [],
      isDefault: Boolean(input.isDefault) || this.identities.length === 0,
    });
  }

  addContact(input: { name: string; emails: string[] }): string {
    const id = `ct${++this.contactCounter}`;
    this.contacts.push({ id, name: input.name, emails: input.emails.map((e) => e.toLowerCase()) });
    return id;
  }

  /**
   * Add an event. Simple input ({title, start, end} as ISO instants) becomes a JSCalendar event
   * in UTC; pass `js` for a full JSCalendar object (start LocalDateTime, timeZone, duration,
   * recurrenceRules, participants, ...).
   */
  addEvent(input: { title: string; start?: string; end?: string; description?: string; location?: string; attendees?: string[]; js?: Record<string, any>; calendarId?: string }): string {
    const id = `ev${++this.eventCounter}`;
    let ev: AgentFakeEvent;
    if (input.js) {
      ev = { '@type': 'Event', title: input.title, ...structuredClone(input.js), id };
    } else {
      const s = Date.parse(String(input.start));
      const e = Date.parse(String(input.end));
      const mins = Math.max(0, Math.round((e - s) / 60_000));
      ev = {
        '@type': 'Event',
        id,
        title: input.title,
        start: new Date(s).toISOString().slice(0, 19),
        timeZone: 'Etc/UTC',
        duration: `PT${Math.floor(mins / 60) ? `${Math.floor(mins / 60)}H` : ''}${mins % 60 || mins === 0 ? `${mins % 60}M` : ''}`,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.location !== undefined ? { locations: { l1: { '@type': 'Location', name: input.location } } } : {}),
        ...(input.attendees !== undefined
          ? { participants: Object.fromEntries(input.attendees.map((a, i) => [`a${i + 1}`, { '@type': 'Participant', email: a.toLowerCase(), sendTo: { imip: `mailto:${a.toLowerCase()}` }, roles: { attendee: true }, participationStatus: 'needs-action' }])) }
          : {}),
      };
    }
    ev.uid ??= `fake-uid-${id}`;
    ev.calendarIds ??= { [input.calendarId ?? 'cal1']: true };
    this.events.push(ev);
    return id;
  }

  addCalendar(input: { id: string; name: string; color?: string | null; readOnly?: boolean }): void {
    const w = !input.readOnly;
    this.calendarList.push({ id: input.id, name: input.name, color: input.color ?? null, isDefault: false, myRights: { mayReadItems: true, mayWriteAll: w, mayWriteOwn: w, mayDelete: w, mayRSVP: true } });
  }

  addPrincipal(input: { id: string; name: string; email: string; busy?: Array<{ utcStart: string; utcEnd: string }> }): void {
    this.principals.push({ id: input.id, name: input.name, email: input.email.toLowerCase(), busy: input.busy ?? [] });
  }

  addEmail(input: AgentFakeEmailInput): string {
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
    const extraHeaders: AgentFakeEmailRecord['extraHeaders'] = {};
    for (const [name, val] of Object.entries(input.headers ?? {})) {
      extraHeaders[name.toLowerCase()] = { name, values: Array.isArray(val) ? [...val] : [val] };
    }
    const messageId = input.messageId ?? `<${id.toLowerCase()}@example.test>`;
    const inReplyTo = input.inReplyTo ?? [];
    const references = input.references ?? [];
    const threadId = input.threadId ?? this.threadForRefs([...inReplyTo, ...references, messageId]) ?? `T${++this.threadCounter}`;
    const rec: AgentFakeEmailRecord = {
      id,
      blobId: `blob-${id}-1`,
      threadId,
      mailboxIds,
      keywords,
      size: 200 + Buffer.byteLength(text, 'utf8') + Buffer.byteLength(input.subject, 'utf8'),
      receivedAt,
      sentAt: input.sentAt ?? receivedAt,
      messageId: [messageId],
      from: toAddressList(input.from ?? { name: 'Sender Example', email: 'sender@example.test' }),
      to: toAddressList(input.to ?? [this.username]),
      cc: toAddressList(input.cc),
      bcc: toAddressList(input.bcc),
      subject: input.subject,
      text,
      preview: previewOf(text),
      extraHeaders,
      attachments: (input.attachments ?? []).map((a, i) => ({
        name: a.name,
        type: a.type ?? 'application/octet-stream',
        size: a.size ?? (a.content !== undefined ? Buffer.byteLength(a.content, 'utf8') : 1000),
        blobId: `att-${id}-${i}`,
        ...(a.content !== undefined ? { content: a.content } : {}),
        cid: a.cid ?? null,
      })),
      inReplyTo,
      references,
      html: input.html ?? null,
      mdnFor: input.mdnFor ?? null,
    };
    this.emails.set(id, rec);
    this.emailStateNum++;
    return id;
  }

  /** Remove an email directly (simulates another client deleting it). */
  removeEmail(id: string): void {
    if (this.emails.delete(id)) {
      this.deletedIds.push(id);
      this.emailStateNum++;
    }
  }

  snapshot(id: string): { keywords: string[]; mailboxIds: string[]; subject: string } {
    const rec = this.emails.get(id);
    if (!rec) throw new Error(`no such email: ${id}`);
    return { keywords: Object.keys(rec.keywords).sort(), mailboxIds: Object.keys(rec.mailboxIds).sort(), subject: rec.subject };
  }

  email(id: string): AgentFakeEmailRecord {
    const rec = this.emails.get(id);
    if (!rec) throw new Error(`no such email: ${id}`);
    return rec;
  }

  mailboxByName(name: string): AgentFakeMailbox | undefined {
    return [...this.mailboxes.values()].find((m) => m.name === name);
  }

  emailsIn(mailboxId: string): AgentFakeEmailRecord[] {
    return [...this.emails.values()].filter((e) => e.mailboxIds[mailboxId] === true);
  }

  drafts(): AgentFakeEmailRecord[] {
    return this.emailsIn(this.draftsId);
  }

  sentEmails(): AgentFakeEmailRecord[] {
    return this.emailsIn(this.sentId);
  }

  // ---------- HTTP ----------

  private checkAuth(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const basic = /^Basic\s+(.+)$/i.exec(header.trim());
    if (basic) {
      let decoded = '';
      try {
        decoded = Buffer.from(basic[1].trim(), 'base64').toString('utf8');
      } catch {
        return false;
      }
      return safeEqual(decoded, `${this.username}:${this.password}`);
    }
    return false;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    if (res.headersSent) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text, 'utf8')),
      ...extraHeaders,
    });
    res.end(text);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    this.requests.push({ method: req.method ?? '', path: pathname });
    if (!this.checkAuth(req)) {
      await this.readBody(req).catch(() => '');
      this.sendJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Basic realm="jmap"' });
      return;
    }
    if (req.method === 'GET' && (pathname === '/.well-known/jmap' || pathname === '/jmap/session')) {
      this.sendJson(res, 200, this.sessionJson());
      return;
    }
    const uploadMatch = /^\/jmap\/upload\/([^/]+)\/?$/.exec(pathname);
    if (req.method === 'POST' && uploadMatch) {
      const raw = await this.readBody(req);
      if (decodeURIComponent(uploadMatch[1]) !== this.accountId) {
        this.sendJson(res, 404, { type: 'accountNotFound' });
        return;
      }
      const blobId = `U${++this.uploadCounter}`;
      this.uploads.set(blobId, raw);
      this.sendJson(res, 201, { accountId: this.accountId, blobId, type: 'message/rfc822', size: Buffer.byteLength(raw, 'utf8') });
      return;
    }
    const downloadMatch = /^\/jmap\/download\/([^/]+)\/([^/]+)\/([^/]*)$/.exec(pathname);
    if (req.method === 'GET' && downloadMatch) {
      const blobId = decodeURIComponent(downloadMatch[2]);
      const content = this.blobContent(blobId);
      if (decodeURIComponent(downloadMatch[1]) !== this.accountId || content === null) {
        this.sendJson(res, 404, { type: 'notFound' });
        return;
      }
      const body = Buffer.from(content, 'utf8');
      res.writeHead(200, { 'Content-Type': url.searchParams.get('accept') || 'application/octet-stream', 'Content-Length': String(body.length) });
      res.end(body);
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
        if (!Array.isArray(call) || call.length !== 3) return ['error', { type: 'invalidArguments' }, '0'];
        const [name, args, callId] = call as [unknown, unknown, unknown];
        const argsObj = (args ?? {}) as Record<string, unknown>;
        this.apiCalls.push({ method: String(name), args: argsObj });
        try {
          const result = this.dispatch(String(name), argsObj as Record<string, any>);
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
    await this.readBody(req).catch(() => '');
    this.sendJson(res, 404, { error: 'not found' });
  }

  /** Content of an uploaded blob or of a seeded/created attachment; null when unknown. */
  blobContent(blobId: string): string | null {
    if (this.uploads.has(blobId)) return this.uploads.get(blobId) as string;
    for (const rec of this.emails.values()) {
      const a = rec.attachments.find((x) => x.blobId === blobId);
      if (a) return a.content ?? `fake attachment ${a.name}`;
    }
    return null;
  }

  private sessionJson(): Record<string, unknown> {
    const serverCaps: Record<string, unknown> = {
      [CORE]: {
        maxSizeUpload: 50_000_000,
        maxConcurrentUpload: 4,
        maxSizeRequest: 10_000_000,
        maxConcurrentRequests: 4,
        maxCallsInRequest: 64,
        maxObjectsInGet: 500,
        maxObjectsInSet: 500,
        collationAlgorithms: [],
      },
      [MAIL]: {},
    };
    const accountCaps: Record<string, unknown> = { [CORE]: {}, [MAIL]: {} };
    const primary: Record<string, string> = { [CORE]: this.accountId, [MAIL]: this.accountId };
    if (this.opts.submission) {
      const subCaps = {
        ...(this.extra.maxDelayedSend !== null ? { maxDelayedSend: this.extra.maxDelayedSend } : {}),
        submissionExtensions: this.opts.futureRelease ? { FUTURERELEASE: true } : {},
      };
      serverCaps[SUBMISSION] = subCaps;
      accountCaps[SUBMISSION] = subCaps;
      primary[SUBMISSION] = this.accountId;
    }
    if (this.opts.contacts) {
      serverCaps[CONTACTS] = {};
      accountCaps[CONTACTS] = {};
      primary[CONTACTS] = this.accountId;
    }
    if (this.opts.calendars) {
      serverCaps[CALENDARS] = {};
      accountCaps[CALENDARS] = {};
      primary[CALENDARS] = this.accountId;
      if (this.calendarOpts.parse) {
        serverCaps[CALENDARS_PARSE] = {};
        accountCaps[CALENDARS_PARSE] = {};
      }
      if (this.calendarOpts.principals) {
        serverCaps[PRINCIPALS] = {};
        accountCaps[PRINCIPALS] = { currentUserPrincipalId: 'p-owner' };
        primary[PRINCIPALS] = this.accountId;
      }
      if (this.calendarOpts.availability) {
        serverCaps[AVAILABILITY] = {};
        accountCaps[AVAILABILITY] = {};
      }
    }
    if (this.extra.mdn) {
      serverCaps[MDN] = {};
      accountCaps[MDN] = {};
      primary[MDN] = this.accountId;
    }
    return {
      capabilities: serverCaps,
      accounts: {
        [this.accountId]: {
          name: this.username,
          isPersonal: true,
          isReadOnly: false,
          accountCapabilities: accountCaps,
        },
      },
      primaryAccounts: primary,
      username: this.username,
      apiUrl: `${this.baseUrl}/jmap/api`,
      uploadUrl: `${this.baseUrl}/jmap/upload/{accountId}/`,
      downloadUrl: `${this.baseUrl}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
      eventSourceUrl: `${this.baseUrl}/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}`,
      state: '1',
    };
  }

  private dispatch(method: string, args: Record<string, any>): Record<string, any> {
    switch (method) {
      case 'Core/echo':
        return args;
      case 'Mailbox/get':
        return this.mailboxGet(args);
      case 'Mailbox/set':
        return this.mailboxSet(args);
      case 'Email/query':
        return this.emailQuery(args);
      case 'Email/get':
        return this.emailGet(args);
      case 'Email/set':
        return this.emailSet(args);
      case 'Email/import':
        return this.emailImport(args);
      case 'Thread/get':
        return this.threadGet(args);
      case 'Identity/get':
        return this.identityGet(args);
      case 'EmailSubmission/set':
        return this.emailSubmissionSet(args);
      case 'MDN/parse':
        return this.mdnParse(args);
      case 'Contact/query':
        return this.contactQuery(args);
      case 'Contact/get':
        return this.contactGet(args);
      case 'CalendarEvent/query':
        return this.calendarEventQuery(args);
      case 'CalendarEvent/get':
        return this.calendarEventGet(args);
      case 'CalendarEvent/set':
        return this.calendarEventSet(args);
      case 'CalendarEvent/parse':
        return this.calendarEventParse(args);
      case 'Calendar/get':
        return this.calendarGet(args);
      case 'Principal/query':
        return this.principalQuery(args);
      case 'Principal/get':
        return this.principalGet(args);
      case 'Principal/getAvailability':
        return this.principalAvailability(args);
      default:
        throw new MethodError('unknownMethod', `fake server does not implement ${method}`);
    }
  }

  private requireAccount(args: Record<string, any>): void {
    if (args.accountId !== this.accountId) throw new MethodError('accountNotFound', 'unknown accountId');
  }

  // ---- mailbox ----

  private mailboxJmap(m: AgentFakeMailbox): Record<string, unknown> {
    const emails = this.emailsIn(m.id);
    const unread = emails.filter((e) => !e.keywords.$seen).length;
    return {
      id: m.id,
      name: m.name,
      parentId: m.parentId,
      role: m.role,
      sortOrder: m.sortOrder,
      totalEmails: emails.length,
      unreadEmails: unread,
      totalThreads: new Set(emails.map((e) => e.threadId)).size,
      unreadThreads: new Set(emails.filter((e) => !e.keywords.$seen).map((e) => e.threadId)).size,
      myRights: { mayReadItems: true, mayAddItems: true, mayRemoveItems: true, maySetSeen: true, maySetKeywords: true, mayCreateChild: true, mayRename: true, maySubmit: true, mayDelete: true },
      isSubscribed: true,
    };
  }

  private mailboxGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    const ids: string[] | null = args.ids === undefined || args.ids === null ? null : (args.ids as string[]);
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
    return { accountId: this.accountId, state: String(this.mailboxStateNum), list, notFound };
  }

  private validMailboxName(name: unknown): name is string {
    return typeof name === 'string' && name.length > 0 && name.length <= 128 && name === name.trim() && !/[\/\\\u0000-\u001f\u007f]/.test(name) && name !== '.' && name !== '..';
  }

  private mailboxSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    const oldState = String(this.mailboxStateNum);
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    const updated: Record<string, null> = {};
    const notUpdated: Record<string, { type: string; description?: string }> = {};
    const destroyed: string[] = [];
    const notDestroyed: Record<string, { type: string; description?: string }> = {};

    if (args.create !== undefined) {
      if (typeof args.create !== 'object' || args.create === null || Array.isArray(args.create)) {
        throw new MethodError('invalidArguments', 'create must be an object');
      }
      for (const [clientId, spec] of Object.entries(args.create as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'create value must be an object' };
          continue;
        }
        if (!this.validMailboxName(spec.name)) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'invalid mailbox name' };
          continue;
        }
        const parentId = spec.parentId ?? null;
        if (parentId !== null && !this.mailboxes.has(parentId)) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'parentId does not exist' };
          continue;
        }
        const clash = [...this.mailboxes.values()].find((m) => m.parentId === parentId && m.name.toLowerCase() === spec.name.toLowerCase());
        if (clash) {
          notCreated[clientId] = { type: 'invalidProperties', description: `mailbox "${spec.name}" already exists under this parent` };
          continue;
        }
        const id = `mb${++this.mailboxCounter}`;
        const rec: AgentFakeMailbox = { id, name: spec.name, parentId, role: null, sortOrder: this.mailboxCounter };
        this.mailboxes.set(id, rec);
        this.mailboxStateNum++;
        created[clientId] = { id, name: rec.name, parentId: rec.parentId, role: null, sortOrder: rec.sortOrder };
      }
    }

    if (args.update !== undefined) {
      if (typeof args.update !== 'object' || args.update === null || Array.isArray(args.update)) {
        throw new MethodError('invalidArguments', 'update must be an object');
      }
      for (const [id, patch] of Object.entries(args.update as Record<string, any>)) {
        const m = this.mailboxes.get(id);
        if (!m) {
          notUpdated[id] = { type: 'notFound', description: 'mailbox not found' };
          continue;
        }
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
          notUpdated[id] = { type: 'invalidPatch', description: 'patch must be an object' };
          continue;
        }
        if (m.role !== null && ('name' in patch || 'parentId' in patch)) {
          notUpdated[id] = { type: 'forbidden', description: 'role mailboxes cannot be renamed or moved' };
          continue;
        }
        let changed = false;
        if ('name' in patch) {
          if (!this.validMailboxName(patch.name)) {
            notUpdated[id] = { type: 'invalidProperties', description: 'invalid mailbox name' };
            continue;
          }
          const clash = [...this.mailboxes.values()].find((o) => o.id !== id && o.parentId === m.parentId && o.name.toLowerCase() === patch.name.toLowerCase());
          if (clash) {
            notUpdated[id] = { type: 'invalidProperties', description: 'a mailbox with that name already exists at this location' };
            continue;
          }
        }
        if ('parentId' in patch && patch.parentId !== null) {
          if (typeof patch.parentId !== 'string' || !this.mailboxes.has(patch.parentId)) {
            notUpdated[id] = { type: 'invalidProperties', description: 'parentId does not exist' };
            continue;
          }
          // Refuse moving a mailbox into itself or one of its descendants.
          let cursor: string | null = patch.parentId;
          let cycle = false;
          for (let guard = 0; cursor !== null && guard < 200; guard++) {
            if (cursor === id) {
              cycle = true;
              break;
            }
            cursor = this.mailboxes.get(cursor)?.parentId ?? null;
          }
          if (cycle) {
            notUpdated[id] = { type: 'invalidProperties', description: 'cannot move a mailbox into itself or a child' };
            continue;
          }
        }
        if ('name' in patch && patch.name !== m.name) {
          m.name = patch.name;
          changed = true;
        }
        if ('parentId' in patch && (patch.parentId ?? null) !== m.parentId) {
          m.parentId = patch.parentId ?? null;
          changed = true;
        }
        if (changed) this.mailboxStateNum++;
        updated[id] = null;
      }
    }

    if (args.destroy !== undefined) {
      if (!Array.isArray(args.destroy)) throw new MethodError('invalidArguments', 'destroy must be an array');
      for (const id of args.destroy as string[]) {
        const m = this.mailboxes.get(id);
        if (!m) {
          notDestroyed[id] = { type: 'notFound', description: 'mailbox not found' };
          continue;
        }
        if (m.role !== null) {
          notDestroyed[id] = { type: 'forbidden', description: 'role mailboxes cannot be destroyed' };
          continue;
        }
        if ([...this.mailboxes.values()].some((o) => o.parentId === id)) {
          notDestroyed[id] = { type: 'mailboxHasChild', description: 'mailbox has child mailboxes' };
          continue;
        }
        if ([...this.emails.values()].some((e) => e.mailboxIds[id] === true)) {
          notDestroyed[id] = { type: 'mailboxHasEmail', description: 'mailbox is not empty' };
          continue;
        }
        this.mailboxes.delete(id);
        this.deletedMailboxIds.push(id);
        this.mailboxStateNum++;
        destroyed.push(id);
      }
    }

    return {
      accountId: this.accountId,
      oldState,
      newState: String(this.mailboxStateNum),
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
      ...(Object.keys(updated).length > 0 ? { updated } : {}),
      ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
      ...(destroyed.length > 0 ? { destroyed } : {}),
      ...(Object.keys(notDestroyed).length > 0 ? { notDestroyed } : {}),
    };
  }

  // ---- email query/get/set ----

  private addressText(list: FakeAddress[]): string {
    return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ').toLowerCase();
  }

  private matchesCondition(rec: AgentFakeEmailRecord, filter: Record<string, any>): boolean {
    if (filter.operator !== undefined) {
      const op = String(filter.operator).toLowerCase();
      const conds = Array.isArray(filter.conditions) ? (filter.conditions as Record<string, any>[]) : [];
      if (op === 'and') return conds.every((c) => this.matchesCondition(rec, c));
      if (op === 'or') return conds.some((c) => this.matchesCondition(rec, c));
      if (op === 'not') return !conds.some((c) => this.matchesCondition(rec, c));
      throw new MethodError('unsupportedFilter', `unsupported operator ${String(filter.operator)}`);
    }
    if (filter.text !== undefined) {
      if (typeof filter.text !== 'string') throw new MethodError('invalidArguments', 'filter.text must be a string');
      const needle = filter.text.toLowerCase();
      const hay = [rec.subject, rec.text, this.addressText(rec.from), this.addressText(rec.to), this.addressText(rec.cc)].join('\n').toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    if (filter.from !== undefined) {
      if (typeof filter.from !== 'string') throw new MethodError('invalidArguments', 'filter.from must be a string');
      if (!this.addressText(rec.from).includes(filter.from.toLowerCase())) return false;
    }
    if (filter.to !== undefined) {
      if (typeof filter.to !== 'string') throw new MethodError('invalidArguments', 'filter.to must be a string');
      const hay = `${this.addressText(rec.to)} ${this.addressText(rec.cc)}`;
      if (!hay.includes(filter.to.toLowerCase())) return false;
    }
    if (filter.subject !== undefined) {
      if (typeof filter.subject !== 'string') throw new MethodError('invalidArguments', 'filter.subject must be a string');
      if (!rec.subject.toLowerCase().includes(filter.subject.toLowerCase())) return false;
    }
    if (filter.before !== undefined) {
      if (typeof filter.before !== 'string' || Number.isNaN(Date.parse(filter.before))) throw new MethodError('invalidArguments', 'filter.before must be a date');
      if (!(Date.parse(rec.receivedAt) < Date.parse(filter.before))) return false;
    }
    if (filter.after !== undefined) {
      if (typeof filter.after !== 'string' || Number.isNaN(Date.parse(filter.after))) throw new MethodError('invalidArguments', 'filter.after must be a date');
      if (!(Date.parse(rec.receivedAt) > Date.parse(filter.after))) return false;
    }
    if (filter.inMailbox !== undefined) {
      if (typeof filter.inMailbox !== 'string' || filter.inMailbox.length === 0) throw new MethodError('invalidArguments', 'filter.inMailbox must be a mailbox id');
      if (rec.mailboxIds[filter.inMailbox] !== true) return false;
    }
    if (filter.hasKeyword !== undefined) {
      if (typeof filter.hasKeyword !== 'string') throw new MethodError('invalidArguments', 'filter.hasKeyword must be a string');
      if (rec.keywords[filter.hasKeyword] !== true) return false;
    }
    if (filter.notKeyword !== undefined) {
      if (typeof filter.notKeyword !== 'string') throw new MethodError('invalidArguments', 'filter.notKeyword must be a string');
      if (rec.keywords[filter.notKeyword] === true) return false;
    }
    if (filter.hasAttachment !== undefined) {
      if (Boolean(filter.hasAttachment) !== rec.attachments.length > 0) return false;
    }
    if (filter.cc !== undefined) {
      if (typeof filter.cc !== 'string') throw new MethodError('invalidArguments', 'filter.cc must be a string');
      if (!this.addressText(rec.cc).includes(filter.cc.toLowerCase())) return false;
    }
    if (filter.header !== undefined) {
      const hdr = filter.header;
      if (!Array.isArray(hdr) || hdr.length < 1 || hdr.length > 2 || hdr.some((x: unknown) => typeof x !== 'string')) throw new MethodError('invalidArguments', 'filter.header must be [name] or [name, value]');
      const values = this.headerValues(rec, hdr[0]);
      if (values.length === 0) return false;
      if (hdr.length === 2 && !values.some((v) => v.toLowerCase().includes(String(hdr[1]).toLowerCase()))) return false;
    }
    const known = new Set(['operator', 'conditions', 'text', 'from', 'to', 'cc', 'subject', 'before', 'after', 'inMailbox', 'hasKeyword', 'notKeyword', 'hasAttachment', 'header']);
    for (const key of Object.keys(filter)) {
      if (!known.has(key)) throw new MethodError('unsupportedFilter', `fake server does not support filter.${key}`);
    }
    return true;
  }

  private emailQuery(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    let list = [...this.emails.values()];
    const filter = args.filter;
    if (filter !== undefined) {
      if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) throw new MethodError('invalidArguments', 'filter must be an object');
      list = list.filter((e) => this.matchesCondition(e, filter));
    }
    let sortProp = 'receivedAt';
    let ascending = false;
    if (args.sort !== undefined) {
      if (!Array.isArray(args.sort) || args.sort.length === 0) throw new MethodError('invalidArguments', 'sort must be a non-empty array');
      const s = args.sort[0];
      if (!s || typeof s !== 'object') throw new MethodError('invalidArguments', 'bad sort');
      if (s.property !== 'receivedAt' && s.property !== 'sentAt') throw new MethodError('unsupportedSort', `fake server does not sort by ${String(s.property)}`);
      sortProp = s.property;
      ascending = s.isAscending === true;
    }
    list.sort((a, b) => {
      const ta = Date.parse(sortProp === 'receivedAt' ? a.receivedAt : a.sentAt);
      const tb = Date.parse(sortProp === 'receivedAt' ? b.receivedAt : b.sentAt);
      if (ta !== tb) return ascending ? ta - tb : tb - ta;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    if (args.collapseThreads === true) {
      // One email per thread: the first one in sort order (RFC 8621 4.4).
      const seen = new Set<string>();
      list = list.filter((e) => (seen.has(e.threadId) ? false : (seen.add(e.threadId), true)));
    }
    const position = args.position === undefined ? 0 : args.position;
    if (!Number.isInteger(position) || position < 0) throw new MethodError('invalidArguments', 'position must be a non-negative integer');
    let requestedLimit: number | undefined;
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit <= 0) throw new MethodError('invalidArguments', 'limit must be a positive integer');
      requestedLimit = args.limit;
    }
    const effLimit = Math.min(requestedLimit ?? this.opts.maxQueryLimit, this.opts.maxQueryLimit);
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

  private headerNames(rec: AgentFakeEmailRecord): string[] {
    const names = ['From', 'To', 'Subject', 'Date', 'Message-ID'];
    if (rec.cc.length > 0) names.push('Cc');
    if (rec.bcc.length > 0) names.push('Bcc');
    if (rec.inReplyTo.length > 0) names.push('In-Reply-To');
    if (rec.references.length > 0) names.push('References');
    for (const h of Object.values(rec.extraHeaders)) names.push(h.name);
    return names;
  }

  private headerValues(rec: AgentFakeEmailRecord, name: string): string[] {
    const lower = name.toLowerCase();
    const fmt = (a: FakeAddress) => (a.name ? `${a.name} <${a.email}>` : a.email);
    switch (lower) {
      case 'from':
        return [rec.from.map(fmt).join(', ')];
      case 'to':
        return rec.to.length > 0 ? [rec.to.map(fmt).join(', ')] : [];
      case 'cc':
        return rec.cc.length > 0 ? [rec.cc.map(fmt).join(', ')] : [];
      case 'bcc':
        return rec.bcc.length > 0 ? [rec.bcc.map(fmt).join(', ')] : [];
      case 'subject':
        return [rec.subject];
      case 'date':
        return [new Date(rec.sentAt).toUTCString()];
      case 'message-id':
        return [rec.messageId.join(', ')];
      case 'in-reply-to':
        return rec.inReplyTo.length > 0 ? [rec.inReplyTo.join(' ')] : [];
      case 'references':
        return rec.references.length > 0 ? [rec.references.join(' ')] : [];
      default:
        return rec.extraHeaders[lower]?.values ?? [];
    }
  }

  private emailToJmap(rec: AgentFakeEmailRecord, properties: string[] | undefined, fetch: BodyFetch = { text: false, html: false, maxBytes: 0 }): Record<string, unknown> {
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
    if (want('inReplyTo')) out.inReplyTo = [...rec.inReplyTo];
    if (want('references')) out.references = [...rec.references];
    if (want('from')) out.from = rec.from.map((a) => ({ ...a }));
    if (want('to')) out.to = rec.to.map((a) => ({ ...a }));
    if (want('cc')) out.cc = rec.cc.map((a) => ({ ...a }));
    if (want('bcc')) out.bcc = rec.bcc.map((a) => ({ ...a }));
    if (want('subject')) out.subject = rec.subject;
    if (want('preview')) out.preview = rec.preview;
    if (want('hasAttachment')) out.hasAttachment = rec.attachments.length > 0;
    if (want('attachments')) {
      out.attachments = rec.attachments.map((a, i) => ({
        partId: String(i + 2),
        blobId: a.blobId ?? `att-${rec.id}-${i}`,
        name: a.name,
        type: a.type,
        size: a.size,
        disposition: a.cid ? 'inline' : 'attachment',
        ...(a.cid ? { cid: a.cid } : {}),
      }));
    }
    if (want('textBody')) {
      out.textBody = [{ partId: '1', blobId: rec.blobId, size: Buffer.byteLength(rec.text, 'utf8'), type: 'text/plain', charset: 'utf-8', disposition: null, name: null }];
    }
    if (want('htmlBody')) {
      out.htmlBody = rec.html ? [{ partId: 'html', blobId: `${rec.blobId}-html`, size: Buffer.byteLength(rec.html, 'utf8'), type: 'text/html', charset: 'utf-8', disposition: null, name: null }] : [];
    }
    if (want('bodyValues')) {
      const values: Record<string, unknown> = {};
      if (fetch.text) values['1'] = bodyValue(rec.text, fetch);
      if (fetch.html && rec.html) values.html = bodyValue(rec.html, fetch);
      out.bodyValues = values;
    }
    if (want('headers')) out.headers = this.headerNames(rec);
    if (all) {
      // Unrequested properties are omitted on purpose; callers must ask via `properties`.
    }
    for (const prop of props) {
      if (prop.startsWith('header:')) {
        const m = /^header:(.+):(asRaw|asText|asMessageIds|asURLs|asDate|asAddresses|all)$/.exec(prop);
        if (!m) throw new MethodError('invalidArguments', `unsupported Email property "${prop}"`);
        // Like Stalwart (RFC 8621 4.1.2): the Text form is refused for address, date, message-id and List-* URL fields.
        if (m[2] === 'asText' && RAW_ONLY_HEADER_FIELDS.has(m[1].toLowerCase())) throw new MethodError('invalidArguments', `Invalid property ${prop}`);
        const raw = this.headerValues(rec, m[1]);
        if (raw.length === 0) continue;
        const form = m[2];
        if (form === 'asRaw') out[prop] = ' ' + raw.join(', ');
        else if (form === 'asText') out[prop] = raw.join(', ');
        else if (form === 'asMessageIds') out[prop] = raw.join(',').split(',').map((s) => s.trim()).filter(Boolean);
        else out[prop] = raw;
      }
    }
    return out;
  }

  private emailGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    let ids: string[];
    if (args.ids === undefined || args.ids === null) ids = [...this.emails.keys()];
    else if (Array.isArray(args.ids)) ids = args.ids as string[];
    else throw new MethodError('invalidArguments', 'ids must be an array or null');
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
      list.push(this.emailToJmap(rec, properties, bodyFetchFrom(args)));
    }
    return { accountId: this.accountId, state: String(this.emailStateNum), list, notFound };
  }

  private threadForRefs(refs: string[]): string | null {
    const wanted = new Set(refs.map((r) => r.trim()).filter((r) => r.length > 0));
    if (wanted.size === 0) return null;
    for (const rec of this.emails.values()) {
      if (rec.messageId.some((m) => wanted.has(m))) return rec.threadId;
    }
    return null;
  }

  private nextEmailId(): string {
    return `M${++this.emailCounter}`;
  }

  private normalizeKeywords(value: unknown): Record<string, true> {
    const out: Record<string, true> = {};
    if (value === undefined || value === null) return out;
    if (typeof value !== 'object' || Array.isArray(value)) throw new MethodError('invalidProperties', 'keywords must be an object');
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === true) {
        if (k.length > 128 || KEYWORD_FORBIDDEN_RE.test(k)) throw new MethodError('invalidProperties', `invalid keyword "${k}"`);
        out[k] = true;
      }
    }
    return out;
  }

  private normalizeMailboxIds(value: unknown): Record<string, true> {
    const out: Record<string, true> = {};
    if (value === undefined || value === null) return out;
    if (typeof value !== 'object' || Array.isArray(value)) throw new MethodError('invalidProperties', 'mailboxIds must be an object');
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === true) {
        if (!this.mailboxes.has(k)) throw new MethodError('invalidProperties', `mailbox ${k} does not exist`);
        out[k] = true;
      }
    }
    return out;
  }

  private createEmailFromSpec(spec: Record<string, any>): AgentFakeEmailRecord {
    const mailboxIds = this.normalizeMailboxIds(spec.mailboxIds);
    if (Object.keys(mailboxIds).length === 0) throw new MethodError('invalidProperties', 'an email needs at least one mailbox');
    const keywords = this.normalizeKeywords(spec.keywords);
    let text = '';
    if (Array.isArray(spec.textBody)) {
      const values = (spec.bodyValues ?? {}) as Record<string, { value?: unknown }>;
      for (const part of spec.textBody) {
        if (part && typeof part.partId === 'string' && values[part.partId] && typeof values[part.partId].value === 'string') {
          text += values[part.partId].value;
        }
      }
    } else if (typeof spec.textBody === 'string') {
      text = spec.textBody;
    } else if (spec.bodyValues && typeof spec.bodyValues === 'object') {
      for (const v of Object.values(spec.bodyValues as Record<string, { value?: unknown }>)) {
        if (v && typeof v.value === 'string') text += v.value;
      }
    }
    let html: string | null = null;
    if (Array.isArray(spec.htmlBody)) {
      const values = (spec.bodyValues ?? {}) as Record<string, { value?: unknown }>;
      for (const part of spec.htmlBody) {
        if (part && typeof part.partId === 'string' && values[part.partId] && typeof values[part.partId].value === 'string') html = (html ?? '') + values[part.partId].value;
      }
    }
    const id = this.nextEmailId();
    // RFC 8621 sends messageId as a list without angle brackets; this fake keeps them with brackets.
    const rawMid = Array.isArray(spec.messageId) ? spec.messageId[0] : spec.messageId;
    const messageId = typeof rawMid === 'string' && rawMid.length > 0 ? (rawMid.startsWith('<') ? rawMid : `<${rawMid}>`) : `<${id.toLowerCase()}@example.test>`;
    const attachments: AgentFakeEmailRecord['attachments'] = [];
    if (Array.isArray(spec.attachments)) {
      for (const a of spec.attachments as Array<Record<string, unknown>>) {
        if (!a || typeof a.blobId !== 'string') throw new MethodError('invalidProperties', 'attachment needs a blobId');
        const content = this.blobContent(a.blobId);
        if (content === null) throw new MethodError('invalidProperties', `blob ${a.blobId} does not exist`);
        attachments.push({ name: typeof a.name === 'string' ? a.name : 'attachment', type: typeof a.type === 'string' ? a.type : 'application/octet-stream', size: Buffer.byteLength(content, 'utf8'), blobId: a.blobId, content, cid: typeof a.cid === 'string' ? a.cid : null });
      }
    }
    const extraHeaders: AgentFakeEmailRecord['extraHeaders'] = {};
    for (const [key, value] of Object.entries(spec)) {
      const m = /^header:([^:]+)(?::[a-zA-Z]+)?$/.exec(key);
      if (!m) continue;
      const list = Array.isArray(value) ? value : [value];
      const text = list.map((v) => (v && typeof v === 'object' ? String((v as { email?: unknown }).email ?? '') : String(v))).join(', ');
      extraHeaders[m[1].toLowerCase()] = { name: m[1], values: [text] };
    }
    const inReplyTo = Array.isArray(spec.inReplyTo) ? (spec.inReplyTo as string[]).slice(0, 20) : [];
    const references = Array.isArray(spec.references) ? (spec.references as string[]).slice(0, 20) : [];
    const threadId = this.threadForRefs([...inReplyTo, ...references]) ?? `T${++this.threadCounter}`;
    const now = new Date().toISOString();
    const from = toAddressList(spec.from);
    const rec: AgentFakeEmailRecord = {
      id,
      blobId: `blob-${id}-1`,
      threadId,
      mailboxIds,
      keywords,
      size: 200 + Buffer.byteLength(text, 'utf8'),
      receivedAt: typeof spec.receivedAt === 'string' ? spec.receivedAt : now,
      sentAt: typeof spec.sentAt === 'string' ? spec.sentAt : now,
      messageId: [messageId],
      from: from.length > 0 ? from : [{ email: this.username }],
      to: toAddressList(spec.to),
      cc: toAddressList(spec.cc),
      bcc: toAddressList(spec.bcc),
      subject: typeof spec.subject === 'string' ? spec.subject : '',
      text,
      preview: previewOf(text),
      extraHeaders,
      attachments,
      inReplyTo,
      references,
      html,
      mdnFor: null,
    };
    this.emails.set(id, rec);
    this.emailStateNum++;
    return rec;
  }

  private applyEmailPatch(rec: AgentFakeEmailRecord, patch: Record<string, unknown>): { changed: boolean; error?: undefined } | { changed?: undefined; error: { type: string; description?: string } } {
    const keywords: Record<string, true> = { ...rec.keywords };
    const mailboxIds: Record<string, true> = { ...rec.mailboxIds };
    for (const [path, value] of Object.entries(patch)) {
      // RFC 8620 5.3: a whole property may be replaced, e.g. { mailboxIds: { mb3: true } }.
      if ((path === 'mailboxIds' || path === 'keywords') && value && typeof value === 'object' && !Array.isArray(value)) {
        try {
          const next = path === 'mailboxIds' ? this.normalizeMailboxIds(value) : this.normalizeKeywords(value);
          const target = path === 'mailboxIds' ? mailboxIds : keywords;
          for (const k of Object.keys(target)) delete target[k];
          Object.assign(target, next);
        } catch (err) {
          return { error: { type: 'invalidProperties', description: (err as Error).message } };
        }
        continue;
      }
      const parts = path.split('/');
      if (parts.length !== 2) return { error: { type: 'invalidPatch', description: `unsupported patch path "${path}"` } };
      const [container, rawToken] = parts;
      const token = decodePatchToken(rawToken);
      if (token === null || token.length === 0) return { error: { type: 'invalidPatch', description: `invalid patch token in "${path}"` } };
      if (value !== true && value !== null) return { error: { type: 'invalidPatch', description: 'patch value must be true or null' } };
      if (container === 'keywords') {
        if (token.length > 128 || KEYWORD_FORBIDDEN_RE.test(token)) return { error: { type: 'invalidProperties', description: `invalid keyword "${token}"` } };
        if (value === true) keywords[token] = true;
        else delete keywords[token];
      } else if (container === 'mailboxIds') {
        if (value === true) {
          if (!this.mailboxes.has(token)) return { error: { type: 'invalidProperties', description: `mailbox ${token} does not exist` } };
          mailboxIds[token] = true;
        } else {
          delete mailboxIds[token];
        }
      } else {
        return { error: { type: 'invalidPatch', description: `unsupported patch path "${path}"` } };
      }
    }
    if (Object.keys(mailboxIds).length === 0) return { error: { type: 'invalidProperties', description: 'an email must belong to at least one mailbox' } };
    const changed = !sameSet(Object.keys(keywords), Object.keys(rec.keywords)) || !sameSet(Object.keys(mailboxIds), Object.keys(rec.mailboxIds));
    rec.keywords = keywords;
    rec.mailboxIds = mailboxIds;
    return { changed };
  }

  private emailSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    const oldState = String(this.emailStateNum);
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    const updated: Record<string, null> = {};
    const notUpdated: Record<string, { type: string; description?: string }> = {};
    const destroyed: string[] = [];
    const notDestroyed: Record<string, { type: string; description?: string }> = {};

    if (args.create !== undefined) {
      if (typeof args.create !== 'object' || args.create === null || Array.isArray(args.create)) throw new MethodError('invalidArguments', 'create must be an object');
      for (const [clientId, spec] of Object.entries(args.create as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'create value must be an object' };
          continue;
        }
        try {
          const rec = this.createEmailFromSpec(spec);
          created[clientId] = { id: rec.id, blobId: rec.blobId, threadId: rec.threadId, size: rec.size };
        } catch (err) {
          notCreated[clientId] = { type: err instanceof MethodError ? err.type : 'invalidProperties', description: err instanceof Error ? err.message : 'create failed' };
        }
      }
    }

    if (args.update !== undefined) {
      if (typeof args.update !== 'object' || args.update === null || Array.isArray(args.update)) throw new MethodError('invalidArguments', 'update must be an object');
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
        if (res.changed) this.emailStateNum++;
      }
    }

    if (args.destroy !== undefined) {
      if (!Array.isArray(args.destroy)) throw new MethodError('invalidArguments', 'destroy must be an array');
      for (const id of args.destroy as string[]) {
        if (!this.emails.has(id)) {
          notDestroyed[id] = { type: 'notFound', description: 'email not found' };
          continue;
        }
        this.emails.delete(id);
        this.deletedIds.push(id);
        this.emailStateNum++;
        destroyed.push(id);
      }
    }

    return {
      accountId: this.accountId,
      oldState,
      newState: String(this.emailStateNum),
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
      ...(Object.keys(updated).length > 0 ? { updated } : {}),
      ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
      ...(destroyed.length > 0 ? { destroyed } : {}),
      ...(Object.keys(notDestroyed).length > 0 ? { notDestroyed } : {}),
    };
  }

  private emailImport(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    const oldState = String(this.emailStateNum);
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    if (args.emails !== undefined && typeof args.emails === 'object' && args.emails !== null) {
      for (const [clientId, spec] of Object.entries(args.emails as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null || typeof spec.blobId !== 'string' || !this.uploads.has(spec.blobId)) {
          notCreated[clientId] = { type: 'blobNotFound', description: 'unknown blobId' };
          continue;
        }
        const raw = this.uploads.get(spec.blobId) as string;
        try {
          const mailboxIds = this.normalizeMailboxIds(spec.mailboxIds);
          if (Object.keys(mailboxIds).length === 0) throw new MethodError('invalidProperties', 'an email needs a mailbox');
          const keywords = this.normalizeKeywords(spec.keywords);
          const id = this.nextEmailId();
          const now = new Date().toISOString();
          const rec: AgentFakeEmailRecord = {
            id,
            blobId: spec.blobId,
            threadId: `T${++this.threadCounter}`,
            mailboxIds,
            keywords,
            size: Buffer.byteLength(raw, 'utf8'),
            receivedAt: typeof spec.receivedAt === 'string' ? spec.receivedAt : now,
            sentAt: typeof spec.receivedAt === 'string' ? spec.receivedAt : now,
            messageId: [`<${id.toLowerCase()}@example.test>`],
            from: [{ email: this.username }],
            to: [],
            cc: [],
            bcc: [],
            subject: '',
            text: raw,
            preview: previewOf(raw),
            extraHeaders: {},
            attachments: [],
            inReplyTo: [],
            references: [],
          };
          this.emails.set(id, rec);
          this.emailStateNum++;
          created[clientId] = { id, blobId: rec.blobId, threadId: rec.threadId, size: rec.size };
        } catch (err) {
          notCreated[clientId] = { type: err instanceof MethodError ? err.type : 'invalidProperties', description: err instanceof Error ? err.message : 'import failed' };
        }
      }
    }
    return {
      accountId: this.accountId,
      oldState,
      newState: String(this.emailStateNum),
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
    };
  }

  // ---- threads ----

  private threadGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : null;
    if (ids === null) throw new MethodError('invalidArguments', 'Thread/get requires ids');
    const list: Array<{ id: string; emailIds: string[] }> = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const members = [...this.emails.values()].filter((e) => e.threadId === id).map((e) => e.id);
      if (members.length === 0) notFound.push(id);
      else list.push({ id, emailIds: members });
    }
    return { accountId: this.accountId, state: String(this.emailStateNum), list, notFound };
  }

  // ---- identities + submission ----

  private identityGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    if (!this.opts.submission) throw new MethodError('unknownMethod', 'submission is disabled on this fake server');
    const list = this.identities.map((i) => ({
      id: i.id,
      name: i.name,
      email: i.email,
      replyTo: i.replyTo.map((email) => ({ email })),
      bcc: i.bcc.map((email) => ({ email })),
      textSignature: '',
      htmlSignature: '',
      mayDelete: false,
      isDefault: i.isDefault,
    }));
    return { accountId: this.accountId, state: '1', list, notFound: [] };
  }

  private emailSubmissionSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.mutatingCalls++;
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    if (!this.opts.submission) {
      for (const clientId of Object.keys((args.create ?? {}) as Record<string, unknown>)) {
        notCreated[clientId] = { type: 'forbidden', description: 'submission is disabled on this fake server' };
      }
      return { accountId: this.accountId, notCreated };
    }
    if (args.create !== undefined && typeof args.create === 'object' && args.create !== null) {
      for (const [clientId, spec] of Object.entries(args.create as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'create value must be an object' };
          continue;
        }
        const identity = this.identities.find((i) => i.id === spec.identityId);
        if (!identity) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'unknown identityId' };
          continue;
        }
        const rec = typeof spec.emailId === 'string' ? this.emails.get(spec.emailId) : undefined;
        if (!rec) {
          notCreated[clientId] = { type: 'invalidEmail', description: 'emailId does not exist' };
          continue;
        }
        let rcpt: string[] = [];
        if (spec.envelope && Array.isArray(spec.envelope.rcptTo)) rcpt = spec.envelope.rcptTo.map((r: any) => String(r?.email ?? '').toLowerCase()).filter((s: string) => s.length > 0);
        if (rcpt.length === 0) rcpt = [...rec.to, ...rec.cc, ...rec.bcc].map((a) => a.email.toLowerCase());
        if (rcpt.length === 0) {
          notCreated[clientId] = { type: 'invalidEnvelope', description: 'no envelope recipients' };
          continue;
        }
        let sendAt: string | null = null;
        if (spec.sendAt !== undefined && spec.sendAt !== null) {
          if (!this.opts.futureRelease) {
            notCreated[clientId] = { type: 'forbiddenFrom', description: 'FUTURERELEASE is not supported by this server' };
            continue;
          }
          const ts = Date.parse(String(spec.sendAt));
          if (Number.isNaN(ts) || ts <= this.extra.now()) {
            notCreated[clientId] = { type: 'invalidProperties', description: 'sendAt must be in the future' };
            continue;
          }
          if (this.extra.maxDelayedSend !== null && ts - this.extra.now() > this.extra.maxDelayedSend * 1000) {
            notCreated[clientId] = { type: 'invalidProperties', description: 'sendAt is later than maxDelayedSend allows' };
            continue;
          }
          sendAt = new Date(ts).toISOString();
        }
        const submissionId = `sub${++this.submissionCounter}`;
        // Like a real server (RFC 8621 7.5), a submission leaves the email where it is.
        // Moving it to Sent and clearing $draft happen only through onSuccessUpdateEmail.
        const onSuccess = (args.onSuccessUpdateEmail as Record<string, Record<string, unknown>> | undefined)?.[`#${clientId}`];
        if (onSuccess && typeof onSuccess === 'object') {
          const res = this.applyEmailPatch(rec, onSuccess);
          if (res.error) throw new MethodError('invalidArguments', `onSuccessUpdateEmail: ${res.error.description ?? res.error.type}`);
          if (res.changed) this.emailStateNum++;
        }
        this.submissions.push({
          id: submissionId,
          emailId: rec.id,
          identityId: identity.id,
          envelope: spec.envelope ?? null,
          sendAt,
          createdAt: new Date().toISOString(),
          undoStatus: sendAt ? 'pending' : 'final',
        });
        created[clientId] = { id: submissionId, sendAt, undoStatus: sendAt ? 'pending' : 'final' };
      }
    }
    const updated: Record<string, null> = {};
    const notUpdated: Record<string, { type: string; description?: string }> = {};
    if (args.update !== undefined && typeof args.update === 'object' && args.update !== null) {
      for (const [id, patch] of Object.entries(args.update as Record<string, any>)) {
        const sub = this.submissions.find((x) => x.id === id);
        if (!sub) {
          notUpdated[id] = { type: 'notFound' };
          continue;
        }
        if (!patch || typeof patch !== 'object' || patch.undoStatus !== 'canceled' || Object.keys(patch).length !== 1) {
          notUpdated[id] = { type: 'invalidProperties', description: 'only undoStatus: "canceled" can be set' };
          continue;
        }
        const pending = sub.undoStatus === 'pending' && sub.sendAt !== null && Date.parse(sub.sendAt) > this.extra.now();
        if (!pending) {
          notUpdated[id] = { type: 'cannotUnsend', description: 'the message was already sent' };
          continue;
        }
        sub.undoStatus = 'canceled';
        updated[id] = null;
      }
    }
    return {
      accountId: this.accountId,
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
      ...(Object.keys(updated).length > 0 ? { updated } : {}),
      ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
    };
  }

  // ---- MDN (RFC 9007) ----

  private mdnParse(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    if (!this.extra.mdn) throw new MethodError('unknownMethod', 'MDN is disabled on this fake server');
    if (!Array.isArray(args.blobIds)) throw new MethodError('invalidArguments', 'blobIds must be an array');
    const parsed: Record<string, unknown> = {};
    const notParsable: string[] = [];
    const notFound: string[] = [];
    for (const blobId of args.blobIds as string[]) {
      const rec = [...this.emails.values()].find((e) => e.blobId === blobId);
      if (!rec) notFound.push(blobId);
      else if (!rec.mdnFor) notParsable.push(blobId);
      else {
        parsed[blobId] = {
          forEmailId: null,
          subject: rec.subject,
          textBody: rec.text,
          reportingUA: 'fake-mua',
          disposition: { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: rec.mdnFor.disposition ?? 'displayed' },
          finalRecipient: `rfc822; ${rec.from[0]?.email ?? ''}`,
          originalMessageId: rec.mdnFor.originalMessageId,
        };
      }
    }
    return {
      accountId: this.accountId,
      ...(Object.keys(parsed).length > 0 ? { parsed } : {}),
      ...(notParsable.length > 0 ? { notParsable } : {}),
      ...(notFound.length > 0 ? { notFound } : {}),
    };
  }

  // ---- contacts ----

  private contactQuery(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    if (!this.opts.contacts) throw new MethodError('unknownMethod', 'contacts are disabled on this fake server');
    const text = typeof args.filter?.text === 'string' ? args.filter.text.toLowerCase() : '';
    let list = [...this.contacts];
    if (text.length > 0) {
      const tokens = text.split(/\s+/).filter((t: string) => t.length > 0);
      list = list.filter((c) => {
        const hay = `${c.name} ${c.emails.join(' ')}`.toLowerCase();
        return tokens.every((t: string) => hay.includes(t));
      });
    }
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 500) : 500;
    return { accountId: this.accountId, queryState: '1', canCalculateChanges: false, position: 0, ids: list.slice(0, limit).map((c) => c.id), limit, total: list.length };
  }

  private contactGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    if (!this.opts.contacts) throw new MethodError('unknownMethod', 'contacts are disabled on this fake server');
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [...this.contacts.map((c) => c.id)];
    const list: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const c = this.contacts.find((x) => x.id === id);
      if (!c) {
        notFound.push(id);
        continue;
      }
      list.push({ id: c.id, name: c.name, emails: c.emails.map((value) => ({ value })) });
    }
    return { accountId: this.accountId, state: '1', list, notFound };
  }

  // ---- calendar ----

  private requireCalendars(): void {
    if (!this.opts.calendars) throw new MethodError('unknownMethod', 'calendars are disabled on this fake server');
  }

  private calendarGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requireCalendars();
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : null;
    const list = this.calendarList.filter((c) => ids === null || ids.includes(c.id)).map((c) => ({ ...c, myRights: { ...c.myRights } }));
    const notFound = ids ? ids.filter((id) => !this.calendarList.some((c) => c.id === id)) : [];
    return { accountId: this.accountId, state: '1', list, notFound };
  }

  /** Instants [start, end) of an event's first instance, by the fake's own zone arithmetic. */
  private eventSpan(e: AgentFakeEvent): { start: number; end: number } | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(String(e.start ?? ''));
    if (!m) return null;
    const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const zone = e.showWithoutTime ? 'UTC' : typeof e.timeZone === 'string' && e.timeZone ? e.timeZone : 'UTC';
    const start = fakeWallToUtc(wall, zone);
    const d = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(e.duration ?? 'PT0S'));
    const ms = d ? (((Number(d[1] ?? 0) * 7 + Number(d[2] ?? 0)) * 24 + Number(d[3] ?? 0)) * 60 + Number(d[4] ?? 0)) * 60_000 + Number(d[5] ?? 0) * 1000 : 0;
    return { start, end: start + ms };
  }

  private calendarEventQuery(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requireCalendars();
    let list = [...this.events];
    const after = typeof args.filter?.after === 'string' ? Date.parse(args.filter.after) : null;
    const before = typeof args.filter?.before === 'string' ? Date.parse(args.filter.before) : null;
    const uid = typeof args.filter?.uid === 'string' ? args.filter.uid : null;
    if (uid !== null) list = list.filter((e) => e.uid === uid);
    list = list.filter((e) => {
      const span = this.eventSpan(e);
      if (!span) return false;
      const repeats = Array.isArray(e.recurrenceRules) && e.recurrenceRules.length > 0;
      // A repeating event may have an instance in any later window (no expansion here).
      if (after !== null && !Number.isNaN(after) && !repeats && !(span.end > after || (span.end === span.start && span.start >= after))) return false;
      if (before !== null && !Number.isNaN(before) && !(span.start < before)) return false;
      return true;
    });
    list.sort((a, b) => (this.eventSpan(a)?.start ?? 0) - (this.eventSpan(b)?.start ?? 0));
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(args.limit, 1000) : 1000;
    return { accountId: this.accountId, queryState: '1', canCalculateChanges: false, position: 0, ids: list.slice(0, limit).map((e) => e.id), limit, total: list.length };
  }

  private calendarEventGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requireCalendars();
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : [...this.events.map((e) => e.id)];
    const list: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const e = this.events.find((x) => x.id === id);
      if (!e) {
        notFound.push(id);
        continue;
      }
      list.push(structuredClone(e));
    }
    return { accountId: this.accountId, state: '1', list, notFound };
  }

  /** Checks the JSCalendar shape the real server needs; returns a reason when it would refuse. */
  private invalidEvent(e: Record<string, any>): string | null {
    if ('end' in e || 'attendees' in e || 'location' in e) return 'not JSCalendar: use duration, participants and locations';
    if (typeof e.start !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(e.start)) return 'start must be a LocalDateTime';
    if (e.duration !== undefined && (typeof e.duration !== 'string' || !/^P(?:\d+W)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/.test(e.duration))) return 'duration is not valid';
    if (e.timeZone !== undefined && e.timeZone !== null) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: e.timeZone });
      } catch {
        return 'unknown timeZone';
      }
    }
    if (!e.calendarIds || typeof e.calendarIds !== 'object' || Object.keys(e.calendarIds).length === 0) return 'calendarIds is required';
    for (const id of Object.keys(e.calendarIds)) {
      const cal = this.calendarList.find((c) => c.id === id);
      if (!cal) return `unknown calendar ${id}`;
      if (!cal.myRights.mayWriteAll && !cal.myRights.mayWriteOwn) return `calendar ${id} is read-only`;
    }
    return null;
  }

  private calendarEventSet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requireCalendars();
    this.mutatingCalls++;
    this.calendarSets.push({ args: structuredClone(args), sendSchedulingMessages: args.sendSchedulingMessages });
    const created: Record<string, unknown> = {};
    const notCreated: Record<string, { type: string; description?: string }> = {};
    const updated: Record<string, unknown> = {};
    const notUpdated: Record<string, { type: string; description?: string }> = {};
    const destroyed: string[] = [];
    const notDestroyed: Record<string, { type: string; description?: string }> = {};
    if (args.create && typeof args.create === 'object') {
      for (const [clientId, spec] of Object.entries(args.create as Record<string, any>)) {
        if (typeof spec !== 'object' || spec === null) {
          notCreated[clientId] = { type: 'invalidProperties', description: 'not an object' };
          continue;
        }
        const why = this.invalidEvent(spec);
        if (why) {
          notCreated[clientId] = { type: 'invalidProperties', description: why };
          continue;
        }
        const id = `ev${++this.eventCounter}`;
        const ev: AgentFakeEvent = { ...structuredClone(spec), id, uid: typeof spec.uid === 'string' ? spec.uid : `fake-uid-${id}` };
        this.events.push(ev);
        created[clientId] = { id, uid: ev.uid };
      }
    }
    if (args.update && typeof args.update === 'object') {
      for (const [id, patch] of Object.entries(args.update as Record<string, any>)) {
        const i = this.events.findIndex((e) => e.id === id);
        if (i < 0) {
          notUpdated[id] = { type: 'notFound' };
          continue;
        }
        const next: Record<string, any> = structuredClone(this.events[i]);
        for (const [path, value] of Object.entries(patch as Record<string, unknown>)) {
          const parts = path.split('/').map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
          let o: Record<string, any> = next;
          for (const p of parts.slice(0, -1)) {
            if (!o[p] || typeof o[p] !== 'object') o[p] = {};
            o = o[p];
          }
          const last = parts[parts.length - 1];
          if (value === null) delete o[last];
          else o[last] = structuredClone(value);
        }
        const why = this.invalidEvent(next);
        if (why) {
          notUpdated[id] = { type: 'invalidProperties', description: why };
          continue;
        }
        this.events[i] = next as AgentFakeEvent;
        updated[id] = null;
      }
    }
    if (Array.isArray(args.destroy)) {
      for (const id of args.destroy as string[]) {
        const i = this.events.findIndex((e) => e.id === id);
        if (i < 0) notDestroyed[id] = { type: 'notFound' };
        else {
          this.events.splice(i, 1);
          destroyed.push(id);
        }
      }
    }
    return {
      accountId: this.accountId,
      oldState: '1',
      newState: '2',
      ...(Object.keys(created).length > 0 ? { created } : {}),
      ...(Object.keys(notCreated).length > 0 ? { notCreated } : {}),
      ...(Object.keys(updated).length > 0 ? { updated } : {}),
      ...(Object.keys(notUpdated).length > 0 ? { notUpdated } : {}),
      ...(destroyed.length > 0 ? { destroyed } : {}),
      ...(Object.keys(notDestroyed).length > 0 ? { notDestroyed } : {}),
    };
  }

  /** CalendarEvent/parse: a small iCalendar reader of the fake's own (first VEVENT only). */
  private calendarEventParse(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requireCalendars();
    if (!this.calendarOpts.parse) throw new MethodError('unknownMethod', 'calendars:parse is disabled on this fake server');
    const parsed: Record<string, unknown> = {};
    const notParsable: string[] = [];
    const notFound: string[] = [];
    for (const blobId of (Array.isArray(args.blobIds) ? args.blobIds : []) as string[]) {
      const text = this.blobContent(blobId);
      if (text === null) {
        notFound.push(blobId);
        continue;
      }
      const ev = fakeParseIcs(text);
      if (!ev) notParsable.push(blobId);
      else parsed[blobId] = [ev];
    }
    return { accountId: this.accountId, parsed, notParsable, notFound };
  }

  private requirePrincipals(): void {
    if (!this.calendarOpts.principals) throw new MethodError('unknownMethod', 'principals are disabled on this fake server');
  }

  private principalQuery(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requirePrincipals();
    const email = typeof args.filter?.email === 'string' ? args.filter.email.toLowerCase() : null;
    const ids = this.principals.filter((p) => email === null || p.email === email).map((p) => p.id);
    return { accountId: this.accountId, queryState: '1', canCalculateChanges: false, position: 0, ids, total: ids.length };
  }

  private principalGet(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requirePrincipals();
    const ids = Array.isArray(args.ids) ? (args.ids as string[]) : this.principals.map((p) => p.id);
    const list = this.principals.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, type: 'individual', name: p.name, email: p.email }));
    return { accountId: this.accountId, state: '1', list, notFound: ids.filter((id) => !this.principals.some((p) => p.id === id)) };
  }

  private principalAvailability(args: Record<string, any>): Record<string, any> {
    this.requireAccount(args);
    this.requirePrincipals();
    if (!this.calendarOpts.availability) throw new MethodError('unknownMethod', 'principals:availability is disabled on this fake server');
    const p = this.principals.find((x) => x.id === args.id);
    if (!p) throw new MethodError('notFound', 'unknown principal');
    const from = Date.parse(String(args.utcStart));
    const to = Date.parse(String(args.utcEnd));
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new MethodError('invalidArguments', 'utcStart/utcEnd');
    let busy: Array<{ start: number; end: number }>;
    if (p.busy) busy = p.busy.map((b) => ({ start: Date.parse(b.utcStart), end: Date.parse(b.utcEnd) }));
    else {
      // The owner: busy from non-repeating events that are not free or cancelled.
      busy = this.events
        .filter((e) => e.freeBusyStatus !== 'free' && e.status !== 'cancelled' && !(Array.isArray(e.recurrenceRules) && e.recurrenceRules.length))
        .map((e) => this.eventSpan(e))
        .filter((s): s is { start: number; end: number } => s !== null);
    }
    const list = busy
      .filter((b) => b.end > from && b.start < to)
      .map((b) => ({ utcStart: new Date(b.start).toISOString().replace(/\.\d+Z$/, 'Z'), utcEnd: new Date(b.end).toISOString().replace(/\.\d+Z$/, 'Z'), busyStatus: 'confirmed' }));
    return { list };
  }
}

/** Wall-clock ms (as if UTC) in `zone` to the real instant, by the offset at that moment. */
function fakeWallToUtc(wall: number, zone: string): number {
  if (zone === 'UTC' || zone === 'Etc/UTC') return wall;
  const offsetAt = (ms: number) => {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
    const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
    return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - ms;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

/** The fake's own iCalendar reader: enough for invitation tests (UTC, TZID or DATE times). */
function fakeParseIcs(text: string): Record<string, any> | null {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const begin = lines.findIndex((l) => l.trim() === 'BEGIN:VEVENT');
  if (begin < 0) return null;
  const end = lines.findIndex((l, i) => i > begin && l.trim() === 'END:VEVENT');
  const props = lines.slice(begin + 1, end < 0 ? undefined : end).map((l) => {
    const i = l.indexOf(':');
    const head = l.slice(0, i).split(';');
    const params: Record<string, string> = {};
    for (const h of head.slice(1)) {
      const [k, v] = h.split('=');
      params[k.toUpperCase()] = (v ?? '').replace(/^"|"$/g, '');
    }
    return { name: head[0].toUpperCase(), params, value: l.slice(i + 1) };
  });
  const get = (n: string) => props.find((p) => p.name === n);
  const unesc = (v: string) => v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
  const time = (p: { params: Record<string, string>; value: string } | undefined) => {
    if (!p) return null;
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(p.value.trim());
    if (!m) return null;
    const local = `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}`;
    const allDay = m[4] === undefined;
    const zone = allDay ? null : m[7] ? 'Etc/UTC' : p.params.TZID ?? null;
    return { local, zone, allDay, wall: Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) };
  };
  const s = time(get('DTSTART'));
  if (!s) return null;
  const e = time(get('DTEND'));
  const ev: Record<string, any> = { '@type': 'Event', uid: get('UID')?.value.trim(), title: unesc(get('SUMMARY')?.value ?? ''), start: s.local, timeZone: s.zone, showWithoutTime: s.allDay };
  const methodLine = lines.find((l) => /^METHOD:/i.test(l));
  if (methodLine) ev.method = methodLine.slice(7).trim().toLowerCase();
  if (e) {
    const ms = s.allDay ? e.wall - s.wall : fakeWallToUtc(e.wall, e.zone ?? 'UTC') - fakeWallToUtc(s.wall, s.zone ?? 'UTC');
    const mins = Math.round(ms / 60_000);
    ev.duration = s.allDay ? `P${Math.round(ms / 86_400_000)}D` : `PT${Math.floor(mins / 60) ? `${Math.floor(mins / 60)}H` : ''}${mins % 60 ? `${mins % 60}M` : ''}` || 'PT0S';
    if (ev.duration === 'PT') ev.duration = 'PT0S';
  }
  const loc = get('LOCATION');
  if (loc) ev.locations = { l1: { '@type': 'Location', name: unesc(loc.value) } };
  const desc = get('DESCRIPTION');
  if (desc) ev.description = unesc(desc.value);
  const seq = get('SEQUENCE');
  if (seq) ev.sequence = Number(seq.value);
  const participants: Record<string, any> = {};
  const org = get('ORGANIZER');
  if (org) {
    const email = org.value.replace(/^mailto:/i, '').toLowerCase();
    participants.organizer = { '@type': 'Participant', email, sendTo: { imip: `mailto:${email}` }, roles: { owner: true }, ...(org.params.CN ? { name: org.params.CN } : {}) };
    ev.replyTo = { imip: `mailto:${email}` };
  }
  let n = 0;
  for (const a of props.filter((p) => p.name === 'ATTENDEE')) {
    const email = a.value.replace(/^mailto:/i, '').toLowerCase();
    if (participants.organizer?.email === email) {
      participants.organizer.roles.attendee = true;
      continue;
    }
    participants[`a${++n}`] = { '@type': 'Participant', email, sendTo: { imip: `mailto:${email}` }, roles: { attendee: true }, participationStatus: (a.params.PARTSTAT ?? 'NEEDS-ACTION').toLowerCase(), ...(a.params.CN ? { name: a.params.CN } : {}) };
  }
  if (Object.keys(participants).length) ev.participants = participants;
  return ev;
}
