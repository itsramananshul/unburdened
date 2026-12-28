// IMAP implementation of the backend-neutral MailStore interface.
//
// The mapping decisions (ids, keywords, membership, change tracking, Gmail) are described in
// docs-imap.md. Two safety rules hold everywhere here: a plain EXPUNGE or CLOSE is never
// sent, and the last copy of a message is never removed.

import { randomUUID } from 'node:crypto';
import type { FetchMessageObject, FetchQueryObject, ImapFlow, ListResponse } from 'imapflow';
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
  type MailWatcher,
  type MailWatchOptions,
  type StateChanges,
} from '../mail-store.ts';
import { BASE_HEADERS, fromText, type ClassificationEmail, type EmailMeta } from '../../mail/email.ts';
import { buildRfc5322Message } from '../jmap/store.ts';
import { checkConnectionOptions, newClient, type ImapConnectionOptions } from './connection.ts';
import { ImapIndex, type FolderRow, type Instance, type Rec } from './index-db.ts';
import { addresses, contentKey, decodePart, isoDate, messageIds, parseHeaders, planBody } from './message.ts';
import { decodeMailboxName, encodeMailboxName, flagsToKeywords, keywordToFlag } from './names.ts';
import { ImapWatcher } from './watch.ts';

export interface ImapMailStoreOptions extends ImapConnectionOptions {
  /** SQLite file for the local index. ':memory:' works, but then every restart forces a full resync. */
  indexPath: string;
  /**
   * The mailbox path (names, root first) that mirrors a keyword. Used only when the server
   * cannot store custom keywords: the keyword then counts as set while the email is in that
   * mailbox. Without it such keywords are recorded in the local index only.
   */
  keywordFolder?: (keyword: string) => string[] | null;
  /**
   * Mailbox paths (names, root first) that hold mail temporarily, such as snooze folders. An
   * original message may leave one of them once this backend has copied it back into Inbox.
   */
  returnableFolders?: string[][];
  pollIntervalMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
  /** Log out after this long without a request. */
  idleDisconnectMs?: number;
  onWarn?: (message: string) => void;
}

/** The server or the safety rules do not allow removing the email from that mailbox. */
export class ImapRemovalRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImapRemovalRefusedError';
  }
}

interface Folder {
  path: string;
  name: string;
  parentId: string | null;
  role: string | null;
  selectable: boolean;
}

/** What one refresh learned about a logical email. */
interface Delta {
  added: Set<string>;
  adds: Set<string>;
  removes: Set<string>;
}
type Dirty = Map<string, Delta>;

const MAX_TEXT_BYTES = 256 * 1024;
const FLAG_QUERY: FetchQueryObject = { uid: true, flags: true, labels: true };
const IDENTITY_QUERY: FetchQueryObject = { uid: true, envelope: true, size: true, internalDate: true };

function touch(dirty: Dirty, rec: string): Delta {
  let delta = dirty.get(rec);
  if (!delta) dirty.set(rec, (delta = { added: new Set(), adds: new Set(), removes: new Set() }));
  return delta;
}

const instanceKey = (folder: string, uid: number): string => `${uid} ${folder}`;

/** [1,2,3,7] -> "1:3,7" */
function sequenceSet(uids: number[]): string {
  const sorted = [...uids].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const start = sorted[i]!;
    while (sorted[i + 1] === sorted[i]! + 1) i++;
    out.push(start === sorted[i] ? String(start) : `${start}:${sorted[i]}`);
  }
  return out.join(',');
}

export class ImapMailStore implements MailStore {
  private readonly opts: ImapMailStoreOptions;
  private readonly index: ImapIndex;
  private client: ImapFlow | null = null;
  private folders: Folder[] = [];
  private delimiter = '/';
  private prefix = '';
  private chain: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly watchers: ImapWatcher[] = [];
  private readonly warned = new Set<string>();

  constructor(opts: ImapMailStoreOptions) {
    checkConnectionOptions(opts);
    this.opts = opts;
    this.index = new ImapIndex(opts.indexPath);
  }

  /** Log out and close the local index. */
  async close(): Promise<void> {
    await Promise.all(this.watchers.map((w) => w.stop()));
    await this.locked(() => this.disconnect());
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.index.close();
  }

  // ---- mailboxes ----

  listMailboxes(): Promise<{ state: string; mailboxes: Mailbox[] }> {
    return this.session(async () => {
      await this.loadFolders();
      return { state: this.mailboxState(), mailboxes: this.visibleFolders().map((f) => this.toMailbox(f)) };
    });
  }

