// JMAP implementation of AgentMailStore: everything the agent layer needs beyond the
// committed MailStore interface (search, threads, drafts, sending, mailbox management,
// contacts, calendar). The existing JmapClient and JmapMailStore are reused as-is.
//
// Assumed contracts (documented in docs-agent.md):
//  - Sending: Identity/get + Email/set (create draft in Drafts) + EmailSubmission/set
//    (RFC 8621 submission, optional RFC 4865 sendAt via FUTURERELEASE).
//  - Contacts: urn:ietf:params:jmap:contacts Contact/query + Contact/get.
//  - Calendar: urn:ietf:params:jmap:calendars CalendarEvent/query|get|set.
// When a server lacks these capabilities the matching methods fail cleanly or report
// `false` from capabilities().

import type { AppConfig, EnvMap } from '../../config.ts';
import type {
  AgentCalendarEvent,
  AgentCapabilities,
  AgentContactMatch,
  AgentContactResolution,
  AgentCreateEventInput,
  AgentEmailFilter,
  AgentEmailSearchResult,
  AgentEventRange,
  AgentIdentity,
  AgentMailStore,
  AgentSubmitEmailInput,
  AgentSubmitEmailResult,
  CreateDraftInput,
  CreateDraftResult,
} from '../../agent/mail-access.ts';
import type { ClassificationEmail, EmailMeta } from '../../mail/email.ts';
import type {
  CreateEmailInput,
  EmailQuery,
  EmailQueryResult,
  GetEmailsOptions,
  GetEmailsResult,
  KeywordChange,
  Mailbox,
  MailStore,
  MailWatchOptions,
  MailWatcher,
  StateChanges,
} from '../mail-store.ts';
import { randomUUID } from 'node:crypto';
import { eventViews, firstView, locationOf, participantEmail, participantId } from '../../calendar/jscal.ts';
import { formatDuration, formatLocal, utcToLocalMs } from '../../calendar/time.ts';
import { JmapClient, JmapMethodError, type JmapAuth } from './client.ts';
import { headerPropertyName } from './convert.ts';
import { JmapMailStore, buildJmapAuth } from './store.ts';
import type { JmapMailbox } from './types.ts';

export const CONTACTS_CAPABILITY = 'urn:ietf:params:jmap:contacts';
export const CALENDARS_CAPABILITY = 'urn:ietf:params:jmap:calendars';
export const SUBMISSION_CAPABILITY = 'urn:ietf:params:jmap:submission';
const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';

function parseAddress(value: string): { name?: string; email: string } {
  const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(value);
  if (m) {
    const name = m[1].replace(/^"|"$/g, '').trim();
    return name.length > 0 ? { name, email: m[2].trim().toLowerCase() } : { email: m[2].trim().toLowerCase() };
  }
  return { email: value.trim().toLowerCase() };
}

function addressStrings(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const entry of list) {
    if (typeof entry === 'string' && entry.trim().length > 0) out.push(entry.trim());
    else if (entry && typeof entry === 'object') {
      const e = entry as Record<string, unknown>;
      const email = typeof e.email === 'string' ? e.email : typeof e.value === 'string' ? e.value : null;
      if (email && email.trim().length > 0) out.push(email.trim());
    }
  }
  return out;
}

function setError(notCreated: unknown, key: string, method: string): JmapMethodError | null {
  if (!notCreated || typeof notCreated !== 'object') return null;
  const entry = (notCreated as Record<string, { type?: unknown; description?: unknown }>)[key];
  if (!entry) return null;
  return new JmapMethodError(String(entry.type ?? 'unknown'), method, typeof entry.description === 'string' ? entry.description : undefined);
}

function jscalToIso(value: unknown): string | null {
  if (typeof value === 'string') {
    const ts = Date.parse(value);
    return Number.isNaN(ts) ? null : new Date(ts).toISOString();
  }
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.utc === 'string') {
      const ts = Date.parse(v.utc);
      return Number.isNaN(ts) ? null : new Date(ts).toISOString();
    }
    if (typeof v.local === 'string') {
      const ts = Date.parse(v.local);
      return Number.isNaN(ts) ? null : new Date(ts).toISOString();
    }
    if (typeof v.value === 'string') {
      const ts = Date.parse(v.value);
      return Number.isNaN(ts) ? null : new Date(ts).toISOString();
    }
  }
  return null;
}

function parseIsoDurationMs(duration: string): number | null {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration.trim());
  if (!m) return null;
  const d = Number(m[1] ?? 0);
  const h = Number(m[2] ?? 0);
  const mi = Number(m[3] ?? 0);
  const s = Number(m[4] ?? 0);
  const ms = (((d * 24 + h) * 60 + mi) * 60 + s) * 1000;
  return ms > 0 ? ms : null;
}

