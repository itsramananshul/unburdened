// Small JMAP client (session discovery, Mailbox, Email query/get/changes/set).
// No secrets are ever included in error messages or logs.

import {
  CORE_CAPABILITY,
  MAIL_CAPABILITY,
  type ChangesResult,
  type GetResult,
  type JmapEmail,
  type JmapMailbox,
  type JmapPatch,
  type JmapSession,
  type QueryResult,
} from './types.ts';

/** Upper bound for one body value fetched with Email/get, so a huge message cannot exhaust memory. */
const MAX_BODY_VALUE_BYTES = 2_000_000;

export type JmapAuth = { type: 'basic'; username: string; password: string } | { type: 'bearer'; token: string };

export class JmapHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'JmapHttpError';
    this.status = status;
  }
}

/** A method-level JMAP error, e.g. {"type": "cannotCalculateChanges"} or a SetError. */
export class JmapMethodError extends Error {
  type: string;
  method: string;
  constructor(type: string, method: string, description?: string) {
    super(`${method} failed: ${type}${description ? ` (${description})` : ''}`);
    this.name = 'JmapMethodError';
    this.type = type;
    this.method = method;
  }
}

export function isCannotCalculateChanges(err: unknown): boolean {
  return err instanceof JmapMethodError && err.type === 'cannotCalculateChanges';
}