  createMailbox(input: { name: string; parentId?: string | null }): Promise<Mailbox> {
    return this.session(async (client) => {
      await this.loadFolders();
      if (!input.name) throw new Error('mailbox name is empty');
      const parentId = input.parentId ?? null;
      if (parentId !== null) this.folder(parentId);
      const leaf = encodeMailboxName(input.name, this.delimiter);
      const path = parentId === null ? this.prefix + leaf : parentId + this.delimiter + leaf;
      if (this.folders.some((f) => f.path === path)) throw new Error(`mailbox ${path} already exists`);
      const created = await client.mailboxCreate(path);
      await this.loadFolders();
      return this.toMailbox(this.folder(created.path));
    });
  }

  getMailboxChanges(sinceState: string): Promise<StateChanges> {
    return this.session(async () => {
      await this.loadFolders();
      let before: Map<string, string | null>;
      try {
        if (!sinceState.startsWith('m1:')) throw new Error('unknown state');
        before = new Map(JSON.parse(Buffer.from(sinceState.slice(3), 'base64url').toString('utf8')));
      } catch {
        throw new CannotCalculateChangesError();
      }
      const now = new Map(this.visibleFolders().map((f) => [f.path, f.role]));
      return {
        oldState: sinceState,
        newState: this.mailboxState(),
        hasMoreChanges: false,
        created: [...now.keys()].filter((p) => !before.has(p)),
        updated: [...now.keys()].filter((p) => before.has(p) && before.get(p) !== now.get(p)),
        destroyed: [...before.keys()].filter((p) => !now.has(p)),
      };
    });
  }

  // ---- emails (read) ----

  queryEmails(query: EmailQuery = {}): Promise<EmailQueryResult> {
    return this.session(async (client) => {
      const position = query.position ?? 0;
      // Later pages read the index as the first page left it.
      if (position === 0) await this.refresh(client);
      const since = query.since ? new Date(query.since).toISOString() : null;
      let all = this.index.liveIds(since);
      const mailboxId = query.mailboxId;
      if (mailboxId) {
        if (this.folders.length === 0) await this.loadFolders();
        all = all.filter((id) => this.mailboxIdsOf(this.index.instancesOf(id)).includes(mailboxId));
      }
      const ids = all.slice(position, query.limit === undefined ? undefined : position + query.limit);
      return { ids, total: all.length, ...(query.limit !== undefined ? { limit: query.limit } : {}) };
    });
  }

  getEmailState(): Promise<string> {
    return this.session(async (client) => {
      await this.refresh(client);
      return this.index.state();
    });
  }

  getEmailChanges(sinceState: string): Promise<StateChanges> {
    return this.session(async (client) => {
      await this.refresh(client);
      const changes = this.index.changesSince(sinceState);
      if (!changes) throw new CannotCalculateChangesError();
      return { oldState: sinceState, newState: this.index.state(), hasMoreChanges: false, ...changes };
    });
  }

  getEmails(ids: string[], options: GetEmailsOptions = {}): Promise<GetEmailsResult> {
    return this.session(async (client) => {
      await this.refreshEmails(client, ids);
      const wanted = [...new Set([...BASE_HEADERS, ...(options.headers ?? [])])];
      const byFolder = new Map<string, Map<number, string>>();
      for (const id of ids) {
        const source = this.primary(this.index.instancesOf(id));
        if (!source) continue;
        let group = byFolder.get(source.folder);
        if (!group) byFolder.set(source.folder, (group = new Map()));
        group.set(source.uid, id);
      }
      const found = new Map<string, ClassificationEmail>();
      for (const [folder, group] of byFolder) {
        await this.open(client, folder);
        const query = { ...IDENTITY_QUERY, bodyStructure: true, headers: wanted };
        for (const m of await this.fetch(client, sequenceSet([...group.keys()]), query)) {
          const id = group.get(m.uid);
          if (id !== undefined) found.set(id, await this.toEmail(client, id, m, wanted));
        }
      }
      return {
        emails: ids.flatMap((id) => found.get(id) ?? []),
        notFound: ids.filter((id) => !found.has(id)),
      };
    });
  }

  getEmailMeta(ids: string[]): Promise<Map<string, EmailMeta>> {
    return this.session(async (client) => {
      await this.refreshEmails(client, ids);
      const out = new Map<string, EmailMeta>();
      for (const id of ids) {
        const rec = this.index.rec(id);
        const instances = this.index.instancesOf(id);
        if (!rec || instances.length === 0) continue;
        out.set(id, {
          emailId: id,
          blobId: rec.key,
          size: rec.size,
          subject: rec.subject,
          fromText: rec.fromText,
          receivedAt: rec.received,
          keywords: this.keywordsOf(rec, instances),
          mailboxIds: this.mailboxIdsOf(instances),
        });
      }
      return out;
    });
  }