/** Map a CalendarEvent/get result (JSCalendar, or simple ISO fields) to AgentCalendarEvent. */
export function calendarEventFromJmap(raw: Record<string, unknown>, fallbackId?: string, zone = 'UTC'): AgentCalendarEvent | null {
  const id = typeof raw.id === 'string' ? raw.id : fallbackId ?? '';
  if (!id) return null;
  // Older objects with {utc}/{local}/{value} start and end fields.
  if (raw.start && typeof raw.start === 'object') {
    const start = jscalToIso(raw.start);
    let end = jscalToIso(raw.end);
    if (start !== null && end === null && typeof raw.duration === 'string') {
      const ms = parseIsoDurationMs(raw.duration);
      if (ms !== null) end = new Date(Date.parse(start) + ms).toISOString();
    }
    if (start === null || end === null) return null;
    return agentEventFrom({ ...raw, id }, start, end);
  }
  const view = firstView({ ...raw, id }, { emails: new Set(), zone }, new Map());
  return view ? agentEventFrom({ ...raw, id }, view.start, view.end) : null;
}

function agentEventFrom(raw: Record<string, unknown>, start: string, end: string): AgentCalendarEvent {
  let attendees: string[] | undefined;
  if (Array.isArray(raw.attendees)) {
    const a = addressStrings(raw.attendees);
    if (a.length > 0) attendees = a;
  } else if (raw.participants && typeof raw.participants === 'object') {
    const a: string[] = [];
    for (const p of Object.values(raw.participants as Record<string, unknown>)) {
      if (!p || typeof p !== 'object') continue;
      // The organizer is not a guest.
      if ((p as { roles?: Record<string, unknown> }).roles?.owner === true) continue;
      const email = participantEmail(p);
      if (email) a.push(email);
    }
    if (a.length > 0) attendees = a;
  }
  const location = locationOf(raw);
  return {
    id: String(raw.id),
    title: typeof raw.title === 'string' ? raw.title : typeof raw.summary === 'string' ? raw.summary : '',
    start,
    end,
    allDay: Boolean(raw.allDay ?? raw.showWithoutTime ?? false),
    description: typeof raw.description === 'string' ? raw.description : null,
    location: location || null,
    ...(attendees ? { attendees } : {}),
  };
}

export class JmapAgentMailStore implements AgentMailStore {
  private readonly base: JmapMailStore;
  private readonly client: JmapClient;
  /** The owner's timezone, for events with floating or all-day times. */
  private readonly timeZone: string;

