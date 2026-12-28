// The IMAP backend's local index (node:sqlite). IMAP has no account-wide email ids and no
// change log, so this keeps: which server messages (folder + UID) make up each logical
// email, the last observed keywords, and a numbered change log that backs getEmailChanges.
// Nothing here talks to the server.

import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS folders (path TEXT PRIMARY KEY, uidvalidity TEXT NOT NULL, uidnext INTEGER NOT NULL,
  modseq TEXT, custom INTEGER NOT NULL, permitted TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inst (folder TEXT NOT NULL, uid INTEGER NOT NULL, rec TEXT NOT NULL, flags TEXT NOT NULL,
  labels TEXT NOT NULL, ours INTEGER NOT NULL, PRIMARY KEY (folder, uid));
CREATE INDEX IF NOT EXISTS inst_rec ON inst (rec);
CREATE TABLE IF NOT EXISTS recs (id TEXT PRIMARY KEY, key TEXT NOT NULL, size INTEGER, received TEXT, subject TEXT,
  from_text TEXT, keywords TEXT NOT NULL, local TEXT NOT NULL, snap TEXT);
CREATE INDEX IF NOT EXISTS recs_key ON recs (key);
CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS virtual_keywords (keyword TEXT PRIMARY KEY, folder TEXT NOT NULL);
`;

export interface FolderRow {
  path: string;
  uidvalidity: string;
  uidnext: number;
  modseq: string | null;
  /** 1 when PERMANENTFLAGS contains \*. */
  custom: number;
  permitted: string[];
}

export interface Instance {
  folder: string;
  uid: number;
  rec: string;
  /** Server flags turned into keywords. */
  flags: string[];
  /** Gmail labels. */
  labels: string[];
  /** 1 when this backend created it with COPY, so it may delete it again. */
  ours: number;
}

export interface Rec {
  id: string;
  key: string;
  size: number | null;
  received: string | null;
  subject: string | null;
  fromText: string | null;
  keywords: string[];
  /** Keywords the server cannot store and no folder stands for. */
  local: string[];
  /** Last logged [mailboxIds, keywords]; null while the email is not on the server. */
  snap: string | null;
}

export type ChangeKind = 'created' | 'updated' | 'destroyed';

type Row = Record<string, any>;

export class ImapIndex {
  private readonly db: DatabaseSync;
  private readonly maxChanges: number;

  constructor(path: string, maxChanges = 50000) {
    this.maxChanges = maxChanges;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 30000');
    this.db.exec(SCHEMA);
    if (this.getMeta('epoch') === null) {
      this.setMeta('epoch', randomBytes(8).toString('hex'));
      this.setMeta('seq', '0');
      this.setMeta('floor', '0');
    }
  }

  close(): void {
    this.db.close();
  }

  /** Run fn as one transaction. The caller serializes calls, so holding it across awaits is safe. */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = await fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  private all(sql: string, ...params: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  getMeta(k: string): string | null {
    return this.all('SELECT v FROM meta WHERE k = ?', k)[0]?.v ?? null;
  }

  setMeta(k: string, v: string): void {
    this.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }

  // ---- folders ----

  folder(path: string): FolderRow | null {
    const r = this.all('SELECT * FROM folders WHERE path = ?', path)[0];
    return r ? ({ ...r, permitted: JSON.parse(r.permitted) } as FolderRow) : null;
  }

  folderPaths(): string[] {
    return this.all('SELECT path FROM folders').map((r) => r.path as string);
  }

  saveFolder(f: FolderRow): void {
    this.run(
      'INSERT OR REPLACE INTO folders (path, uidvalidity, uidnext, modseq, custom, permitted) VALUES (?, ?, ?, ?, ?, ?)',
      f.path, f.uidvalidity, f.uidnext, f.modseq, f.custom, JSON.stringify(f.permitted),
    );
  }

  dropFolder(path: string): void {
    this.run('DELETE FROM folders WHERE path = ?', path);
  }

  // ---- instances ----

  private toInstance(r: Row): Instance {
    return { folder: r.folder, uid: r.uid, rec: r.rec, flags: JSON.parse(r.flags), labels: JSON.parse(r.labels), ours: r.ours };
  }

  instancesOf(rec: string): Instance[] {
    return this.all('SELECT * FROM inst WHERE rec = ? ORDER BY folder, uid', rec).map((r) => this.toInstance(r));
  }

  instance(folder: string, uid: number): Instance | null {
    const r = this.all('SELECT * FROM inst WHERE folder = ? AND uid = ?', folder, uid)[0];
    return r ? this.toInstance(r) : null;
  }

  uidsIn(folder: string): number[] {
    return this.all('SELECT uid FROM inst WHERE folder = ? ORDER BY uid', folder).map((r) => r.uid as number);
  }

  saveInstance(i: Instance): void {
    this.run(
      'INSERT OR REPLACE INTO inst (folder, uid, rec, flags, labels, ours) VALUES (?, ?, ?, ?, ?, ?)',
      i.folder, i.uid, i.rec, JSON.stringify(i.flags), JSON.stringify(i.labels), i.ours,
    );
  }

  deleteInstance(folder: string, uid: number): void {
    this.run('DELETE FROM inst WHERE folder = ? AND uid = ?', folder, uid);
  }

  // ---- logical emails ----

  private toRec(r: Row): Rec {
    return {
      id: r.id,
      key: r.key,
      size: r.size,
      received: r.received,
      subject: r.subject,
      fromText: r.from_text,
      keywords: JSON.parse(r.keywords),
      local: JSON.parse(r.local),
      snap: r.snap,
    };
  }

  rec(id: string): Rec | null {
    const r = this.all('SELECT * FROM recs WHERE id = ?', id)[0];
    return r ? this.toRec(r) : null;
  }

  /** A record with this content that has no copy in the folder yet, preferring one still alive. */
  recForKey(key: string, folder: string): string | null {
    const r = this.all(
      `SELECT id FROM recs WHERE key = ? AND NOT EXISTS (SELECT 1 FROM inst WHERE inst.rec = recs.id AND inst.folder = ?)
       ORDER BY EXISTS (SELECT 1 FROM inst WHERE inst.rec = recs.id) DESC, rowid LIMIT 1`,
      key, folder,
    )[0];
    return r?.id ?? null;
  }

  saveRec(r: Rec): void {
    this.run(
      `INSERT INTO recs (id, key, size, received, subject, from_text, keywords, local, snap) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET keywords = excluded.keywords, local = excluded.local, snap = excluded.snap`,
      r.id, r.key, r.size, r.received, r.subject, r.fromText, JSON.stringify(r.keywords), JSON.stringify(r.local), r.snap,
    );
  }

  /** Ids of emails on the server, newest first. */
  liveIds(since: string | null): string[] {
    return this.all(
      `SELECT id FROM recs WHERE EXISTS (SELECT 1 FROM inst WHERE inst.rec = recs.id)
       AND (? IS NULL OR received > ?) ORDER BY received DESC, id DESC`,
      since, since,
    ).map((r) => r.id as string);
  }

  liveRecIds(): string[] {
    return this.all('SELECT DISTINCT rec FROM inst').map((r) => r.rec as string);
  }

  // ---- virtual keywords ----

  virtualKeywords(): { keyword: string; folder: string }[] {
    return this.all('SELECT keyword, folder FROM virtual_keywords') as { keyword: string; folder: string }[];
  }

  addVirtualKeyword(keyword: string, folder: string): void {
    this.run('INSERT OR REPLACE INTO virtual_keywords (keyword, folder) VALUES (?, ?)', keyword, folder);
  }

  // ---- change log ----

  private seq(): number {
    return Number(this.getMeta('seq'));
  }

  log(id: string, kind: ChangeKind): void {
    const seq = this.seq() + 1;
    this.setMeta('seq', String(seq));
    this.run('INSERT INTO changes (seq, id, kind) VALUES (?, ?, ?)', seq, id, kind);
    const cut = seq - this.maxChanges;
    if (cut > 0) {
      this.run('DELETE FROM changes WHERE seq <= ?', cut);
      if (cut > Number(this.getMeta('floor'))) this.setMeta('floor', String(cut));
    }
  }

  /** Make every state handed out so far uncomputable, which forces a full resync upstream. */
  invalidateStates(): void {
    const seq = this.seq() + 1;
    this.setMeta('seq', String(seq));
    this.setMeta('floor', String(seq));
  }

  state(): string {
    return `e1:${this.getMeta('epoch')}:${this.seq()}`;
  }

  /** Net changes since a state, or null when they cannot be calculated. */
  changesSince(state: string): { created: string[]; updated: string[]; destroyed: string[] } | null {
    const match = /^e1:([0-9a-f]+):(\d+)$/.exec(state);
    if (!match || match[1] !== this.getMeta('epoch')) return null;
    const since = Number(match[2]);
    if (since < Number(this.getMeta('floor')) || since > this.seq()) return null;
    const span = new Map<string, { first: ChangeKind; last: ChangeKind }>();
    for (const r of this.all('SELECT id, kind FROM changes WHERE seq > ? ORDER BY seq', since)) {
      const entry = span.get(r.id);
      if (entry) entry.last = r.kind;
      else span.set(r.id, { first: r.kind, last: r.kind });
    }
    const out = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] };
    for (const [id, { first, last }] of span) {
      const existed = first !== 'created';
      const exists = last !== 'destroyed';
      if (existed && exists) out.updated.push(id);
      else if (exists) out.created.push(id);
      else if (existed) out.destroyed.push(id);
    }
    return out;
  }
}