  async createEmail(input: CreateEmailInput): Promise<{ id: string }> {
    if (input.mailboxIds.length === 0) throw new Error('createEmail needs at least one mailbox');
    const keywords = (input.keywords ?? []).map((k) => k.toLowerCase());
    const messageId = `<${(input.messageId ?? `${randomUUID()}@unburdened.invalid`).replace(/[\r\n<>\s]/g, '')}>`;
    const { id, gmail } = await this.session(async (client) => {
      await this.refresh(client);
      for (const mailboxId of input.mailboxIds) this.folder(mailboxId);
      // On Gmail a message lives in All Mail and every other mailbox is a label on it.
      const gmail = this.isGmail(client);
      const target = gmail ? this.pathOfRole('all')! : input.mailboxIds[0]!;
      if (!this.syncFolders(client).some((f) => f.path === target)) throw new Error(`cannot create email in mailbox ${target}`);
      const known = new Set(this.index.uidsIn(target));
      const flags = keywords.map(keywordToFlag).filter((f) => f.startsWith('\\'));
      const date = input.receivedAt !== undefined ? new Date(input.receivedAt) : new Date();
      const appended = await client.append(target, buildRfc5322Message({ ...input, messageId }), flags, date);
      if (!appended) throw new Error(`the server did not store the email in ${target}`);
      await this.refresh(client);
      let uid = appended.uid;
      if (uid === undefined) {
        const fresh = this.index.uidsIn(target).filter((u) => !known.has(u));
        if (fresh.length > 0) {
          await this.open(client, target);
          const messages = await this.fetch(client, sequenceSet(fresh), IDENTITY_QUERY);
          uid = messages.find((m) => m.envelope?.messageId === messageId)?.uid;
        }
      }
      const instance = uid === undefined ? null : this.index.instance(target, uid);
      if (!instance) throw new Error(`the new email was not found in ${target}`);
      return { id: instance.rec, gmail };
    });
    const rest = gmail ? input.mailboxIds : input.mailboxIds.slice(1);
    if (rest.length > 0) await this.addToMailboxes(id, rest);
    if (keywords.length > 0) await this.setKeywords(id, { add: keywords });
    return { id };
  }

  // ---- emails (write) ----

  setKeywords(emailId: string, change: KeywordChange): Promise<void> {
    return this.session(async (client) => {
      const instances = await this.existing(client, emailId);
      const add: string[] = [];
      const remove = (change.remove ?? []).map((k) => k.toLowerCase());
      const local = new Set(this.index.rec(emailId)!.local);
      for (const keyword of (change.add ?? []).map((k) => k.toLowerCase())) {
        const flag = keywordToFlag(keyword);
        if (instances.some((i) => this.canStore(i.folder, flag))) {
          add.push(flag);
          continue;
        }
        const path = this.opts.keywordFolder?.(keyword) ?? null;
        if (path && path.length > 0) {
          const id = this.prefix + path.map((part) => encodeMailboxName(part, this.delimiter)).join(this.delimiter);
          this.index.addVirtualKeyword(keyword, id);
          this.warnOnce('the server does not allow custom keywords; labels are stored as mailboxes only');
        } else {
          local.add(keyword);
          this.warnOnce('the server does not allow custom keywords; some are recorded in the local index only');
        }
      }
      for (const keyword of remove) local.delete(keyword);
      for (const instance of instances) {
        const flags = add.filter((f) => this.canStore(instance.folder, f));
        const drop = remove.filter((k) => instance.flags.includes(k)).map(keywordToFlag);
        if (flags.length === 0 && drop.length === 0) continue;
        await this.open(client, instance.folder);
        const uid = String(instance.uid);
        if (flags.length > 0 && !(await client.messageFlagsAdd(uid, flags, { uid: true }))) {
          throw new Error(`the server did not store keywords in ${instance.folder}`);
        }
        if (drop.length > 0 && !(await client.messageFlagsRemove(uid, drop, { uid: true }))) {
          throw new Error(`the server did not remove keywords in ${instance.folder}`);
        }
      }
      this.index.saveRec({ ...this.index.rec(emailId)!, local: [...local].sort() });
      await this.refreshEmails(client, [emailId]);
    });
  }

  addToMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    return this.changeMembership(emailId, mailboxIds, async (client, instances, target) => {
      const folder = this.folder(target);
      if (this.mailboxIdsOf(instances).includes(target)) return;
      if (this.isGmail(client)) return this.gmailLabel(client, instances, folder, true);
      if (!folder.selectable || folder.role === 'all' || folder.role === 'flagged') {
        throw new Error(`cannot add email to mailbox ${target}`);
      }
      const source = this.primary(instances)!;
      await this.verify(client, source);
      const copied = await client.messageCopy(String(source.uid), target, { uid: true });
      if (!copied) throw new Error(`could not copy the email to ${target}`);
      const uid = copied.uidMap?.get(source.uid);
      // Recorded at once: only copies known to be ours may be removed later. The flags
      // start empty so the next read can only add keywords, never look like a removal.
      if (uid !== undefined) this.index.saveInstance({ ...source, folder: target, uid, flags: [], ours: 1 });
    });
  }

  removeFromMailboxes(emailId: string, mailboxIds: string[]): Promise<void> {
    return this.changeMembership(emailId, mailboxIds, async (client, instances, target) => {
      if (!this.mailboxIdsOf(instances).includes(target)) return;
      if (this.isGmail(client)) return this.gmailLabel(client, instances, this.folder(target), false);
      await this.removeCopy(client, emailId, instances, target);
    });
  }

  private changeMembership(
    emailId: string,
    mailboxIds: string[],
    apply: (client: ImapFlow, instances: Instance[], target: string) => Promise<void>,
  ): Promise<void> {
    return this.session(async (client) => {
      await this.loadFolders();
      let instances = await this.existing(client, emailId);
      for (const target of mailboxIds) {
        try {
          await apply(client, instances, target);
        } catch (err) {
          // Whatever did happen still has to reach the index and the change log.
          await this.refresh(client, [emailId]).catch(() => undefined);
          throw err;
        }
        await this.refresh(client, [emailId]);
        instances = this.index.instancesOf(emailId);
      }
    });
  }

  // ---- change notifications ----

  watchChanges(options: MailWatchOptions): MailWatcher {
    const watcher = new ImapWatcher(
      {
        connection: this.opts,
        pollIntervalMs: this.opts.pollIntervalMs ?? 60000,
        reconnectMinMs: this.opts.reconnectMinMs ?? 1000,
        reconnectMaxMs: this.opts.reconnectMaxMs ?? 30000,
        signature: () => this.signature(),
      },
      options,
    );
    this.watchers.push(watcher);
    return watcher;
  }

  // ---- connection ----

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** One request at a time on the shared connection. */
  private session<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    return this.locked(async () => {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      try {
        if (!this.client?.usable) {
          const client = newClient(this.opts);
          await client.connect();
          this.client = client;
          this.folders = [];
        }
        return await fn(this.client);
      } finally {
        if (this.client) {
          if (this.idleTimer) clearTimeout(this.idleTimer);
          this.idleTimer = setTimeout(() => void this.locked(() => this.disconnect()), this.opts.idleDisconnectMs ?? 5000);
        }
      }
    });
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      if (client.usable) await client.logout();
    } catch {
      /* closing anyway */
    } finally {
      client.close();
    }
  }

  private warnOnce(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.opts.onWarn?.(message);
  }

  // ---- folders ----

  private isGmail(client: ImapFlow): boolean {
    return client.capabilities.has('X-GM-EXT-1');
  }

  private async loadFolders(): Promise<void> {
    const client = this.client!;
    const list: ListResponse[] = await client.list();
    this.delimiter = list.find((f) => f.path === 'INBOX')?.delimiter || list[0]?.delimiter || '/';
    const namespace = client.namespace ? client.namespace.prefix : '';
    this.prefix = namespace ?? '';
    const root = this.prefix.endsWith(this.delimiter) ? this.prefix.slice(0, -this.delimiter.length) : this.prefix;
    this.folders = list.map((f) => {
      const cut = f.path.lastIndexOf(this.delimiter);
      const parent = cut > 0 ? f.path.slice(0, cut) : null;
      return {
        path: f.path,
        name: decodeMailboxName(cut > 0 ? f.path.slice(cut + 1) : f.path, this.delimiter),
        parentId: parent === root ? null : parent,
        role: f.specialUse ? f.specialUse.slice(1).toLowerCase() : f.path === 'INBOX' ? 'inbox' : null,
        selectable: !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'),
      };
    });
  }

  private folder(id: string): Folder {
    const found = this.folders.find((f) => f.path === id);
    if (!found) throw new Error(`unknown mailbox ${id}`);
    return found;
  }

  private pathOfRole(role: string): string | null {
    return this.folders.find((f) => f.role === role)?.path ?? null;
  }

  /** Virtual "all" and "flagged" views of a plain IMAP server are not mailboxes of their own. */
  private visibleFolders(): Folder[] {
    if (this.client && this.isGmail(this.client)) return this.folders;
    return this.folders.filter((f) => f.role !== 'all' && f.role !== 'flagged');
  }

  /** The folders whose messages make up the account. On Gmail every message is in one of these three. */
  private syncFolders(client: ImapFlow): Folder[] {
    const rank = (f: Folder): number => (f.role === 'inbox' ? 0 : f.role ? 1 : 2);
    let folders = this.visibleFolders().filter((f) => f.selectable);
    if (this.isGmail(client)) {
      if (!this.pathOfRole('all')) throw new Error('Gmail: "All Mail" must be shown in IMAP (Settings > Labels > Show in IMAP)');
      folders = folders.filter((f) => f.role === 'all' || f.role === 'trash' || f.role === 'junk');
    }
    return folders.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
  }

  private toMailbox(f: Folder): Mailbox {
    return { id: f.path, name: f.role === 'inbox' ? 'Inbox' : f.name, parentId: f.parentId, role: f.role, sortOrder: null };
  }

  private mailboxState(): string {
    const entries = this.visibleFolders()
      .map((f) => [f.path, f.role] as const)
      .sort((a, b) => a[0].localeCompare(b[0]));
    return `m1:${Buffer.from(JSON.stringify(entries)).toString('base64url')}`;
  }

  // ---- messages ----

  /** Select the folder and make sure the UIDs in the index still refer to it. */
  private async open(client: ImapFlow, folder: string): Promise<void> {
    const box = await client.mailboxOpen(folder);
    const known = this.index.folder(folder);
    if (known && known.uidvalidity !== String(box.uidValidity)) {
      throw new Error(`UIDVALIDITY of ${folder} changed; retry after the next sync`);
    }
  }

  private async fetch(client: ImapFlow, range: string, query: FetchQueryObject, changedSince?: bigint): Promise<FetchMessageObject[]> {
    const out: FetchMessageObject[] = [];
    for await (const message of client.fetch(range, query, { uid: true, ...(changedSince !== undefined ? { changedSince } : {}) })) {
      out.push(message);
    }
    return out;
  }

  /** Select the instance's folder and check that the UID still holds the expected message. */
  private async verify(client: ImapFlow, instance: Instance): Promise<void> {
    await this.open(client, instance.folder);
    const [message] = await this.fetch(client, String(instance.uid), IDENTITY_QUERY);
    if (!message || contentKey(message) !== this.index.rec(instance.rec)!.key) {
      throw new Error(`the message in ${instance.folder} is not the expected one; retry after the next sync`);
    }
  }

  private primary(instances: Instance[]): Instance | undefined {
    const rank = (i: Instance): number => i.ours * 2 + (i.folder === 'INBOX' ? 0 : 1);
    return [...instances].sort((a, b) => rank(a) - rank(b) || a.folder.localeCompare(b.folder))[0];
  }

  private async existing(client: ImapFlow, emailId: string): Promise<Instance[]> {
    await this.refreshEmails(client, [emailId]);
    const instances = this.index.instancesOf(emailId);
    if (instances.length === 0) throw new Error(`email ${emailId} not found`);
    return instances;
  }

  private mailboxIdsOf(instances: Instance[]): string[] {
    const out = new Set<string>();
    const roleOfLabel: Record<string, string> = {
      '\\inbox': 'inbox',
      '\\sent': 'sent',
      '\\draft': 'drafts',
      '\\important': 'important',
      '\\starred': 'flagged',
    };
    for (const instance of instances) {
      out.add(instance.folder);
      for (const label of instance.labels) {
        if (!label.startsWith('\\')) out.add(label);
        else {
          const role = roleOfLabel[label.toLowerCase()];
          const path = role === 'inbox' ? 'INBOX' : role ? this.pathOfRole(role) : null;
          if (path) out.add(path);
        }
      }
    }
    return [...out].sort();
  }

  private keywordsOf(rec: Rec, instances: Instance[]): string[] {
    const out = new Set([...rec.keywords, ...rec.local]);
    const mailboxes = new Set(this.mailboxIdsOf(instances).map((m) => m.toLowerCase()));
    for (const { keyword, folder } of this.index.virtualKeywords()) {
      if (mailboxes.has(folder.toLowerCase())) out.add(keyword);
    }
    return [...out].sort();
  }

  private canStore(folder: string, flag: string): boolean {
    const row = this.index.folder(folder);
    if (!row || row.custom === 1 || flag.startsWith('\\')) return true;
    return row.permitted.some((p) => p.toLowerCase() === flag.toLowerCase());
  }

  private async toEmail(client: ImapFlow, id: string, m: FetchMessageObject, wanted: string[]): Promise<ClassificationEmail> {
    const rec = this.index.rec(id)!;
    const instances = this.index.instancesOf(id);
    const plan = planBody(m.bodyStructure);
    const parts = plan.text.length > 0 ? plan.text : plan.html;
    let textBody = '';
    if (parts.length > 0) {
      const bodyParts = parts.map((p) => ({ key: p.part ?? '1', start: 0, maxLength: MAX_TEXT_BYTES }));
      const [body] = await this.fetch(client, String(m.uid), { uid: true, bodyParts });
      textBody = parts
        .map((p) => {
          const raw = body?.bodyParts?.get((p.part ?? '1').toLowerCase());
          return raw ? decodePart(p, raw) : '';
        })
        .join('\n')
        .trim();
    }
    const headers = parseHeaders(m.headers);
    const selected: Record<string, string> = {};
    for (const name of wanted) {
      const value = headers[name.toLowerCase()];
      if (value !== undefined) selected[name.toLowerCase()] = value;
    }
    const envelope = m.envelope ?? {};
    return {
      id,
      blobId: rec.key,
      size: rec.size,
      messageId: messageIds(envelope.messageId),
      receivedAt: rec.received,
      sentAt: isoDate(envelope.date),
      from: addresses(envelope.from),
      to: addresses(envelope.to),
      cc: addresses(envelope.cc),
      subject: envelope.subject ?? '',
      preview: textBody.replace(/\s+/g, ' ').slice(0, 256),
      textBody,
      headers: selected,
      attachments: plan.attachments,
      keywords: this.keywordsOf(rec, instances),
      mailboxIds: this.mailboxIdsOf(instances),
    };
  }

  // ---- writes ----

  private refuse(message: string): never {
    this.opts.onWarn?.(message);
    throw new ImapRemovalRefusedError(message);
  }

  /** Delete exactly one message with UID EXPUNGE. */
  private async expunge(client: ImapFlow, instance: Instance): Promise<void> {
    await this.verify(client, instance);
    if (!(await client.messageDelete(String(instance.uid), { uid: true }))) {
      throw new Error(`the server did not remove the copy in ${instance.folder}`);
    }
    this.index.deleteInstance(instance.folder, instance.uid);
  }

  private async removeCopy(client: ImapFlow, emailId: string, instances: Instance[], target: string): Promise<void> {
    const source = instances.find((i) => i.folder === target)!;
    const others = instances.filter((i) => i !== source);
    const where = `email ${emailId}, mailbox ${target}`;
    if (others.length === 0) this.refuse(`not removing the only copy (${where})`);
    if (!client.capabilities.has('UIDPLUS')) this.refuse(`not removing: the server has no UIDPLUS (${where})`);
    if (source.ours === 1) return this.expunge(client, source);

    // The original may only leave by moving between Inbox and Archive, or from a returnable
    // folder (snooze) back to Inbox: the caller added a copy on the other side, so the
    // original takes that copy's place.
    const role = (i: Instance): string => this.folder(i.folder).role ?? '';
    const from = role(source);
    const to = from === 'inbox' ? 'archive' : from === 'archive' || this.isReturnable(source.folder) ? 'inbox' : null;
    const copy = others.find((i) => i.ours === 1 && role(i) === to);
    if (!copy) this.refuse(`not removing an original message (${where})`);
    if (!client.capabilities.has('MOVE')) {
      await this.expunge(client, source);
      this.index.saveInstance({ ...copy, ours: 0 });
      return;
    }
    await this.expunge(client, copy);
    await this.verify(client, source);
    const moved = await client.messageMove(String(source.uid), copy.folder, { uid: true });
    if (!moved) throw new Error(`could not move the email to ${copy.folder}`);
    const uid = moved.uidMap?.get(source.uid);
    this.index.deleteInstance(source.folder, source.uid);
    if (uid !== undefined) this.index.saveInstance({ ...source, folder: copy.folder, uid });
  }

  private isReturnable(path: string): boolean {
    return (this.opts.returnableFolders ?? []).some((parts) => {
      const id = this.prefix + parts.map((part) => encodeMailboxName(part, this.delimiter)).join(this.delimiter);
      return id.toLowerCase() === path.toLowerCase();
    });
  }

  private async gmailLabel(client: ImapFlow, instances: Instance[], folder: Folder, add: boolean): Promise<void> {
    if (folder.role === 'all' || folder.role === 'trash' || folder.role === 'junk') {
      if (add && folder.role === 'all') return;
      this.refuse(`not changing membership of ${folder.path}: on Gmail that moves or deletes the message`);
    }
    const system: Record<string, string> = {
      inbox: '\\Inbox',
      sent: '\\Sent',
      drafts: '\\Draft',
      important: '\\Important',
      flagged: '\\Starred',
    };
    const label = (folder.role && system[folder.role]) || folder.path;
    const source = this.primary(instances)!;
    await this.verify(client, source);
    const store = add ? client.messageFlagsAdd : client.messageFlagsRemove;
    if (!(await store.call(client, String(source.uid), [label], { uid: true, useLabels: true }))) {
      throw new Error(`the server did not change the label ${label}`);
    }
  }

  // ---- synchronisation ----

  /** Bring the whole index up to date with the server. */
  private async refresh(client: ImapFlow, changed: string[] = []): Promise<void> {
    await this.loadFolders();
    await this.index.transaction(async () => {
      const dirty: Dirty = new Map();
      const folders = this.syncFolders(client);
      let reset = false;
      const paths = new Set(folders.map((f) => f.path));
      for (const path of this.index.folderPaths()) {
        if (paths.has(path)) continue;
        this.forget(dirty, path, this.index.uidsIn(path));
        this.index.dropFolder(path);
      }
      for (const folder of folders) reset = (await this.scan(client, folder.path, dirty)) || reset;
      for (const id of changed) touch(dirty, id);
      this.settle(dirty);
      if (reset) this.index.invalidateStates();
    });
  }

  private forget(dirty: Dirty, folder: string, uids: number[]): void {
    for (const uid of uids) {
      const instance = this.index.instance(folder, uid);
      if (!instance) continue;
      touch(dirty, instance.rec);
      this.index.deleteInstance(folder, uid);
    }
  }

  private observe(dirty: Dirty, instance: Instance, m: FetchMessageObject): void {
    const flags = m.flags ? flagsToKeywords(m.flags) : instance.flags;
    const labels = m.labels ? [...m.labels].sort() : instance.labels;
    const delta = touch(dirty, instance.rec);
    for (const k of flags) if (!instance.flags.includes(k)) delta.adds.add(k);
    for (const k of instance.flags) if (!flags.includes(k)) delta.removes.add(k);
    this.index.saveInstance({ ...instance, flags, labels });
  }

  /** Returns true when the folder's UIDVALIDITY changed, so it was read again from scratch. */
  private async scan(client: ImapFlow, path: string, dirty: Dirty): Promise<boolean> {
    const box = await client.mailboxOpen(path);
    const uidvalidity = String(box.uidValidity);
    const exists = box.exists;
    const modseq =
      client.enabled.has('CONDSTORE') && !box.noModseq && box.highestModseq !== undefined ? String(box.highestModseq) : null;
    const row: FolderRow = {
      path,
      uidvalidity,
      uidnext: box.uidNext,
      modseq,
      custom: !box.permanentFlags || box.permanentFlags.has('\\*') ? 1 : 0,
      permitted: [...(box.permanentFlags ?? [])],
    };

    let previous = this.index.folder(path);
    const reset = previous !== null && previous.uidvalidity !== uidvalidity;
    const carried = new Set<string>();
    if (reset) {
      const uids = this.index.uidsIn(path);
      for (const uid of uids) {
        const instance = this.index.instance(path, uid)!;
        if (instance.ours === 1) carried.add(instance.rec);
      }
      this.forget(dirty, path, uids);
      previous = null;
    }

    const known = new Set(this.index.uidsIn(path));
    if (previous && modseq !== null && previous.modseq === modseq && previous.uidnext === box.uidNext && known.size === exists) {
      return false;
    }

    const incremental = modseq !== null && previous?.modseq ? BigInt(previous.modseq) : undefined;
    const seen = exists === 0 ? [] : await this.fetch(client, '1:*', FLAG_QUERY, incremental);
    const unknown = new Set<number>();
    for (const m of seen) {
      const instance = this.index.instance(path, m.uid);
      if (instance) this.observe(dirty, instance, m);
      else unknown.add(m.uid);
    }

    // With CHANGEDSINCE only changed messages came back, so removals need the UID list.
    let present: Set<number> | null = incremental === undefined ? new Set(seen.map((m) => m.uid)) : null;
    if (!present && known.size + unknown.size !== exists) {
      const uids = await client.search({ all: true }, { uid: true });
      if (!uids) throw new Error(`UID SEARCH failed in ${path}`);
      present = new Set(uids);
      for (const uid of present) if (!known.has(uid)) unknown.add(uid);
    }
    if (present) this.forget(dirty, path, [...known].filter((uid) => !present.has(uid)));

    if (unknown.size > 0) {
      const query = { ...IDENTITY_QUERY, ...FLAG_QUERY };
      for (const m of await this.fetch(client, sequenceSet([...unknown]), query)) {
        this.insert(dirty, path, uidvalidity, m, carried);
      }
    }
    this.index.saveFolder(row);
    return reset;
  }

  private insert(dirty: Dirty, folder: string, uidvalidity: string, m: FetchMessageObject, carried: Set<string>): void {
    const key = contentKey(m);
    let id = this.index.recForKey(key, folder);
    if (id === null) {
      id = `i${Buffer.from(folder).toString('base64url')}.${uidvalidity}.${m.uid}`;
      while (this.index.rec(id)) id += '-';
      this.index.saveRec({
        id,
        key,
        size: m.size ?? null,
        received: isoDate(m.internalDate),
        subject: m.envelope?.subject || null,
        fromText: fromText(addresses(m.envelope?.from)),
        keywords: [],
        local: [],
        snap: null,
      });
    }
    this.index.saveInstance({
      folder,
      uid: m.uid,
      rec: id,
      flags: flagsToKeywords(m.flags ?? []),
      labels: [...(m.labels ?? [])].sort(),
      ours: carried.has(id) ? 1 : 0,
    });
    touch(dirty, id).added.add(instanceKey(folder, m.uid));
  }

  /** Recompute each touched email's keywords and log what changed. */
  private settle(dirty: Dirty): void {
    for (const [id, delta] of dirty) {
      const rec = this.index.rec(id)!;
      const instances = this.index.instancesOf(id);
      if (instances.length === 0) {
        if (rec.snap !== null) {
          this.index.saveRec({ ...rec, snap: null });
          this.index.log(id, 'destroyed');
        }
        continue;
      }
      // Copies can disagree: a change made on any one of them counts as a change to the email.
      const union = new Set(instances.flatMap((i) => i.flags));
      const survived = instances.some((i) => !delta.added.has(instanceKey(i.folder, i.uid)));
      let keywords = [...union];
      if (rec.snap !== null && survived) {
        keywords = [...new Set([...rec.keywords, ...delta.adds])].filter((k) => union.has(k) && !delta.removes.has(k));
      }
      const next = { ...rec, keywords: keywords.sort() };
      const snap = JSON.stringify([this.mailboxIdsOf(instances), this.keywordsOf(next, instances)]);
      this.index.saveRec({ ...next, snap });
      if (rec.snap === null) this.index.log(id, 'created');
      else if (rec.snap !== snap) this.index.log(id, 'updated');
    }
  }

  /** Re-read just these emails' flags; fall back to a full refresh when any of them moved. */
  private async refreshEmails(client: ImapFlow, ids: string[]): Promise<void> {
    if (this.folders.length === 0) await this.loadFolders();
    const byFolder = new Map<string, Instance[]>();
    for (const id of new Set(ids)) {
      const instances = this.index.instancesOf(id);
      if (instances.length === 0) return this.refresh(client);
      for (const instance of instances) {
        const group = byFolder.get(instance.folder);
        if (group) group.push(instance);
        else byFolder.set(instance.folder, [instance]);
      }
    }
    let stale = false;
    await this.index.transaction(async () => {
      const dirty: Dirty = new Map();
      for (const [folder, instances] of byFolder) {
        if (!this.folders.some((f) => f.path === folder)) {
          stale = true;
          continue;
        }
        const box = await client.mailboxOpen(folder);
        if (this.index.folder(folder) && this.index.folder(folder)!.uidvalidity !== String(box.uidValidity)) {
          stale = true;
          continue;
        }
        const uids = instances.map((i) => i.uid);
        const messages = box.exists === 0 ? [] : await this.fetch(client, sequenceSet(uids), FLAG_QUERY);
        const byUid = new Map(messages.map((m) => [m.uid, m]));
        for (const instance of instances) {
          const m = byUid.get(instance.uid);
          if (m) this.observe(dirty, instance, m);
          else stale = true;
        }
      }
      for (const id of ids) touch(dirty, id);
      this.settle(dirty);
    });
    if (stale) await this.refresh(client);
  }

  private signature(): Promise<string | null> {
    return this.session(async (client) => {
      await this.loadFolders();
      if (!client.enabled.has('CONDSTORE')) return null;
      const parts: string[] = [this.mailboxState()];
      for (const folder of this.syncFolders(client)) {
        if (folder.path === 'INBOX' && client.capabilities.has('IDLE')) continue;
        const s = await client.status(folder.path, { messages: true, uidNext: true, uidValidity: true, unseen: true, highestModseq: true });
        parts.push([folder.path, s.messages, s.uidNext, s.uidValidity, s.unseen, s.highestModseq].join(' '));
      }
      return parts.join('\n');
    });
  }
}
