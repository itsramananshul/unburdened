// SQLite tables for the web inbox, in the same database file as the worker and the agent
// (config.worker.dbPath). Tables are created with IF NOT EXISTS, so this needs no migration
// step and never touches the worker's or the agent's tables.
//
//   inbox_snippets      saved reply templates
//   inbox_mutes         muted threads: new mail in them is archived automatically
//   inbox_label_colors  colour per label/tag keyword
//   inbox_image_senders senders whose remote images are always shown
//   inbox_send_meta     per-send options the inbox adds (remind-me, read status, draft to remove)
//   inbox_tracked       messages sent with read status on: Message-ID, pixel token, MDN time
//   inbox_opens         tracking-pixel opens: only the token and the time

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox_snippets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  shortcut TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_mutes (
  thread_id TEXT PRIMARY KEY,
  subject TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_label_colors (
  keyword TEXT PRIMARY KEY,
  color TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_image_senders (
  sender TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS inbox_send_meta (
  send_id TEXT PRIMARY KEY,
  remind_days INTEGER,
  draft_id TEXT,
  message_id TEXT,
  handled_at INTEGER
);
CREATE TABLE IF NOT EXISTS inbox_tracked (
  send_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  token TEXT UNIQUE,
  subject TEXT,
  to_text TEXT,
  mdn INTEGER NOT NULL DEFAULT 0,
  mdn_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_tracked_message ON inbox_tracked(message_id);
CREATE TABLE IF NOT EXISTS inbox_opens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS inbox_opens_token ON inbox_opens(token);
CREATE TABLE IF NOT EXISTS inbox_ai_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export interface SnippetRow {
  id: number;
  name: string;
  shortcut: string;
  subject: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface MuteRow {
  threadId: string;
  subject: string | null;
  createdAt: number;
}

export interface SendMetaRow {
  sendId: string;
  remindDays: number | null;
  draftId: string | null;
  messageId: string | null;
  handledAt: number | null;
}

export interface TrackedRow {
  sendId: string;
  messageId: string;
  token: string | null;
  subject: string | null;
  toText: string | null;
  mdn: boolean;
  mdnAt: number | null;
  createdAt: number;
}

export interface OpenRow {
  token: string;
  at: number;
}

/** Most opens kept per tracked message, so a hostile client cannot fill the database. */
export const MAX_OPENS_PER_TOKEN = 50;

export class InboxStore {
  readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.cache.clear();
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  // ---- snippets ----

  private mapSnippet(r: Record<string, unknown>): SnippetRow {
    return {
      id: Number(r.id),
      name: String(r.name),
      shortcut: String(r.shortcut ?? ''),
      subject: String(r.subject ?? ''),
      body: String(r.body),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  listSnippets(): SnippetRow[] {
    return (this.stmt('SELECT * FROM inbox_snippets ORDER BY name COLLATE NOCASE, id').all() as Array<Record<string, unknown>>).map((r) => this.mapSnippet(r));
  }

  getSnippet(id: number): SnippetRow | null {
    const r = this.stmt('SELECT * FROM inbox_snippets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSnippet(r) : null;
  }

  insertSnippet(input: { name: string; shortcut: string; subject: string; body: string }, now: number): SnippetRow {
    const res = this.stmt('INSERT INTO inbox_snippets (name, shortcut, subject, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      input.name,
      input.shortcut,
      input.subject,
      input.body,
      now,
      now,
    );
    return this.getSnippet(Number(res.lastInsertRowid)) as SnippetRow;
  }

  updateSnippet(id: number, input: { name: string; shortcut: string; subject: string; body: string }, now: number): SnippetRow | null {
    const res = this.stmt('UPDATE inbox_snippets SET name = ?, shortcut = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?').run(
      input.name,
      input.shortcut,
      input.subject,
      input.body,
      now,
      id,
    );
    return Number(res.changes) > 0 ? this.getSnippet(id) : null;
  }

  deleteSnippet(id: number): boolean {
    return Number(this.stmt('DELETE FROM inbox_snippets WHERE id = ?').run(id).changes) > 0;
  }

  // ---- mutes ----

  mute(threadId: string, subject: string | null, now: number): void {
    this.stmt('INSERT OR IGNORE INTO inbox_mutes (thread_id, subject, created_at) VALUES (?, ?, ?)').run(threadId, subject, now);
  }

  unmute(threadId: string): boolean {
    return Number(this.stmt('DELETE FROM inbox_mutes WHERE thread_id = ?').run(threadId).changes) > 0;
  }

  // ---------- AI cache (style guide, Instant Reply suggestions) ----------

  aiCacheGet(key: string): { value: string; createdAt: number } | null {
    const r = this.stmt('SELECT value, created_at FROM inbox_ai_cache WHERE key = ?').get(key) as { value: string; created_at: number } | undefined;
    return r ? { value: r.value, createdAt: r.created_at } : null;
  }

  aiCacheSet(key: string, value: string, now: number): void {
    this.stmt('INSERT INTO inbox_ai_cache (key, value, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at').run(key, value, now);
    // Keep the cache small: Instant Reply rows older than 30 days go.
    this.stmt("DELETE FROM inbox_ai_cache WHERE key LIKE 'replies:%' AND created_at < ?").run(now - 30 * 86_400_000);
  }

  aiCacheDelete(key: string): void {
    this.stmt('DELETE FROM inbox_ai_cache WHERE key = ?').run(key);
  }

  isMuted(threadId: string): boolean {
    return this.stmt('SELECT 1 FROM inbox_mutes WHERE thread_id = ?').get(threadId) !== undefined;
  }

  listMutes(): MuteRow[] {
    return (this.stmt('SELECT * FROM inbox_mutes ORDER BY created_at DESC LIMIT 500').all() as Array<Record<string, unknown>>).map((r) => ({
      threadId: String(r.thread_id),
      subject: r.subject === null ? null : String(r.subject),
      createdAt: Number(r.created_at),
    }));
  }

  mutedThreadIds(): Set<string> {
    return new Set((this.stmt('SELECT thread_id FROM inbox_mutes').all() as Array<{ thread_id: string }>).map((r) => r.thread_id));
  }

  // ---- label colours ----

  labelColors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.stmt('SELECT keyword, color FROM inbox_label_colors').all() as Array<{ keyword: string; color: string }>) out[r.keyword] = r.color;
    return out;
  }

  setLabelColor(keyword: string, color: string | null): void {
    if (color === null) this.stmt('DELETE FROM inbox_label_colors WHERE keyword = ?').run(keyword);
    else this.stmt('INSERT INTO inbox_label_colors (keyword, color) VALUES (?, ?) ON CONFLICT(keyword) DO UPDATE SET color = excluded.color').run(keyword, color);
  }

  // ---- image senders ----

  imagesAllowedFor(sender: string): boolean {
    return this.stmt('SELECT 1 FROM inbox_image_senders WHERE sender = ?').get(sender.toLowerCase()) !== undefined;
  }

  allowImagesFrom(sender: string, now: number): void {
    this.stmt('INSERT OR IGNORE INTO inbox_image_senders (sender, created_at) VALUES (?, ?)').run(sender.toLowerCase(), now);
  }

  disallowImagesFrom(sender: string): void {
    this.stmt('DELETE FROM inbox_image_senders WHERE sender = ?').run(sender.toLowerCase());
  }

  listImageSenders(): string[] {
    return (this.stmt('SELECT sender FROM inbox_image_senders ORDER BY sender').all() as Array<{ sender: string }>).map((r) => r.sender);
  }

  // ---- send meta ----

  insertSendMeta(input: { sendId: string; remindDays: number | null; draftId: string | null; messageId: string | null }): void {
    this.stmt('INSERT OR REPLACE INTO inbox_send_meta (send_id, remind_days, draft_id, message_id, handled_at) VALUES (?, ?, ?, ?, NULL)').run(
      input.sendId,
      input.remindDays,
      input.draftId,
      input.messageId,
    );
  }

  getSendMeta(sendId: string): SendMetaRow | null {
    const r = this.stmt('SELECT * FROM inbox_send_meta WHERE send_id = ?').get(sendId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      sendId: String(r.send_id),
      remindDays: r.remind_days === null ? null : Number(r.remind_days),
      draftId: r.draft_id === null ? null : String(r.draft_id),
      messageId: r.message_id === null ? null : String(r.message_id),
      handledAt: r.handled_at === null ? null : Number(r.handled_at),
    };
  }

  /** Mark a send's meta as handled; false when another caller already did. */
  claimSendMeta(sendId: string, now: number): boolean {
    return Number(this.stmt('UPDATE inbox_send_meta SET handled_at = ? WHERE send_id = ? AND handled_at IS NULL').run(now, sendId).changes) > 0;
  }

  // ---- read status ----

  insertTracked(input: { sendId: string; messageId: string; token: string | null; subject: string; toText: string; mdn: boolean }, now: number): void {
    this.stmt('INSERT OR REPLACE INTO inbox_tracked (send_id, message_id, token, subject, to_text, mdn, mdn_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)').run(
      input.sendId,
      input.messageId,
      input.token,
      input.subject,
      input.toText,
      input.mdn ? 1 : 0,
      now,
    );
  }

  deleteTracked(sendId: string): void {
    this.stmt('DELETE FROM inbox_tracked WHERE send_id = ?').run(sendId);
  }

  private mapTracked(r: Record<string, unknown>): TrackedRow {
    return {
      sendId: String(r.send_id),
      messageId: String(r.message_id),
      token: r.token === null ? null : String(r.token),
      subject: r.subject === null ? null : String(r.subject),
      toText: r.to_text === null ? null : String(r.to_text),
      mdn: Number(r.mdn) === 1,
      mdnAt: r.mdn_at === null ? null : Number(r.mdn_at),
      createdAt: Number(r.created_at),
    };
  }

  listTracked(limit = 100): TrackedRow[] {
    return (this.stmt('SELECT * FROM inbox_tracked ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>).map((r) => this.mapTracked(r));
  }

  trackedByMessageId(messageId: string): TrackedRow | null {
    const r = this.stmt('SELECT * FROM inbox_tracked WHERE message_id = ?').get(messageId) as Record<string, unknown> | undefined;
    return r ? this.mapTracked(r) : null;
  }

  markMdn(messageId: string, at: number): boolean {
    return Number(this.stmt('UPDATE inbox_tracked SET mdn_at = ? WHERE message_id = ? AND mdn = 1 AND mdn_at IS NULL').run(at, messageId).changes) > 0;
  }

  /** Record a pixel open. Only tokens of tracked messages are stored, and at most MAX_OPENS_PER_TOKEN each. */
  recordOpen(token: string, at: number): boolean {
    const known = this.stmt('SELECT 1 FROM inbox_tracked WHERE token = ?').get(token) !== undefined;
    if (!known) return false;
    const count = Number((this.stmt('SELECT COUNT(*) AS n FROM inbox_opens WHERE token = ?').get(token) as { n: number }).n);
    if (count >= MAX_OPENS_PER_TOKEN) return false;
    this.stmt('INSERT INTO inbox_opens (token, at) VALUES (?, ?)').run(token, at);
    return true;
  }

  listOpens(limit = 200): OpenRow[] {
    return (this.stmt('SELECT token, at FROM inbox_opens ORDER BY at DESC, id DESC LIMIT ?').all(limit) as Array<{ token: string; at: number }>).map((r) => ({
      token: r.token,
      at: Number(r.at),
    }));
  }

  opensFor(token: string): number[] {
    return (this.stmt('SELECT at FROM inbox_opens WHERE token = ? ORDER BY at').all(token) as Array<{ at: number }>).map((r) => Number(r.at));
  }
}