  constructor(opts: { baseUrl: string; auth: JmapAuth; accountId?: string | null; timeoutMs?: number; fetchImpl?: typeof fetch; reconnectMinMs?: number; reconnectMaxMs?: number; timeZone?: string }) {
    this.base = new JmapMailStore(opts);
    this.timeZone = opts.timeZone ?? 'UTC';
    this.client = new JmapClient({
      baseUrl: opts.baseUrl,
      auth: opts.auth,
      ...(opts.accountId !== undefined ? { accountId: opts.accountId } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
  }

  // ---- MailStore delegation ----

  listMailboxes(): Promise<{ state: string; mailboxes: Mailbox[] }> {
    return this.base.listMailboxes();
  }
  createMailbox(input: { name: string; parentId?: string | null }): Promise<Mailbox> {
    return this.base.createMailbox(input);
  }
  getMailboxChanges(sinceState: string): Promise<StateChanges> {
    return this.base.getMailboxChanges(sinceState);
  }
  queryEmails(query?: EmailQuery): Promise<EmailQueryResult> {
    return this.base.queryEmails(query);
  }
  getEmailState(): Promise<string> {
    return this.base.getEmailState();
  }
  getEmailChanges(sinceState: string): Promise<StateChanges> {
    return this.base.getEmailChanges(sinceState);
  }
  /**
   * The base MailStore only fetches BASE_HEADERS (which does not include List-Unsubscribe-Post).
   * For emails that carry a List-Unsubscribe header, fetch List-Unsubscribe-Post too so the
   * unsubscribe tool can tell RFC 8058 one-click lists from mailto-only ones. Best effort.
   */
  async getEmails(ids: string[], options?: GetEmailsOptions): Promise<GetEmailsResult> {
    // Replies need the parent's threading headers, so the agent always asks for them.
    const headers = [...(options?.headers ?? [])];
    for (const h of ['In-Reply-To', 'References']) if (!headers.some((x) => x.toLowerCase() === h.toLowerCase())) headers.push(h);
    const res = await this.base.getEmails(ids, { ...(options ?? {}), headers });
    const need = res.emails.filter(
      (e) => typeof e.headers['list-unsubscribe'] === 'string' && e.headers['list-unsubscribe'].trim().length > 0 && e.headers['list-unsubscribe-post'] === undefined,
    );
    if (need.length === 0) return res;
    const prop = headerPropertyName('List-Unsubscribe-Post');
    try {
      const accountId = await this.accountId();
      const got = await this.client.call(
        'Email/get',
        { accountId, ids: need.map((e) => e.id), properties: ['id', prop] },
        [CORE, MAIL],
      );
      const list: Array<Record<string, unknown>> = Array.isArray(got.list) ? got.list : [];
      const byId = new Map<string, ClassificationEmail>(need.map((e) => [e.id, e]));
      const wanted = prop.toLowerCase();
      for (const raw of list) {
        const id = typeof raw.id === 'string' ? raw.id : '';
        const email = byId.get(id);
        if (!email) continue;
        let value: string | undefined;
        for (const key of Object.keys(raw)) {
          if (key.toLowerCase() === wanted && typeof raw[key] === 'string') value = raw[key] as string;
        }
        if (value !== undefined) email.headers['list-unsubscribe-post'] = value;
      }
    } catch {
      // Leave the one-click header absent; the tool falls back to mailto when available.
    }
    return res;
  }
  getEmailMeta(ids: string[]): Promise<Map<string, EmailMeta>> {
    return this.base.getEmailMeta(ids);
  }
  createEmail(input: CreateEmailInput): Promise<{ id: string }> {
    return this.base.createEmail(input);
  }
  setKeywords(emailId: string, change: KeywordChange): Promise<void> {
    return this.base.setKeywords(emailId, change);
  }
  addToMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    return this.base.addToMailboxes(emailId, mailboxIds);
  }
  removeFromMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    return this.base.removeFromMailboxes(emailId, mailboxIds);
  }
  watchChanges(options: MailWatchOptions): MailWatcher {
    return this.base.watchChanges(options);
  }

  // ---- helpers ----

  private async accountId(): Promise<string> {
    return this.client.accountId();
  }

  private async findMailbox(roles: string[], names: string[]): Promise<Mailbox | null> {
    const { mailboxes } = await this.base.listMailboxes();
    for (const role of roles) {
      const m = mailboxes.find((mb) => (mb.role ?? '').toLowerCase() === role);
      if (m) return m;
    }
    for (const name of names) {
      const m = mailboxes.find((mb) => mb.name.toLowerCase() === name.toLowerCase());
      if (m) return m;
    }
    return null;
  }

  private async draftsMailbox(): Promise<Mailbox> {
    const existing = await this.findMailbox(['drafts'], ['Drafts']);
    if (existing) return existing;
    try {
      return await this.base.createMailbox({ name: 'Drafts' });
    } catch {
      const again = await this.findMailbox(['drafts'], ['Drafts']);
      if (again) return again;
      throw new Error('No Drafts mailbox is available on this mail server');
    }
  }

  private draftSpec(draftsId: string, input: CreateDraftInput): Record<string, unknown> {
    const spec: Record<string, unknown> = {
      mailboxIds: { [draftsId]: true },
      keywords: { $draft: true, $seen: true },
      to: input.to.map(parseAddress),
      subject: input.subject,
      textBody: [{ partId: '1', type: 'text/plain' }],
      bodyValues: { '1': { value: input.textBody } },
    };
    if (input.from) spec.from = [parseAddress(input.from)];
    if (input.cc && input.cc.length > 0) spec.cc = input.cc.map(parseAddress);
    if (input.bcc && input.bcc.length > 0) spec.bcc = input.bcc.map(parseAddress);
    if (input.inReplyTo && input.inReplyTo.length > 0) spec.inReplyTo = input.inReplyTo;
    if (input.references && input.references.length > 0) spec.references = input.references;
    // RFC 8621 4.6: with both textBody and htmlBody the server builds multipart/alternative,
    // and attachments wrap it in multipart/mixed.
    if (typeof input.htmlBody === 'string' && input.htmlBody.length > 0) {
      spec.htmlBody = [{ partId: '2', type: 'text/html' }];
      (spec.bodyValues as Record<string, unknown>)['2'] = { value: input.htmlBody };
    }
    if (input.attachments && input.attachments.length > 0) {
      spec.attachments = input.attachments.map((a) => ({ blobId: a.blobId, type: a.type || 'application/octet-stream', name: a.name, disposition: 'attachment' }));
    }
    if (input.messageId) spec.messageId = [input.messageId];
    if (input.receiptTo) spec['header:Disposition-Notification-To:asAddresses'] = [parseAddress(input.receiptTo)];
    return spec;
  }

  // ---- search / threads ----

  async searchEmails(filter: AgentEmailFilter): Promise<AgentEmailSearchResult> {
    const conditions: Record<string, unknown>[] = [];
    if (filter.text) conditions.push({ text: filter.text });
    if (filter.from) conditions.push({ from: filter.from });
    if (filter.to) conditions.push({ to: filter.to });
    if (filter.subject) conditions.push({ subject: filter.subject });
    if (filter.before) conditions.push({ before: filter.before });
    if (filter.after) conditions.push({ after: filter.after });
    if (filter.inMailbox) conditions.push({ inMailbox: filter.inMailbox });
    const hasKeywords: string[] = [];
    if (filter.hasKeyword) hasKeywords.push(filter.hasKeyword);
    for (const kw of filter.hasKeywordsAll ?? []) if (!hasKeywords.includes(kw)) hasKeywords.push(kw);
    for (const kw of hasKeywords) conditions.push({ hasKeyword: kw });
    if (filter.notKeyword) conditions.push({ notKeyword: filter.notKeyword });
    const jmapFilter = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : { operator: 'AND', conditions };
    const res = await this.client.queryEmails({
      ...(jmapFilter ? { filter: jmapFilter } : {}),
      sort: [{ property: 'receivedAt', isAscending: false }],
      limit: filter.limit ?? 50,
      position: filter.position ?? 0,
      calculateTotal: true,
    });
    return { ids: res.ids, ...(typeof res.total === 'number' ? { total: res.total } : {}) };
  }

  async getThread(threadId: string): Promise<ClassificationEmail[]> {
    const args = await this.client.call('Thread/get', { accountId: await this.accountId(), ids: [threadId] }, [CORE, MAIL]);
    const list = Array.isArray(args.list) ? (args.list as Array<Record<string, unknown>>) : [];
    const entry = list.find((t) => t && t.id === threadId) ?? list[0];
    const emailIds = Array.isArray(entry?.emailIds) ? (entry.emailIds as string[]) : [];
    if (emailIds.length === 0) return [];
    const res = await this.base.getEmails(emailIds);
    return res.emails.sort((a, b) => (Date.parse(a.receivedAt ?? a.sentAt ?? '') || 0) - (Date.parse(b.receivedAt ?? b.sentAt ?? '') || 0) || a.id.localeCompare(b.id));
  }

  // ---- drafts / delete / mailboxes ----

  async createDraft(input: CreateDraftInput): Promise<CreateDraftResult> {
    const drafts = await this.draftsMailbox();
    const accountId = await this.accountId();
    const args = await this.client.call(
      'Email/set',
      { accountId, create: { d1: this.draftSpec(drafts.id, input) } },
      [CORE, MAIL],
    );
    const err = setError(args.notCreated, 'd1', 'Email/set');
    if (err) throw err;
    const created = (args.created as Record<string, { id?: unknown; threadId?: unknown }> | undefined)?.d1;
    if (!created || typeof created.id !== 'string') throw new Error('Email/set did not return the created draft');
    return { id: created.id, threadId: typeof created.threadId === 'string' ? created.threadId : null };
  }

  async deleteEmail(emailId: string): Promise<void> {
    const args = await this.client.call('Email/set', { accountId: await this.accountId(), destroy: [emailId] }, [CORE, MAIL]);
    const notDestroyed = args.notDestroyed as Record<string, { type?: string; description?: string }> | undefined;
    if (notDestroyed && notDestroyed[emailId]) {
      throw new JmapMethodError(String(notDestroyed[emailId].type ?? 'unknown'), 'Email/set', notDestroyed[emailId].description);
    }
    if (!Array.isArray(args.destroyed) || !(args.destroyed as string[]).includes(emailId)) {
      throw new JmapMethodError('notDestroyed', 'Email/set', 'server did not report the email as destroyed');
    }
  }

  private async updateMailbox(mailboxId: string, patch: Record<string, unknown>): Promise<Mailbox> {
    const accountId = await this.accountId();
    const args = await this.client.call('Mailbox/set', { accountId, update: { [mailboxId]: patch } }, [CORE, MAIL]);
    const notUpdated = args.notUpdated as Record<string, { type?: string; description?: string }> | undefined;
    if (notUpdated && notUpdated[mailboxId]) {
      throw new JmapMethodError(String(notUpdated[mailboxId].type ?? 'unknown'), 'Mailbox/set', notUpdated[mailboxId].description);
    }
    const updated = args.updated as Record<string, Partial<JmapMailbox>> | undefined;
    const { mailboxes } = await this.base.listMailboxes();
    const current = mailboxes.find((m) => m.id === mailboxId);
    if (!current) throw new JmapMethodError('notFound', 'Mailbox/set', 'mailbox no longer exists');
    const serverUpdated = updated?.[mailboxId] ?? {};
    const patchMailbox = patch as Partial<JmapMailbox>;
    return {
      ...current,
      ...(typeof serverUpdated.name === 'string' ? { name: serverUpdated.name } : {}),
      ...(typeof patchMailbox.name === 'string' ? { name: patchMailbox.name } : {}),
      ...('parentId' in patch ? { parentId: (patchMailbox.parentId as string | null) ?? null } : {}),
      ...(serverUpdated.parentId !== undefined ? { parentId: serverUpdated.parentId ?? null } : {}),
    };
  }

  async renameMailbox(mailboxId: string, name: string): Promise<Mailbox> {
    return this.updateMailbox(mailboxId, { name });
  }

  async moveMailbox(mailboxId: string, parentId: string | null): Promise<Mailbox> {
    return this.updateMailbox(mailboxId, { parentId });
  }

  async deleteMailbox(mailboxId: string): Promise<void> {
    const args = await this.client.call('Mailbox/set', { accountId: await this.accountId(), destroy: [mailboxId] }, [CORE, MAIL]);
    const notDestroyed = args.notDestroyed as Record<string, { type?: string; description?: string }> | undefined;
    if (notDestroyed && notDestroyed[mailboxId]) {
      throw new JmapMethodError(String(notDestroyed[mailboxId].type ?? 'unknown'), 'Mailbox/set', notDestroyed[mailboxId].description);
    }
    if (!Array.isArray(args.destroyed) || !(args.destroyed as string[]).includes(mailboxId)) {
      throw new JmapMethodError('notDestroyed', 'Mailbox/set', 'server did not report the mailbox as destroyed');
    }
  }

  // ---- capabilities / identities / sending ----

  async capabilities(): Promise<AgentCapabilities> {
    const session = await this.client.getSession();
    const serverCaps = (session.capabilities ?? {}) as Record<string, unknown>;
    const accountId = await this.accountId();
    const accountCaps = (session.accounts?.[accountId]?.accountCapabilities ?? {}) as Record<string, unknown>;
    const submission = (accountCaps[SUBMISSION_CAPABILITY] ?? serverCaps[SUBMISSION_CAPABILITY]) as Record<string, unknown> | undefined;
    const extensions = submission && typeof submission === 'object' ? (submission.submissionExtensions as Record<string, unknown> | undefined) : undefined;
    const maxDelayedSend = submission && typeof submission === 'object' && typeof submission.maxDelayedSend === 'number' ? submission.maxDelayedSend : null;
    return {
      send: Boolean(submission),
      ...(maxDelayedSend !== null ? { maxDelayedSend } : {}),
      futureRelease: Boolean(extensions && extensions.FUTURERELEASE),
      contacts: Boolean(serverCaps[CONTACTS_CAPABILITY] ?? accountCaps[CONTACTS_CAPABILITY]),
      calendars: Boolean(serverCaps[CALENDARS_CAPABILITY] ?? accountCaps[CALENDARS_CAPABILITY]),
    };
  }

  async listIdentities(): Promise<AgentIdentity[]> {
    const caps = await this.capabilities();
    if (!caps.send) return [];
    const args = await this.client.call('Identity/get', { accountId: await this.accountId() }, [CORE, MAIL, SUBMISSION_CAPABILITY]);
    const list = Array.isArray(args.list) ? (args.list as Array<Record<string, unknown>>) : [];
    const out: AgentIdentity[] = [];
    list.forEach((raw, i) => {
      const id = typeof raw.id === 'string' ? raw.id : '';
      const email = typeof raw.email === 'string' ? raw.email : '';
      if (!id || !email) return;
      const replyTo = addressStrings(raw.replyTo);
      const bcc = addressStrings(raw.bcc);
      out.push({
        id,
        name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : null,
        email,
        replyTo: replyTo.length > 0 ? replyTo : null,
        bcc: bcc.length > 0 ? bcc : null,
        isDefault: Boolean(raw.isDefault) || i === 0,
      });
    });
    return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  async submitEmail(input: AgentSubmitEmailInput): Promise<AgentSubmitEmailResult> {
    const caps = await this.capabilities();
    if (!caps.send) throw new Error('This mail server does not support sending (no submission capability).');
    const accountId = await this.accountId();
    const identities = await this.listIdentities();
    if (identities.length === 0) throw new Error('No sending identity is configured for this account.');
    let identity: AgentIdentity | undefined;
    if (input.identityId) {
      identity = identities.find((i) => i.id === input.identityId);
      if (!identity) throw new Error('The requested sending identity does not exist.');
    } else if (input.from) {
      const want = parseAddress(input.from).email;
      identity = identities.find((i) => i.email.toLowerCase() === want);
      if (!identity) throw new Error('The From address is not one of the account\'s sending identities.');
    } else {
      identity = identities.find((i) => i.isDefault) ?? identities[0];
    }
    const drafts = await this.draftsMailbox();
    const spec = this.draftSpec(drafts.id, {
      to: input.to,
      ...(input.cc && input.cc.length > 0 ? { cc: input.cc } : {}),
      ...(input.bcc && input.bcc.length > 0 ? { bcc: input.bcc } : {}),
      subject: input.subject,
      textBody: input.textBody,
      ...(input.inReplyTo && input.inReplyTo.length > 0 ? { inReplyTo: input.inReplyTo } : {}),
      ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
      from: identity.name ? `${identity.name} <${identity.email}>` : identity.email,
      ...(input.htmlBody ? { htmlBody: input.htmlBody } : {}),
      ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.requestReceipt ? { receiptTo: identity.email } : {}),
    });
    const setArgs = await this.client.call('Email/set', { accountId, create: { sub1: spec } }, [CORE, MAIL]);
    const createErr = setError(setArgs.notCreated, 'sub1', 'Email/set');
    if (createErr) throw createErr;
    const createdEmail = (setArgs.created as Record<string, { id?: unknown }> | undefined)?.sub1;
    if (!createdEmail || typeof createdEmail.id !== 'string') throw new Error('Email/set did not return the created email');
    const emailId = createdEmail.id;

    const rcptTo = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])].map((email) => ({ email }));
    const submissionSpec: Record<string, unknown> = {
      identityId: identity.id,
      emailId,
      envelope: { mailFrom: { email: identity.email }, rcptTo },
    };
    if (input.sendAt) submissionSpec.sendAt = input.sendAt;
    // Servers leave a submitted email where it is, so ask for it to be filed in Sent
    // (and no longer marked as a draft) once the submission succeeds, as webmail clients do.
    const sent = await this.findMailbox(['sent'], ['Sent', 'Sent Items', 'Sent Mail']);
    const afterSend: Record<string, unknown> = { 'keywords/$draft': null };
    if (sent && sent.id !== drafts.id) {
      afterSend[`mailboxIds/${drafts.id}`] = null;
      afterSend[`mailboxIds/${sent.id}`] = true;
    }
    try {
      const subArgs = await this.client.call(
        'EmailSubmission/set',
        { accountId, create: { sub1: submissionSpec }, onSuccessUpdateEmail: { '#sub1': afterSend } },
        [CORE, MAIL, SUBMISSION_CAPABILITY],
      );
      const subErr = setError(subArgs.notCreated, 'sub1', 'EmailSubmission/set');
      if (subErr) throw subErr;
      const createdSub = (subArgs.created as Record<string, { id?: unknown }> | undefined)?.sub1;
      if (!createdSub || typeof createdSub.id !== 'string') throw new Error('EmailSubmission/set did not return the submission');
      return {
        submissionId: createdSub.id,
        emailId,
        identityId: identity.id,
        identityEmail: identity.email,
        sendAt: input.sendAt ?? null,
      };
    } catch (err) {
      // Sending failed: remove the unsent draft so it does not linger in Drafts.
      try {
        await this.client.call('Email/set', { accountId, destroy: [emailId] }, [CORE, MAIL]);
      } catch {
        /* best effort */
      }
      throw err;
    }
  }

  async cancelSubmission(submissionId: string, emailId: string | null): Promise<void> {
    const accountId = await this.accountId();
    const args = await this.client.call(
      'EmailSubmission/set',
      { accountId, update: { [submissionId]: { undoStatus: 'canceled' } } },
      [CORE, MAIL, SUBMISSION_CAPABILITY],
    );
    const notUpdated = args.notUpdated as Record<string, { type?: string; description?: string }> | undefined;
    if (notUpdated && notUpdated[submissionId]) {
      throw new JmapMethodError(String(notUpdated[submissionId].type ?? 'unknown'), 'EmailSubmission/set', notUpdated[submissionId].description);
    }
    if (!emailId) return;
    // The email was filed in Sent when it was submitted; put it back in Drafts as a draft.
    try {
      const drafts = await this.draftsMailbox();
      await this.client.call(
        'Email/set',
        { accountId, update: { [emailId]: { mailboxIds: { [drafts.id]: true }, 'keywords/$draft': true } } },
        [CORE, MAIL],
      );
    } catch {
      /* the cancel itself worked; leave the email where it is */
    }
  }

  // ---- contacts ----

  private async contactsLookup(query: string): Promise<AgentContactMatch[]> {
    const accountId = await this.accountId();
    const q = await this.client.call('Contact/query', { accountId, filter: { text: query }, limit: 20 }, [CORE, CONTACTS_CAPABILITY]);
    const ids = Array.isArray(q.ids) ? (q.ids as string[]).slice(0, 20) : [];
    if (ids.length === 0) return [];
    const g = await this.client.call('Contact/get', { accountId, ids, properties: ['id', 'name', 'emails'] }, [CORE, CONTACTS_CAPABILITY]);
    const list = Array.isArray(g.list) ? (g.list as Array<Record<string, unknown>>) : [];
    const out: AgentContactMatch[] = [];
    const seen = new Set<string>();
    for (const c of list) {
      const name = typeof c.name === 'string' && c.name.length > 0 ? c.name : null;
      const emails: string[] = [];
      if (Array.isArray(c.emails)) {
        for (const e of c.emails) {
          if (typeof e === 'string') emails.push(e);
          else if (e && typeof e === 'object') {
            const eo = e as Record<string, unknown>;
            if (typeof eo.value === 'string') emails.push(eo.value);
            else if (typeof eo.email === 'string') emails.push(eo.email);
          }
        }
      }
      for (const email of emails) {
        const clean = email.trim().toLowerCase();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        out.push({ name, email: clean, source: 'contacts' });
      }
    }
    return out;
  }

  private async mailLookup(query: string): Promise<AgentContactMatch[]> {
    const res = await this.searchEmails({ text: query, limit: 50 });
    if (res.ids.length === 0) return [];
    const emails = (await this.base.getEmails(res.ids)).emails;
    const own = new Set<string>();
    try {
      for (const idn of await this.listIdentities()) own.add(idn.email.toLowerCase());
    } catch {
      /* no identities known */
    }
    const tokens = query.toLowerCase().split(/\s+/).filter((t) => t.length > 0);
    const counts = new Map<string, { count: number; name: string | null }>();
    const consider = (addr: { name?: string | null; email?: string | null }) => {
      const email = (addr.email ?? '').trim().toLowerCase();
      if (!email || own.has(email)) return;
      const name = (addr.name ?? '').trim() || null;
      const local = email.split('@')[0] ?? '';
      const nameLower = (name ?? '').toLowerCase();
      const matched = tokens.some((t) => nameLower.includes(t) || local.includes(t));
      if (!matched) return;
      const prev = counts.get(email);
      if (prev) prev.count += 1;
      else counts.set(email, { count: 1, name });
    };
    for (const email of emails) {
      for (const a of email.from) consider(a);
      for (const a of email.to) consider(a);
      for (const a of email.cc) consider(a);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([email, v]) => ({ name: v.name, email, source: 'mail' as const }));
  }

  async resolveContact(name: string): Promise<AgentContactResolution> {
    const query = name.trim();
    if (query.length === 0) return { query, matches: [], source: 'none' };
    const caps = await this.capabilities();
    let contactMatches: AgentContactMatch[] = [];
    if (caps.contacts) {
      try {
        contactMatches = await this.contactsLookup(query);
      } catch {
        contactMatches = [];
      }
    }
    let mailMatches: AgentContactMatch[] = [];
    try {
      mailMatches = await this.mailLookup(query);
    } catch {
      mailMatches = [];
    }
    const seen = new Set(contactMatches.map((m) => m.email));
    const combined = [...contactMatches, ...mailMatches.filter((m) => !seen.has(m.email))].slice(0, 10);
    const source: AgentContactResolution['source'] = contactMatches.length > 0 ? 'contacts' : combined.length > 0 ? 'mail' : 'none';
    return { query, matches: combined, source };
  }

  // ---- calendar ----

  async listCalendarEvents(range: AgentEventRange): Promise<AgentCalendarEvent[]> {
    const caps = await this.capabilities();
    if (!caps.calendars) throw new Error('Calendar is not supported by this mail server.');
    const accountId = await this.accountId();
    const filter: Record<string, unknown> = {};
    if (range.from) filter.after = range.from;
    if (range.to) filter.before = range.to;
    const limit = Math.max(1, Math.min(range.limit ?? 50, 500));
    const q = await this.client.call(
      'CalendarEvent/query',
      {
        accountId,
        ...(Object.keys(filter).length > 0 ? { filter } : {}),
        limit: 500,
      },
      [CORE, CALENDARS_CAPABILITY],
    );
    const ids = Array.isArray(q.ids) ? (q.ids as string[]) : [];
    if (ids.length === 0) return [];
    const g = await this.client.call('CalendarEvent/get', { accountId, ids }, [CORE, CALENDARS_CAPABILITY]);
    const list = Array.isArray(g.list) ? (g.list as Array<Record<string, unknown>>) : [];
    const from = range.from ? Date.parse(range.from) : NaN;
    const to = range.to ? Date.parse(range.to) : NaN;
    const out: AgentCalendarEvent[] = [];
    for (const raw of list) {
      const repeats = Array.isArray(raw.recurrenceRules) && raw.recurrenceRules.length > 0;
      if (repeats && (!Number.isNaN(from) || !Number.isNaN(to)) && typeof raw.id === 'string') {
        // Each instance of a repeating event inside the asked range.
        const f = !Number.isNaN(from) ? from : to - 366 * 86_400_000;
        const t = !Number.isNaN(to) ? to : from + 366 * 86_400_000;
        for (const v of eventViews(raw, { emails: new Set(), zone: this.timeZone }, new Map(), f, t, limit)) {
          out.push(agentEventFrom(raw, v.start, v.end));
        }
        continue;
      }
      const ev = calendarEventFromJmap(raw, undefined, this.timeZone);
      if (ev) out.push(ev);
    }
    return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start)).slice(0, limit);
  }

  /** The default calendar (or the first one), for new events. */
  private async defaultCalendarId(accountId: string): Promise<string | null> {
    try {
      const res = await this.client.call('Calendar/get', { accountId, ids: null }, [CORE, CALENDARS_CAPABILITY]);
      const list = (Array.isArray(res.list) ? res.list : []) as Array<Record<string, unknown>>;
      const pick = list.find((c) => c.isDefault === true) ?? list[0];
      return pick && typeof pick.id === 'string' ? pick.id : null;
    } catch {
      return null;
    }
  }

  async createCalendarEvent(input: AgentCreateEventInput): Promise<AgentCalendarEvent> {
    const caps = await this.capabilities();
    if (!caps.calendars) throw new Error('Calendar is not supported by this mail server.');
    const accountId = await this.accountId();
    const startMs = Date.parse(input.start);
    const endMs = Date.parse(input.end);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) throw new Error('The event needs a start before its end.');
    const zone = this.timeZone;
    // JSCalendar (RFC 8984): local start time in the owner's zone plus a duration.
    const spec: Record<string, unknown> = {
      '@type': 'Event',
      uid: `${randomUUID()}@unburdened`,
      title: input.title,
      start: formatLocal(utcToLocalMs(startMs, zone)),
      timeZone: zone,
      duration: formatDuration(endMs - startMs),
      showWithoutTime: false,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.location ? { locations: { l1: { '@type': 'Location', name: input.location } } } : {}),
    };
    if (input.attendees && input.attendees.length > 0) {
      const ids = await this.listIdentities().catch(() => []);
      const me = (ids.find((i) => i.isDefault) ?? ids[0])?.email?.toLowerCase() ?? null;
      const participants: Record<string, unknown> = {};
      if (me) {
        participants[participantId(me)] = { '@type': 'Participant', email: me, sendTo: { imip: `mailto:${me}` }, roles: { owner: true, attendee: true }, participationStatus: 'accepted' };
        spec.replyTo = { imip: `mailto:${me}` };
      }
      for (const a of input.attendees) {
        const email = a.trim().toLowerCase();
        if (email === me) continue;
        participants[participantId(email)] = { '@type': 'Participant', email, sendTo: { imip: `mailto:${email}` }, roles: { attendee: true }, participationStatus: 'needs-action', expectReply: true };
      }
      spec.participants = participants;
    }
    const calendarId = await this.defaultCalendarId(accountId);
    if (calendarId) spec.calendarIds = { [calendarId]: true };
    // The agent never sends invitations: the owner does that from the calendar.
    const args = await this.client.call('CalendarEvent/set', { accountId, create: { ev1: spec }, sendSchedulingMessages: false }, [CORE, CALENDARS_CAPABILITY]);
    const err = setError(args.notCreated, 'ev1', 'CalendarEvent/set');
    if (err) throw err;
    const created = (args.created as Record<string, Record<string, unknown>> | undefined)?.ev1 ?? {};
    const ev = calendarEventFromJmap({ ...spec, ...created }, typeof created.id === 'string' ? created.id : '', zone);
    if (!ev) throw new Error('CalendarEvent/set did not return the created event');
    return ev;
  }
}

/** Build the JMAP AgentMailStore from the config's jmap section and the named env vars. */
export function createJmapAgentMailStore(config: AppConfig, env: EnvMap, opts: { fetchImpl?: typeof fetch } = {}): JmapAgentMailStore {
  const auth = buildJmapAuth(config, env);
  return new JmapAgentMailStore({
    baseUrl: config.jmap.baseUrl,
    auth,
    accountId: config.jmap.accountId,
    timeoutMs: config.jmap.requestTimeoutMs,
    reconnectMinMs: config.jmap.reconnectMinMs,
    reconnectMaxMs: config.jmap.reconnectMaxMs,
    timeZone: config.timezone,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
