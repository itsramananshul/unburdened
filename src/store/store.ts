// Durable local state in SQLite (node:sqlite): runs, jobs, audit log, mirrors of the
// last-observed server state, corrections, suppressions, model outputs and decisions.
// The mail server is always the source of truth; this database is the worker's memory.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type JobStatus = 'queued' | 'running' | 'done' | 'dead' | 'superseded';
export type ChangeStatus = 'pending' | 'applied' | 'skipped' | 'failed' | 'conflict' | 'undone';
export type RunKind = 'backfill' | 'sync' | 'undo';
export type RunStatus = 'running' | 'done' | 'completed_with_errors' | 'failed';

export interface RunRow {
  id: number;
  kind: RunKind;
  dryRun: boolean;
  status: RunStatus;
  params: Record<string, unknown>;
  summary: Record<string, unknown> | null;
  reportPath: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface JobRow {
  id: number;
  emailId: string;
  kind: string;
  contentHash: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  runId: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EmailMirrorRow {
  emailId: string;
  contentHash: string;
  blobId: string | null;
  size: number | null;
  subject: string | null;
  fromText: string | null;
  receivedAt: string | null;
  keywords: string[];
  mailboxIds: string[];
  updatedAt: number;
}

export interface ChangeRow {
  id: number;
  runId: number;
  emailId: string;
  op: 'label' | 'undo';
  beforeKeywords: string[];
  beforeMailboxIds: string[];
  afterKeywords: string[];
  afterMailboxIds: string[];
  addedLabels: string[];
  addedKeywords: string[];
  addedMailboxIds: string[];
  reason: Record<string, unknown>;
  status: ChangeStatus;
  createdAt: number;
  appliedAt: number | null;
  undoneAt: number | null;
  undoneByRun: number | null;
  notes: string | null;
}

export interface ModelOutputRow {
  id: number;
  emailId: string;
  contentHash: string;
  runId: number | null;
  provider: string;
  model: string;
  promptVersion: string;
  rawOutput: string | null;
  parsedOutput: unknown;
  acceptedLabels: string[];
  rejectedLabels: unknown;
  createdAt: string;
}

export interface DecisionRow {
  emailId: string;
  contentHash: string;
  runId: number | null;
  decidedAt: string;
  applied: boolean;
  payload: Record<string, unknown>;
}

export interface CorrectionRow {
  id: number;
  emailId: string;
  label: string;
  action: 'removed' | 'added';
  subject: string | null;
  fromText: string | null;
  runId: number | null;
  detectedAt: string;
}

export interface MailboxRow {
  id: string;
  name: string;
  parentId: string | null;
  role: string | null;
  sortOrder: number | null;
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  summary TEXT,
  report_path TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'classify',
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  run_id INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (email_id, kind, content_hash)
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS emails (
  email_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL DEFAULT '',
  blob_id TEXT,
  size INTEGER,
  subject TEXT,
  from_text TEXT,
  received_at TEXT,
  keywords TEXT NOT NULL DEFAULT '[]',
  mailbox_ids TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL,
  email_id TEXT NOT NULL,
  op TEXT NOT NULL,
  before_keywords TEXT NOT NULL,
  before_mailbox_ids TEXT NOT NULL,
  after_keywords TEXT NOT NULL,
  after_mailbox_ids TEXT NOT NULL,
  added_labels TEXT NOT NULL DEFAULT '[]',
  added_keywords TEXT NOT NULL DEFAULT '[]',
  added_mailbox_ids TEXT NOT NULL DEFAULT '[]',
  reason TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  undone_at INTEGER,
  undone_by_run INTEGER,
  notes TEXT
);
CREATE INDEX IF NOT EXISTS changes_run ON changes (run_id);
CREATE INDEX IF NOT EXISTS changes_email ON changes (email_id);
CREATE INDEX IF NOT EXISTS changes_status ON changes (status);

CREATE TABLE IF NOT EXISTS model_outputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  run_id INTEGER,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  raw_output TEXT,
  parsed_output TEXT,
  accepted_labels TEXT NOT NULL DEFAULT '[]',
  rejected_labels TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS model_outputs_email ON model_outputs (email_id);

CREATE TABLE IF NOT EXISTS decisions (
  email_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  run_id INTEGER,
  decided_at TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  label TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT,
  from_text TEXT,
  run_id INTEGER,
  detected_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS suppressions (
  email_id TEXT NOT NULL,
  label TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (email_id, label)
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT,
  role TEXT,
  sort_order INTEGER,
  updated_at INTEGER NOT NULL
);
`;

const SCHEMA_VERSION = 1;

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
}

function uniqueSorted(list: string[]): string[] {
  return [...new Set(list)].sort();
}

export interface NewChangeInput {
  runId: number;
  emailId: string;
  op?: 'label' | 'undo';
  beforeKeywords: string[];
  beforeMailboxIds: string[];
  afterKeywords: string[];
  afterMailboxIds: string[];
  addedLabels?: string[];
  addedKeywords?: string[];
  addedMailboxIds?: string[];
  reason: Record<string, unknown>;
  now?: number;
}

export class Store {
  readonly db: DatabaseSync;
  readonly path: string;
  private readonly cache = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    this.path = dbPath;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    const version = row ? Number(row.user_version) : 0;
    if (version < 1) {
      this.transaction(() => {
        this.db.exec(SCHEMA_V1);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    }
  }

  close(): void {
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

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  // ---------- meta ----------

  getMeta(key: string): string | null {
    const row = this.stmt('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  deleteMeta(key: string): void {
    this.stmt('DELETE FROM meta WHERE key = ?').run(key);
  }

  // ---------- runs ----------

  createRun(input: { kind: RunKind; dryRun?: boolean; params?: Record<string, unknown>; now?: Date }): number {
    const now = input.now ?? new Date();
    const res = this.stmt('INSERT INTO runs (kind, dry_run, status, params, started_at) VALUES (?, ?, ?, ?, ?)').run(
      input.kind,
      input.dryRun ? 1 : 0,
      'running',
      JSON.stringify(input.params ?? {}),
      now.toISOString(),
    );
    return Number(res.lastInsertRowid);
  }

  finishRun(id: number, status: RunStatus, summary: Record<string, unknown>, reportPath: string | null = null, now: Date = new Date()): void {
    this.stmt('UPDATE runs SET status = ?, summary = ?, report_path = COALESCE(?, report_path), finished_at = ? WHERE id = ?').run(
      status,
      JSON.stringify(summary),
      reportPath,
      now.toISOString(),
      id,
    );
  }

  private mapRun(r: Record<string, unknown>): RunRow {
    return {
      id: Number(r.id),
      kind: String(r.kind) as RunKind,
      dryRun: Number(r.dry_run) === 1,
      status: String(r.status) as RunStatus,
      params: parseJson<Record<string, unknown>>(r.params as string, {}),
      summary: parseJson<Record<string, unknown> | null>(r.summary as string | null, null),
      reportPath: (r.report_path as string | null) ?? null,
      startedAt: String(r.started_at),
      finishedAt: (r.finished_at as string | null) ?? null,
    };
  }

  getRun(id: number): RunRow | null {
    const row = this.stmt('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapRun(row) : null;
  }

  listRuns(limit = 50): RunRow[] {
    const rows = this.stmt('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  /** Mark runs left in 'running' by a crashed process as failed (called at worker startup). */
  closeInterruptedRuns(errorSummary: Record<string, unknown>, now: Date = new Date()): number {
    const rows = this.stmt("SELECT id FROM runs WHERE status = 'running'").all() as { id: number }[];
    for (const r of rows) {
      this.finishRun(Number(r.id), 'failed', { ...errorSummary, crashRecovered: true }, null, now);
    }
    return rows.length;
  }

  // ---------- jobs ----------

  private mapJob(r: Record<string, unknown>): JobRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      kind: String(r.kind),
      contentHash: String(r.content_hash),
      status: String(r.status) as JobStatus,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      nextAttemptAt: Number(r.next_attempt_at),
      runId: r.run_id === null || r.run_id === undefined ? null : Number(r.run_id),
      lastError: (r.last_error as string | null) ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  /**
   * Enqueue a classification job. De-duplicated by (email, kind, content hash): an existing
   * queued/running/done job is reused. A dead job (all attempts used) is revived for the new run.
   */
  enqueueJob(input: { emailId: string; contentHash: string; runId: number | null; maxAttempts: number; now?: number; kind?: string }): { id: number; created: boolean; revived: boolean; adopted: boolean } {
    const now = input.now ?? Date.now();
    const kind = input.kind ?? 'classify';
    const existing = this.stmt('SELECT * FROM jobs WHERE email_id = ? AND kind = ? AND content_hash = ?').get(input.emailId, kind, input.contentHash) as Record<string, unknown> | undefined;
    if (existing) {
      const job = this.mapJob(existing);
      if (job.status === 'dead' || job.status === 'superseded') {
        this.stmt("UPDATE jobs SET status = 'queued', attempts = 0, next_attempt_at = ?, run_id = ?, max_attempts = ?, last_error = NULL, updated_at = ? WHERE id = ?").run(
          now,
          input.runId,
          input.maxAttempts,
          now,
          job.id,
        );
        return { id: job.id, created: false, revived: true, adopted: false };
      }
      if (job.status === 'queued' && job.runId !== input.runId) {
        // A new run (e.g. a resumed backfill) takes ownership of a still-queued job so its
        // audit rows are attributed to the run that actually applied them.
        this.stmt('UPDATE jobs SET run_id = ?, updated_at = ? WHERE id = ?').run(input.runId, now, job.id);
        return { id: job.id, created: false, revived: false, adopted: true };
      }
      return { id: job.id, created: false, revived: false, adopted: false };
    }
    const res = this.stmt(
      "INSERT INTO jobs (email_id, kind, content_hash, status, attempts, max_attempts, next_attempt_at, run_id, created_at, updated_at) VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)",
    ).run(input.emailId, kind, input.contentHash, input.maxAttempts, now, input.runId, now, now);
    return { id: Number(res.lastInsertRowid), created: true, revived: false, adopted: false };
  }

  /** Cancel queued jobs for an email that no longer exists on the server. */
  supersedeQueuedJobsForEmail(emailId: string, note: string, now: number = Date.now()): number {
    const res = this.stmt("UPDATE jobs SET status = 'superseded', last_error = ?, updated_at = ? WHERE email_id = ? AND status = 'queued'").run(note, now, emailId);
    return Number(res.changes ?? 0);
  }

  getJob(id: number): JobRow | null {
    const row = this.stmt('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  findJob(emailId: string, contentHash: string, kind = 'classify'): JobRow | null {
    const row = this.stmt('SELECT * FROM jobs WHERE email_id = ? AND kind = ? AND content_hash = ?').get(emailId, kind, contentHash) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : null;
  }

  listJobs(filter: { emailId?: string; status?: JobStatus } = {}): JobRow[] {
    if (filter.emailId && filter.status) {
      return (this.stmt('SELECT * FROM jobs WHERE email_id = ? AND status = ? ORDER BY id').all(filter.emailId, filter.status) as Record<string, unknown>[]).map((r) => this.mapJob(r));
    }
    if (filter.emailId) {
      return (this.stmt('SELECT * FROM jobs WHERE email_id = ? ORDER BY id').all(filter.emailId) as Record<string, unknown>[]).map((r) => this.mapJob(r));
    }
    if (filter.status) {
      return (this.stmt('SELECT * FROM jobs WHERE status = ? ORDER BY id').all(filter.status) as Record<string, unknown>[]).map((r) => this.mapJob(r));
    }
    return (this.stmt('SELECT * FROM jobs ORDER BY id').all() as Record<string, unknown>[]).map((r) => this.mapJob(r));
  }

  /** Atomically claim the next due job (status queued, next_attempt_at <= now). Increments attempts. */
  claimNextJob(now: number): JobRow | null {
    return this.transaction(() => {
      const row = this.stmt("SELECT * FROM jobs WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT 1").get(now) as Record<string, unknown> | undefined;
      if (!row) return null;
      const id = Number(row.id);
      this.stmt("UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'").run(now, id);
      return this.getJob(id);
    });
  }

  completeJob(id: number, now: number = Date.now()): void {
    this.stmt("UPDATE jobs SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?").run(now, id);
  }

  supersedeJob(id: number, note: string | null, now: number = Date.now()): void {
    this.stmt("UPDATE jobs SET status = 'superseded', last_error = ?, updated_at = ? WHERE id = ?").run(note, now, id);
  }

  /** Record a failed attempt. Retries later with exponential backoff until max attempts, then dead. */
  failJob(id: number, error: string, opts: { now: number; retryBaseMs: number; retryMaxMs: number }): JobRow {
    const job = this.getJob(id);
    if (!job) throw new Error(`job ${id} not found`);
    if (job.attempts >= job.maxAttempts) {
      this.stmt("UPDATE jobs SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?").run(error.slice(0, 1000), opts.now, id);
    } else {
      const delay = Math.min(opts.retryMaxMs, opts.retryBaseMs * 2 ** Math.max(0, job.attempts - 1));
      this.stmt("UPDATE jobs SET status = 'queued', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?").run(opts.now + delay, error.slice(0, 1000), opts.now, id);
    }
    return this.getJob(id)!;
  }

  /**
   * Crash recovery: jobs left 'running' go back to the queue (or dead if they already used
   * all attempts). Returns the number of jobs touched.
   */
  recoverRunningJobs(now: number = Date.now()): number {
    return this.transaction(() => {
      const running = this.stmt("SELECT * FROM jobs WHERE status = 'running'").all() as Record<string, unknown>[];
      for (const r of running) {
        const job = this.mapJob(r);
        if (job.attempts >= job.maxAttempts) {
          this.stmt("UPDATE jobs SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ?").run('interrupted during final attempt', now, job.id);
        } else {
          this.stmt("UPDATE jobs SET status = 'queued', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?").run(now, 'interrupted by restart', now, job.id);
        }
      }
      return running.length;
    });
  }

  /** Change the content hash of a job (content changed after enqueue). False on duplicate conflict. */
  retargetJobHash(id: number, contentHash: string, now: number = Date.now()): boolean {
    this.db.exec('SAVEPOINT retarget');
    try {
      this.stmt('UPDATE jobs SET content_hash = ?, updated_at = ? WHERE id = ?').run(contentHash, now, id);
      this.db.exec('RELEASE retarget');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK TO retarget');
      this.db.exec('RELEASE retarget');
      if (/UNIQUE/i.test(String((err as Error).message))) return false;
      throw err;
    }
  }

  earliestQueuedJobTime(): number | null {
    const row = this.stmt("SELECT MIN(next_attempt_at) AS t FROM jobs WHERE status = 'queued'").get() as { t: number | null } | undefined;
    return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
  }

  // ---------- email mirror ----------

  private mapMirror(r: Record<string, unknown>): EmailMirrorRow {
    return {
      emailId: String(r.email_id),
      contentHash: str(r.content_hash ?? ''),
      blobId: (r.blob_id as string | null) ?? null,
      size: r.size === null || r.size === undefined ? null : Number(r.size),
      subject: (r.subject as string | null) ?? null,
      fromText: (r.from_text as string | null) ?? null,
      receivedAt: (r.received_at as string | null) ?? null,
      keywords: parseJson<string[]>(r.keywords as string, []),
      mailboxIds: parseJson<string[]>(r.mailbox_ids as string, []),
      updatedAt: Number(r.updated_at),
    };
  }

  upsertMirror(input: {
    emailId: string;
    contentHash?: string;
    blobId?: string | null;
    size?: number | null;
    subject?: string | null;
    fromText?: string | null;
    receivedAt?: string | null;
    keywords: string[];
    mailboxIds: string[];
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    const prev = this.getMirror(input.emailId);
    this.stmt(
      `INSERT INTO emails (email_id, content_hash, blob_id, size, subject, from_text, received_at, keywords, mailbox_ids, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id) DO UPDATE SET
         content_hash = excluded.content_hash, blob_id = excluded.blob_id, size = excluded.size,
         subject = excluded.subject, from_text = excluded.from_text, received_at = excluded.received_at,
         keywords = excluded.keywords, mailbox_ids = excluded.mailbox_ids, updated_at = excluded.updated_at`,
    ).run(
      input.emailId,
      input.contentHash ?? prev?.contentHash ?? '',
      input.blobId !== undefined ? input.blobId : (prev?.blobId ?? null),
      input.size !== undefined ? input.size : (prev?.size ?? null),
      input.subject !== undefined ? input.subject : (prev?.subject ?? null),
      input.fromText !== undefined ? input.fromText : (prev?.fromText ?? null),
      input.receivedAt !== undefined ? input.receivedAt : (prev?.receivedAt ?? null),
      JSON.stringify(uniqueSorted(input.keywords)),
      JSON.stringify(uniqueSorted(input.mailboxIds)),
      now,
    );
  }

  getMirror(emailId: string): EmailMirrorRow | null {
    const row = this.stmt('SELECT * FROM emails WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    return row ? this.mapMirror(row) : null;
  }

  listMirrors(limit = 1000): EmailMirrorRow[] {
    return (this.stmt('SELECT * FROM emails ORDER BY email_id LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapMirror(r));
  }

  deleteMirror(emailId: string): void {
    this.stmt('DELETE FROM emails WHERE email_id = ?').run(emailId);
  }

  // ---------- audit log (changes) ----------

  private mapChange(r: Record<string, unknown>): ChangeRow {
    return {
      id: Number(r.id),
      runId: Number(r.run_id),
      emailId: String(r.email_id),
      op: String(r.op) as 'label' | 'undo',
      beforeKeywords: parseJson<string[]>(r.before_keywords as string, []),
      beforeMailboxIds: parseJson<string[]>(r.before_mailbox_ids as string, []),
      afterKeywords: parseJson<string[]>(r.after_keywords as string, []),
      afterMailboxIds: parseJson<string[]>(r.after_mailbox_ids as string, []),
      addedLabels: parseJson<string[]>(r.added_labels as string, []),
      addedKeywords: parseJson<string[]>(r.added_keywords as string, []),
      addedMailboxIds: parseJson<string[]>(r.added_mailbox_ids as string, []),
      reason: parseJson<Record<string, unknown>>(r.reason as string, {}),
      status: String(r.status) as ChangeStatus,
      createdAt: Number(r.created_at),
      appliedAt: r.applied_at === null || r.applied_at === undefined ? null : Number(r.applied_at),
      undoneAt: r.undone_at === null || r.undone_at === undefined ? null : Number(r.undone_at),
      undoneByRun: r.undone_by_run === null || r.undone_by_run === undefined ? null : Number(r.undone_by_run),
      notes: (r.notes as string | null) ?? null,
    };
  }

  /** Insert an audit row in 'pending' state before touching the server. */
  insertPendingChange(input: NewChangeInput): number {
    const res = this.stmt(
      `INSERT INTO changes (run_id, email_id, op, before_keywords, before_mailbox_ids, after_keywords, after_mailbox_ids, added_labels, added_keywords, added_mailbox_ids, reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(
      input.runId,
      input.emailId,
      input.op ?? 'label',
      JSON.stringify(uniqueSorted(input.beforeKeywords)),
      JSON.stringify(uniqueSorted(input.beforeMailboxIds)),
      JSON.stringify(uniqueSorted(input.afterKeywords)),
      JSON.stringify(uniqueSorted(input.afterMailboxIds)),
      JSON.stringify(input.addedLabels ?? []),
      JSON.stringify(uniqueSorted(input.addedKeywords ?? [])),
      JSON.stringify(uniqueSorted(input.addedMailboxIds ?? [])),
      JSON.stringify(input.reason),
      input.now ?? Date.now(),
    );
    return Number(res.lastInsertRowid);
  }

  getChange(id: number): ChangeRow | null {
    const row = this.stmt('SELECT * FROM changes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapChange(row) : null;
  }

  listPendingChanges(): ChangeRow[] {
    return (this.stmt("SELECT * FROM changes WHERE status = 'pending' ORDER BY id").all() as Record<string, unknown>[]).map((r) => this.mapChange(r));
  }

  listChangesByRun(runId: number): ChangeRow[] {
    return (this.stmt('SELECT * FROM changes WHERE run_id = ? ORDER BY id').all(runId) as Record<string, unknown>[]).map((r) => this.mapChange(r));
  }

  listChangesByEmail(emailId: string): ChangeRow[] {
    return (this.stmt('SELECT * FROM changes WHERE email_id = ? ORDER BY id').all(emailId) as Record<string, unknown>[]).map((r) => this.mapChange(r));
  }

  markChangeApplied(id: number, observed: { keywords: string[]; mailboxIds: string[] }, notes: string | null = null, now: number = Date.now()): void {
    this.stmt("UPDATE changes SET status = 'applied', after_keywords = ?, after_mailbox_ids = ?, applied_at = ?, notes = ? WHERE id = ?").run(
      JSON.stringify(uniqueSorted(observed.keywords)),
      JSON.stringify(uniqueSorted(observed.mailboxIds)),
      now,
      notes,
      id,
    );
  }

  markChangeStatus(id: number, status: ChangeStatus, notes: string | null = null): void {
    this.stmt('UPDATE changes SET status = ?, notes = ? WHERE id = ?').run(status, notes, id);
  }

  markChangeUndone(id: number, undoRunId: number, now: number = Date.now()): void {
    this.stmt("UPDATE changes SET status = 'undone', undone_at = ?, undone_by_run = ? WHERE id = ?").run(now, undoRunId, id);
  }

  setChangeNotes(id: number, notes: string | null): void {
    this.stmt('UPDATE changes SET notes = ? WHERE id = ?').run(notes, id);
  }

  // ---------- model outputs ----------

  insertModelOutput(input: {
    emailId: string;
    contentHash: string;
    runId: number | null;
    provider: string;
    model: string;
    promptVersion: string;
    rawOutput: string | null;
    parsedOutput: unknown;
    acceptedLabels: string[];
    rejectedLabels: unknown;
    now?: Date;
  }): number {
    const res = this.stmt(
      `INSERT INTO model_outputs (email_id, content_hash, run_id, provider, model, prompt_version, raw_output, parsed_output, accepted_labels, rejected_labels, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.emailId,
      input.contentHash,
      input.runId,
      input.provider,
      input.model,
      input.promptVersion,
      input.rawOutput,
      input.parsedOutput === null || input.parsedOutput === undefined ? null : JSON.stringify(input.parsedOutput),
      JSON.stringify(input.acceptedLabels),
      JSON.stringify(input.rejectedLabels ?? []),
      (input.now ?? new Date()).toISOString(),
    );
    return Number(res.lastInsertRowid);
  }

  listModelOutputs(emailId: string): ModelOutputRow[] {
    const rows = this.stmt('SELECT * FROM model_outputs WHERE email_id = ? ORDER BY id').all(emailId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      emailId: String(r.email_id),
      contentHash: String(r.content_hash),
      runId: r.run_id === null ? null : Number(r.run_id),
      provider: String(r.provider),
      model: String(r.model),
      promptVersion: String(r.prompt_version),
      rawOutput: (r.raw_output as string | null) ?? null,
      parsedOutput: parseJson<unknown>(r.parsed_output as string | null, null),
      acceptedLabels: parseJson<string[]>(r.accepted_labels as string, []),
      rejectedLabels: parseJson<unknown>(r.rejected_labels as string, []),
      createdAt: String(r.created_at),
    }));
  }

  // ---------- decisions ----------

  saveDecision(input: { emailId: string; contentHash: string; runId: number | null; applied: boolean; payload: Record<string, unknown>; now?: Date }): void {
    this.stmt(
      `INSERT INTO decisions (email_id, content_hash, run_id, decided_at, applied, payload) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id) DO UPDATE SET content_hash = excluded.content_hash, run_id = excluded.run_id, decided_at = excluded.decided_at, applied = excluded.applied, payload = excluded.payload`,
    ).run(input.emailId, input.contentHash, input.runId, (input.now ?? new Date()).toISOString(), input.applied ? 1 : 0, JSON.stringify(input.payload));
  }

  getDecision(emailId: string): DecisionRow | null {
    const r = this.stmt('SELECT * FROM decisions WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      emailId: String(r.email_id),
      contentHash: String(r.content_hash),
      runId: r.run_id === null ? null : Number(r.run_id),
      decidedAt: String(r.decided_at),
      applied: Number(r.applied) === 1,
      payload: parseJson<Record<string, unknown>>(r.payload as string, {}),
    };
  }

  // ---------- corrections ----------

  insertCorrection(input: { emailId: string; label: string; action: 'removed' | 'added'; subject: string | null; fromText: string | null; runId: number | null; now?: Date }): number {
    const res = this.stmt('INSERT INTO corrections (email_id, label, action, subject, from_text, run_id, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      input.emailId,
      input.label,
      input.action,
      input.subject,
      input.fromText,
      input.runId,
      (input.now ?? new Date()).toISOString(),
    );
    return Number(res.lastInsertRowid);
  }

  private mapCorrection(r: Record<string, unknown>): CorrectionRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      label: String(r.label),
      action: String(r.action) as 'removed' | 'added',
      subject: (r.subject as string | null) ?? null,
      fromText: (r.from_text as string | null) ?? null,
      runId: r.run_id === null || r.run_id === undefined ? null : Number(r.run_id),
      detectedAt: String(r.detected_at),
    };
  }

  recentCorrections(limit: number): CorrectionRow[] {
    if (limit <= 0) return [];
    return (this.stmt('SELECT * FROM corrections ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapCorrection(r));
  }

  correctionsForEmail(emailId: string): CorrectionRow[] {
    return (this.stmt('SELECT * FROM corrections WHERE email_id = ? ORDER BY id').all(emailId) as Record<string, unknown>[]).map((r) => this.mapCorrection(r));
  }

  listCorrections(limit = 200): CorrectionRow[] {
    return (this.stmt('SELECT * FROM corrections ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapCorrection(r));
  }

  // ---------- suppressions ----------

  addSuppression(emailId: string, label: string, reason: 'user-removed' | 'undo', now: Date = new Date()): void {
    this.stmt('INSERT INTO suppressions (email_id, label, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(email_id, label) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at').run(
      emailId,
      label,
      reason,
      now.toISOString(),
    );
  }

  removeSuppression(emailId: string, label: string): void {
    this.stmt('DELETE FROM suppressions WHERE email_id = ? AND label = ?').run(emailId, label);
  }

  getSuppressions(emailId: string): string[] {
    const rows = this.stmt('SELECT label FROM suppressions WHERE email_id = ?').all(emailId) as { label: string }[];
    return rows.map((r) => r.label);
  }

  isSuppressed(emailId: string, label: string): boolean {
    const row = this.stmt('SELECT 1 AS x FROM suppressions WHERE email_id = ? AND label = ?').get(emailId, label) as { x: number } | undefined;
    return row !== undefined;
  }

  // ---------- mailboxes cache ----------

  replaceMailboxes(list: MailboxRow[], now: number = Date.now()): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM mailboxes');
      const ins = this.stmt('INSERT INTO mailboxes (id, name, parent_id, role, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const m of list) ins.run(m.id, m.name, m.parentId, m.role, m.sortOrder, now);
    });
  }

  upsertMailbox(m: MailboxRow, now: number = Date.now()): void {
    this.stmt(
      `INSERT INTO mailboxes (id, name, parent_id, role, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, role = excluded.role, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
    ).run(m.id, m.name, m.parentId, m.role, m.sortOrder, now);
  }

  listMailboxes(): MailboxRow[] {
    return (this.stmt('SELECT * FROM mailboxes ORDER BY sort_order, id').all() as Record<string, unknown>[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      parentId: (r.parent_id as string | null) ?? null,
      role: (r.role as string | null) ?? null,
      sortOrder: r.sort_order === null || r.sort_order === undefined ? null : Number(r.sort_order),
    }));
  }
}