export interface JmapClientOptions {
  /** Server base URL, e.g. https://mail.example.com (the session URL is discovered from it). */
  baseUrl: string;
  auth: JmapAuth;
  /** Explicit account id; otherwise the primary mail account from the session. */
  accountId?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** RFC 6901 escaping for one token of a JMAP patch path (without the leading slash). */
export function escapePointerToken(token: string): string {
  return token.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** JMAP patch adding (value true) or removing (value null) a keyword. */
export function keywordPatch(keyword: string, add: boolean): [string, boolean | null] {
  return [`keywords/${escapePointerToken(keyword)}`, add ? true : null];
}

/** JMAP patch adding (value true) or removing (value null) a mailbox membership. */
export function mailboxPatch(mailboxId: string, add: boolean): [string, boolean | null] {
  return [`mailboxIds/${escapePointerToken(mailboxId)}`, add ? true : null];
}

type MethodCall = [string, Record<string, unknown>, string];
type MethodResponse = [string, Record<string, unknown>, string];

export class JmapClient {
  private readonly baseUrl: string;
  private readonly auth: JmapAuth;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly accountIdOverride: string | null;
  private session: JmapSession | null = null;
  private callCounter = 0;
  private primaryAccountId: string | null = null;

  constructor(opts: JmapClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.auth = opts.auth;
    this.accountIdOverride = opts.accountId ?? null;
    this.timeoutMs = opts.timeoutMs ?? 20000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private authHeaderValue(): string {
    if (this.auth.type === 'basic') {
      return 'Basic ' + Buffer.from(`${this.auth.username}:${this.auth.password}`, 'utf8').toString('base64');
    }
    return 'Bearer ' + this.auth.token;
  }

  private async httpJson(url: string, init: { method: string; body?: string | Uint8Array; headers?: Record<string, string>; what: string }): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: this.authHeaderValue(),
      Accept: 'application/json',
      ...(init.headers ?? {}),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: init.method,
        headers,
        body: init.body as BodyInit | undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const reason = e.name === 'TimeoutError' || e.name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : `network error: ${e.message}`;
      throw new Error(`JMAP ${init.what} failed: ${reason}`);
    }
    if (!res.ok) {
      // Drain the body but never surface it: it may echo request details.
      await res.arrayBuffer().catch(() => undefined);
      throw new JmapHttpError(res.status, `JMAP ${init.what} failed: HTTP ${res.status}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new JmapHttpError(res.status, `JMAP ${init.what} failed: response is not JSON`);
    }
    return data;
  }

  async getSession(force = false): Promise<JmapSession> {
    if (this.session && !force) return this.session;
    let data: unknown;
    try {
      data = await this.httpJson(`${this.baseUrl}/.well-known/jmap`, { method: 'GET', what: 'session discovery' });
    } catch (err) {
      if (err instanceof JmapHttpError && err.status === 404) {
        data = await this.httpJson(`${this.baseUrl}/jmap/session`, { method: 'GET', what: 'session discovery' });
      } else {
        throw err;
      }
    }
    const s = data as Partial<JmapSession>;
    if (!s || typeof s !== 'object' || typeof s.apiUrl !== 'string' || !s.accounts || typeof s.accounts !== 'object') {
      throw new Error('JMAP session response is missing required fields');
    }
    this.session = s as JmapSession;
    return this.session;
  }

  async accountId(): Promise<string> {
    if (this.accountIdOverride) return this.accountIdOverride;
    if (this.primaryAccountId) return this.primaryAccountId;
    const session = await this.getSession();
    const id = session.primaryAccounts?.[MAIL_CAPABILITY] ?? Object.keys(session.accounts)[0];
    if (!id || !(id in session.accounts)) {
      throw new Error('JMAP session has no mail account');
    }
    this.primaryAccountId = id;
    return id;
  }

  private using(): string[] {
    return [CORE_CAPABILITY, MAIL_CAPABILITY];
  }

  /**
   * Open the EventSource push stream. Handles both raw eventSourceUrl and the
   * RFC 8620 URI template form containing {types}, {closeafter} and {ping}.
   */
  async eventSourceRequest(
    types: string[],
    opts: { pingSeconds?: number; closeAfter?: boolean },
    signal: AbortSignal,
  ): Promise<Response> {
    const session = await this.getSession();
    if (!session.eventSourceUrl) throw new Error('JMAP session has no eventSourceUrl');
    let raw = session.eventSourceUrl;
    const ping = opts.pingSeconds ?? 0;
    if (/\{(types|closeafter|ping)\}/.test(raw)) {
      raw = raw
        .replace('{types}', types.join(','))
        .replace('{closeafter}', opts.closeAfter ? 'state' : 'no')
        .replace('{ping}', String(ping));
    }
    const url = new URL(raw);
    if (!url.searchParams.has('types')) url.searchParams.set('types', types.join(','));
    if (!url.searchParams.has('closeafter')) url.searchParams.set('closeafter', opts.closeAfter ? 'state' : 'no');
    if (!url.searchParams.has('ping')) url.searchParams.set('ping', String(ping));
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: this.authHeaderValue(), Accept: 'text/event-stream' },
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new Error(`JMAP event source connection failed: ${(err as Error).message}`);
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new JmapHttpError(res.status, `JMAP event source failed: HTTP ${res.status}`);
    }
    return res;
  }

  /** Send one or more method calls in a single JMAP request. */
  async request(methodCalls: MethodCall[], using?: string[]): Promise<MethodResponse[]> {
    const session = await this.getSession();
    const payload = JSON.stringify({ using: using ?? this.using(), methodCalls });
    const data = (await this.httpJson(session.apiUrl, {
      method: 'POST',
      body: payload,
      headers: { 'Content-Type': 'application/json' },
      what: `request (${methodCalls.map((m) => m[0]).join(', ')})`,
    })) as { methodResponses?: unknown };
    if (!data || !Array.isArray(data.methodResponses)) {
      throw new Error('JMAP response is missing methodResponses');
    }
    return data.methodResponses as MethodResponse[];
  }

  /** Send one method call and return its response arguments; throws JmapMethodError on method errors. */
  async call(method: string, args: Record<string, unknown>, using?: string[]): Promise<Record<string, any>> {
    const callId = `c${++this.callCounter}`;
    const responses = await this.request([[method, args, callId]], using);
    const res = responses.find((r) => r[2] === callId) ?? responses[0];
    if (!res) throw new Error(`JMAP ${method}: empty response`);
    const [name, resArgs] = res;
    if (name === 'error') {
      throw new JmapMethodError(String(resArgs?.type ?? 'unknown'), method, typeof resArgs?.description === 'string' ? resArgs.description : undefined);
    }
    if (name !== method) {
      throw new JmapMethodError(`unexpected method response ${name}`, method);
    }
    return resArgs as Record<string, any>;
  }

  // ---- Mailbox ----

  async getMailboxes(): Promise<{ state: string; mailboxes: JmapMailbox[] }> {
    const args = await this.call('Mailbox/get', {
      accountId: await this.accountId(),
      ids: null,
      properties: ['id', 'name', 'parentId', 'role', 'sortOrder', 'totalEmails', 'unreadEmails'],
    });
    return { state: String(args.state), mailboxes: (args.list ?? []) as JmapMailbox[] };
  }

  async getMailboxState(): Promise<string> {
    const args = await this.call('Mailbox/get', { accountId: await this.accountId(), ids: [], properties: ['id'] });
    return String(args.state);
  }

  async getMailboxChanges(sinceState: string, maxChanges?: number): Promise<ChangesResult> {
    const args: Record<string, unknown> = { accountId: await this.accountId(), sinceState };
    if (maxChanges !== undefined) args.maxChanges = maxChanges;
    const res = await this.call('Mailbox/changes', args);
    return normalizeChanges(res);
  }

  async createMailbox(input: { name: string; parentId?: string | null }): Promise<JmapMailbox> {
    const create: Record<string, unknown> = { name: input.name };
    if (input.parentId) create.parentId = input.parentId;
    const args = await this.call('Mailbox/set', {
      accountId: await this.accountId(),
      create: { new1: create },
    });
    const notCreated = args.notCreated as Record<string, { type?: string; description?: string }> | undefined;
    if (notCreated && notCreated.new1) {
      throw new JmapMethodError(String(notCreated.new1.type ?? 'unknown'), 'Mailbox/set', notCreated.new1.description);
    }
    const created = args.created as Record<string, JmapMailbox> | undefined;
    const mb = created?.new1;
    if (!mb || typeof mb.id !== 'string') {
      throw new Error('Mailbox/set did not return the created mailbox');
    }
    return { ...mb, name: input.name, parentId: input.parentId ?? null, role: null };
  }

  // ---- Email ----

  async queryEmails(input: {
    filter?: Record<string, unknown>;
    sort?: { property: string; isAscending?: boolean }[];
    limit?: number;
    position?: number;
    calculateTotal?: boolean;
  } = {}): Promise<QueryResult> {
    const args: Record<string, unknown> = { accountId: await this.accountId() };
    if (input.filter !== undefined) args.filter = input.filter;
    if (input.sort !== undefined) args.sort = input.sort;
    if (input.limit !== undefined) args.limit = input.limit;
    if (input.position !== undefined) args.position = input.position;
    if (input.calculateTotal !== undefined) args.calculateTotal = input.calculateTotal;
    const res = await this.call('Email/query', args);
    return {
      accountId: String(res.accountId),
      queryState: String(res.queryState),
      canCalculateChanges: Boolean(res.canCalculateChanges),
      position: typeof res.position === 'number' ? res.position : (input.position ?? 0),
      ids: Array.isArray(res.ids) ? (res.ids as string[]) : [],
      ...(typeof res.total === 'number' ? { total: res.total } : {}),
      ...(typeof res.limit === 'number' ? { limit: res.limit } : {}),
    };
  }

  async getEmails(ids: string[], properties: string[]): Promise<GetResult<JmapEmail> & { notFound: string[] }> {
    const args: Record<string, unknown> = { accountId: await this.accountId(), ids, properties };
    // RFC 8621 4.2: bodyValues stays empty unless the request asks for the values. textBody
    // falls back to the HTML part when a message has no plain text, so this covers both.
    if (properties.includes('bodyValues')) {
      args.fetchTextBodyValues = true;
      args.maxBodyValueBytes = MAX_BODY_VALUE_BYTES;
    }
    const res = await this.call('Email/get', args);
    return {
      state: String(res.state),
      list: (res.list ?? []) as JmapEmail[],
      notFound: (res.notFound ?? []) as string[],
    };
  }

  async getEmailState(): Promise<string> {
    const args = await this.call('Email/get', { accountId: await this.accountId(), ids: [], properties: ['id'] });
    return String(args.state);
  }

  async getEmailChanges(sinceState: string, maxChanges?: number): Promise<ChangesResult> {
    const args: Record<string, unknown> = { accountId: await this.accountId(), sinceState };
    if (maxChanges !== undefined) args.maxChanges = maxChanges;
    const res = await this.call('Email/changes', args);
    return normalizeChanges(res);
  }

  /** Upload a raw blob (e.g. an RFC 5322 message) and return its blob id. */
  async uploadBlob(data: Uint8Array, contentType: string): Promise<{ blobId: string; size: number }> {
    const session = await this.getSession();
    if (!session.uploadUrl) throw new Error('JMAP session has no uploadUrl');
    const url = session.uploadUrl.replace('{accountId}', encodeURIComponent(await this.accountId()));
    const res = (await this.httpJson(url, {
      method: 'POST',
      body: data,
      headers: { 'Content-Type': contentType },
      what: 'blob upload',
    })) as { blobId?: unknown; size?: unknown };
    if (typeof res?.blobId !== 'string' || res.blobId.length === 0) {
      throw new Error('JMAP blob upload response is missing blobId');
    }
    return { blobId: res.blobId, size: typeof res.size === 'number' ? res.size : data.byteLength };
  }

  /**
   * Download one blob (an attachment or inline part) through the session's downloadUrl
   * template. Refuses bodies larger than maxBytes. The server's Content-Type is returned as
   * given; callers decide how (and whether) to show it.
   */
  async downloadBlob(blobId: string, opts: { name?: string; type?: string; maxBytes?: number } = {}): Promise<{ data: Uint8Array; type: string }> {
    const session = await this.getSession();
    if (!session.downloadUrl) throw new Error('JMAP session has no downloadUrl');
    const url = session.downloadUrl
      .replace('{accountId}', encodeURIComponent(await this.accountId()))
      .replace('{blobId}', encodeURIComponent(blobId))
      .replace('{type}', encodeURIComponent(opts.type || 'application/octet-stream'))
      .replace('{name}', encodeURIComponent(opts.name || 'file'));
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: this.authHeaderValue() },
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 60000)),
      });
    } catch (err) {
      const e = err as Error;
      const reason = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timed out' : `network error: ${e.message}`;
      throw new Error(`JMAP blob download failed: ${reason}`);
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new JmapHttpError(res.status, `JMAP blob download failed: HTTP ${res.status}`);
    }
    const max = opts.maxBytes ?? 50 * 1024 * 1024;
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > max) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error('JMAP blob download failed: the file is too large');
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > max) throw new Error('JMAP blob download failed: the file is too large');
    return { data: buf, type: res.headers.get('content-type') ?? 'application/octet-stream' };
  }

  /** Import an uploaded RFC 5322 message as a new email (RFC 8621 Email/import). Never sends mail. */
  async importEmail(input: {
    blobId: string;
    mailboxIds: Record<string, true>;
    keywords?: Record<string, true>;
    receivedAt?: string;
  }): Promise<{ id: string; blobId: string | null; threadId: string | null; size: number | null }> {
    const emailSpec: Record<string, unknown> = { blobId: input.blobId, mailboxIds: input.mailboxIds };
    if (input.keywords && Object.keys(input.keywords).length > 0) emailSpec.keywords = input.keywords;
    if (input.receivedAt !== undefined) emailSpec.receivedAt = input.receivedAt;
    const args = await this.call('Email/import', {
      accountId: await this.accountId(),
      emails: { new1: emailSpec },
    });
    const notCreated = args.notCreated as Record<string, { type?: string; description?: string }> | undefined;
    if (notCreated && notCreated.new1) {
      throw new JmapMethodError(String(notCreated.new1.type ?? 'unknown'), 'Email/import', notCreated.new1.description);
    }
    const created = args.created as Record<string, { id?: unknown; blobId?: unknown; threadId?: unknown; size?: unknown }> | undefined;
    const c = created?.new1;
    if (!c || typeof c.id !== 'string') throw new Error('Email/import did not return the created email');
    return {
      id: c.id,
      blobId: typeof c.blobId === 'string' ? c.blobId : null,
      threadId: typeof c.threadId === 'string' ? c.threadId : null,
      size: typeof c.size === 'number' ? c.size : null,
    };
  }

  /** Apply a JMAP patch to one email. Throws JmapMethodError (SetError type) if the server rejects it. */
  async patchEmail(id: string, patch: JmapPatch): Promise<{ oldState: string; newState: string }> {
    const args = await this.call('Email/set', {
      accountId: await this.accountId(),
      update: { [id]: patch },
    });
    const notUpdated = args.notUpdated as Record<string, { type?: string; description?: string }> | undefined;
    if (notUpdated && notUpdated[id]) {
      throw new JmapMethodError(String(notUpdated[id].type ?? 'unknown'), 'Email/set', notUpdated[id].description);
    }
    const updated = args.updated as Record<string, unknown> | undefined;
    if (!updated || !(id in updated)) {
      throw new JmapMethodError('notUpdated', 'Email/set', 'server did not report the email as updated');
    }
    return { oldState: String(args.oldState), newState: String(args.newState) };
  }
}

function normalizeChanges(res: Record<string, any>): ChangesResult {
  const arr = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
  return {
    oldState: String(res.oldState),
    newState: String(res.newState),
    hasMoreChanges: Boolean(res.hasMoreChanges),
    created: arr(res.created),
    updated: arr(res.updated),
    destroyed: arr(res.destroyed),
  };
}
