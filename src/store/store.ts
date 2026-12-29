// Durable local state in SQLite (node:sqlite): runs, jobs, audit log, mirrors of the
// last-observed server state, corrections, suppressions, model outputs and decisions.
// The mail server is always the source of truth; this database is the worker's memory.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type JobStatus = 'queued' | 'running' | 'done' | 'dead' | 'superseded';
export type ChangeStatus = 'pending' | 'applied' | 'skipped' | 'failed' | 'conflict' | 'undone';
export type ChangeOp =
  | 'label'
  | 'undo'
  | 'archive'
  | 'archive-undo'
  | 'snooze'
  | 'followup'
  | 'file'
  | 'file-undo'
  | 'reminder'
  | 'reminder-undo'
  | 'draft'
  | 'draft-undo'
  | 'workflow'
  | 'workflow-undo';
export type RunKind = 'backfill' | 'sync' | 'undo' | 'archive' | 'snooze' | 'followup' | 'briefing' | 'webhook' | 'file' | 'reminder' | 'draft' | 'workflow';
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
  threadId: string | null;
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
  op: ChangeOp;
  beforeKeywords: string[];
  beforeMailboxIds: string[];
  afterKeywords: string[];
  afterMailboxIds: string[];
  addedLabels: string[];
  addedKeywords: string[];
  addedMailboxIds: string[];
  removedKeywords: string[];
  removedMailboxIds: string[];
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

export interface PriorityRow {
  emailId: string;
  contentHash: string;
  priority: 'important' | 'other';
  confidence: number;
  source: 'rule' | 'model' | 'default';
  reason: string;
  ruleId: string | null;
  decidedAt: string;
}

export interface AuditEventRow {
  id: number;
  kind: string;
  emailId: string | null;
  threadId: string | null;
  subject: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export type SnoozeStatus = 'pending' | 'firing' | 'returned' | 'cancelled' | 'gone';

export interface SnoozeRow {
  id: number;
  emailId: string;
  mailboxId: string;
  optionId: string;
  wakeAt: number;
  status: SnoozeStatus;
  subject: string | null;
  createdAt: number;
  updatedAt: number;
  firedAt: number | null;
}

export type FollowUpStatus = 'pending' | 'firing' | 'notified' | 'cancelled-reply' | 'cancelled-optout' | 'cancelled' | 'gone';

export interface FollowUpRow {
  id: number;
  emailId: string;
  threadId: string | null;
  contentHash: string | null;
  subject: string | null;
  toText: string | null;
  asks: boolean;
  confidence: number | null;
  reason: string | null;
  dueAt: number;
  status: FollowUpStatus;
  createdAt: number;
  updatedAt: number;
  firedAt: number | null;
}

export interface FollowUpOptoutRow {
  emailId: string;
  threadId: string | null;
  createdAt: number;
}

export type BriefingStatus = 'building' | 'created' | 'failed';

export interface BriefingRow {
  localDate: string;
  status: BriefingStatus;
  emailId: string | null;
  subject: string | null;
  content: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export type WebhookDeliveryStatus = 'pending' | 'sent' | 'failed';

export interface WebhookDeliveryRow {
  id: number;
  emailId: string;
  contentHash: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SummaryRow {
  emailId: string;
  contentHash: string;
  summary: string;
  provider: string | null;
  model: string | null;
  createdAt: number;
}

export type ReminderStatus = 'pending' | 'firing' | 'notified' | 'cancelled-reply' | 'cancelled-optout' | 'gone';

export interface ReminderRow {
  id: number;
  emailId: string;
  threadId: string | null;
  subject: string | null;
  fromText: string | null;
  receivedAt: number | null;
  dueAt: number;
  status: ReminderStatus;
  createdAt: number;
  updatedAt: number;
  firedAt: number | null;
}

export type AutoDraftStatus = 'creating' | 'created' | 'failed' | 'undone';

export interface AutoDraftRow {
  id: number;
  sourceEmailId: string;
  threadKey: string;
  draftEmailId: string | null;
  messageId: string;
  toText: string | null;
  subject: string | null;
  status: AutoDraftStatus;
  runId: number | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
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

const SCHEMA_VERSION = 3;

// Schema version 2: inbox autopilot tables (priority, audit events, snoozes, follow-ups,
// briefings, webhook deliveries) plus thread ids and removed-item tracking on changes.
const SCHEMA_V2 = `
ALTER TABLE emails ADD COLUMN thread_id TEXT;
ALTER TABLE changes ADD COLUMN removed_keywords TEXT NOT NULL DEFAULT '[]';
ALTER TABLE changes ADD COLUMN removed_mailbox_ids TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS priorities (
  email_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  priority TEXT NOT NULL,
  confidence REAL NOT NULL,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  rule_id TEXT,
  decided_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  email_id TEXT,
  thread_id TEXT,
  subject TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_events_email ON audit_events (email_id);
CREATE INDEX IF NOT EXISTS audit_events_kind ON audit_events (kind);

CREATE TABLE IF NOT EXISTS snoozes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  option_id TEXT NOT NULL,
  wake_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  subject TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS snoozes_due ON snoozes (status, wake_at);
CREATE INDEX IF NOT EXISTS snoozes_email ON snoozes (email_id);

CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL UNIQUE,
  thread_id TEXT,
  content_hash TEXT,
  subject TEXT,
  to_text TEXT,
  asks INTEGER NOT NULL DEFAULT 1,
  confidence REAL,
  reason TEXT,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS followups_due ON followups (status, due_at);
CREATE INDEX IF NOT EXISTS followups_thread ON followups (thread_id);

CREATE TABLE IF NOT EXISTS followup_optouts (
  email_id TEXT PRIMARY KEY,
  thread_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS followup_optouts_thread ON followup_optouts (thread_id);

CREATE TABLE IF NOT EXISTS briefings (
  local_date TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  email_id TEXT,
  subject TEXT,
  content TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_status INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (email_id, content_hash)
);
`;

// Schema version 3: automatic inbox features (one-line summaries, reminders for incoming
// mail that needs a reply, and reply drafts written by the worker).
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS summaries (
  email_id TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS summaries_created ON summaries (created_at);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT NOT NULL UNIQUE,
  thread_id TEXT,
  subject TEXT,
  from_text TEXT,
  received_at INTEGER,
  due_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  fired_at INTEGER
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (status, due_at);
CREATE INDEX IF NOT EXISTS reminders_thread ON reminders (thread_id);

CREATE TABLE IF NOT EXISTS auto_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_email_id TEXT NOT NULL UNIQUE,
  thread_key TEXT NOT NULL UNIQUE,
  draft_email_id TEXT,
  message_id TEXT NOT NULL,
  to_text TEXT,
  subject TEXT,
  status TEXT NOT NULL,
  run_id INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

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
  op?: ChangeOp;
  beforeKeywords: string[];
  beforeMailboxIds: string[];
  afterKeywords: string[];
  afterMailboxIds: string[];
  addedLabels?: string[];
  addedKeywords?: string[];
  addedMailboxIds?: string[];
  removedKeywords?: string[];
  removedMailboxIds?: string[];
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
        this.db.exec('PRAGMA user_version = 1');
      });
    }
    if (version < 2) {
      this.transaction(() => {
        this.db.exec(SCHEMA_V2);
        this.db.exec('PRAGMA user_version = 2');
      });
    }
    if (version < 3) {
      this.transaction(() => {
        this.db.exec(SCHEMA_V3);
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
      threadId: (r.thread_id as string | null) ?? null,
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
    threadId?: string | null;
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
      `INSERT INTO emails (email_id, thread_id, content_hash, blob_id, size, subject, from_text, received_at, keywords, mailbox_ids, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id) DO UPDATE SET
         thread_id = excluded.thread_id,
         content_hash = excluded.content_hash, blob_id = excluded.blob_id, size = excluded.size,
         subject = excluded.subject, from_text = excluded.from_text, received_at = excluded.received_at,
         keywords = excluded.keywords, mailbox_ids = excluded.mailbox_ids, updated_at = excluded.updated_at`,
    ).run(
      input.emailId,
      input.threadId !== undefined ? input.threadId : (prev?.threadId ?? null),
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

  listMirrorsByThread(threadId: string): EmailMirrorRow[] {
    return (this.stmt('SELECT * FROM emails WHERE thread_id = ? ORDER BY email_id').all(threadId) as Record<string, unknown>[]).map((r) => this.mapMirror(r));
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
      op: String(r.op) as ChangeOp,
      beforeKeywords: parseJson<string[]>(r.before_keywords as string, []),
      beforeMailboxIds: parseJson<string[]>(r.before_mailbox_ids as string, []),
      afterKeywords: parseJson<string[]>(r.after_keywords as string, []),
      afterMailboxIds: parseJson<string[]>(r.after_mailbox_ids as string, []),
      addedLabels: parseJson<string[]>(r.added_labels as string, []),
      addedKeywords: parseJson<string[]>(r.added_keywords as string, []),
      addedMailboxIds: parseJson<string[]>(r.added_mailbox_ids as string, []),
      removedKeywords: parseJson<string[]>(r.removed_keywords as string, []),
      removedMailboxIds: parseJson<string[]>(r.removed_mailbox_ids as string, []),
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
      `INSERT INTO changes (run_id, email_id, op, before_keywords, before_mailbox_ids, after_keywords, after_mailbox_ids, added_labels, added_keywords, added_mailbox_ids, removed_keywords, removed_mailbox_ids, reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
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
      JSON.stringify(uniqueSorted(input.removedKeywords ?? [])),
      JSON.stringify(uniqueSorted(input.removedMailboxIds ?? [])),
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

  // ---------- priorities ----------

  savePriority(input: {
    emailId: string;
    contentHash: string;
    priority: 'important' | 'other';
    confidence: number;
    source: 'rule' | 'model' | 'default';
    reason: string;
    ruleId?: string | null;
    now?: Date;
  }): void {
    this.stmt(
      `INSERT INTO priorities (email_id, content_hash, priority, confidence, source, reason, rule_id, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id) DO UPDATE SET
         content_hash = excluded.content_hash, priority = excluded.priority, confidence = excluded.confidence,
         source = excluded.source, reason = excluded.reason, rule_id = excluded.rule_id, decided_at = excluded.decided_at`,
    ).run(
      input.emailId,
      input.contentHash,
      input.priority,
      input.confidence,
      input.source,
      input.reason,
      input.ruleId ?? null,
      (input.now ?? new Date()).toISOString(),
    );
  }

  getPriority(emailId: string): PriorityRow | null {
    const r = this.stmt('SELECT * FROM priorities WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      emailId: String(r.email_id),
      contentHash: String(r.content_hash),
      priority: String(r.priority) as 'important' | 'other',
      confidence: Number(r.confidence),
      source: String(r.source) as 'rule' | 'model' | 'default',
      reason: String(r.reason),
      ruleId: (r.rule_id as string | null) ?? null,
      decidedAt: String(r.decided_at),
    };
  }

  // ---------- audit events ----------

  addAuditEvent(input: { kind: string; emailId?: string | null; threadId?: string | null; subject?: string | null; detail?: Record<string, unknown>; now?: number }): number {
    const res = this.stmt('INSERT INTO audit_events (kind, email_id, thread_id, subject, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      input.kind,
      input.emailId ?? null,
      input.threadId ?? null,
      input.subject ?? null,
      JSON.stringify(input.detail ?? {}),
      input.now ?? Date.now(),
    );
    return Number(res.lastInsertRowid);
  }

  private mapAuditEvent(r: Record<string, unknown>): AuditEventRow {
    return {
      id: Number(r.id),
      kind: String(r.kind),
      emailId: (r.email_id as string | null) ?? null,
      threadId: (r.thread_id as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      detail: parseJson<Record<string, unknown>>(r.detail as string, {}),
      createdAt: Number(r.created_at),
    };
  }

  listAuditEvents(filter: { emailId?: string; kind?: string; limit?: number } = {}): AuditEventRow[] {
    const limit = filter.limit ?? 200;
    if (filter.emailId && filter.kind) {
      return (this.stmt('SELECT * FROM audit_events WHERE email_id = ? AND kind = ? ORDER BY id DESC LIMIT ?').all(filter.emailId, filter.kind, limit) as Record<string, unknown>[]).map((r) => this.mapAuditEvent(r));
    }
    if (filter.emailId) {
      return (this.stmt('SELECT * FROM audit_events WHERE email_id = ? ORDER BY id DESC LIMIT ?').all(filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapAuditEvent(r));
    }
    if (filter.kind) {
      return (this.stmt('SELECT * FROM audit_events WHERE kind = ? ORDER BY id DESC LIMIT ?').all(filter.kind, limit) as Record<string, unknown>[]).map((r) => this.mapAuditEvent(r));
    }
    return (this.stmt('SELECT * FROM audit_events ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapAuditEvent(r));
  }

  // ---------- snoozes ----------

  private mapSnooze(r: Record<string, unknown>): SnoozeRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      mailboxId: String(r.mailbox_id),
      optionId: String(r.option_id),
      wakeAt: Number(r.wake_at),
      status: String(r.status) as SnoozeStatus,
      subject: (r.subject as string | null) ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      firedAt: r.fired_at === null || r.fired_at === undefined ? null : Number(r.fired_at),
    };
  }

  getPendingSnoozeForEmail(emailId: string): SnoozeRow | null {
    const r = this.stmt("SELECT * FROM snoozes WHERE email_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1").get(emailId) as Record<string, unknown> | undefined;
    return r ? this.mapSnooze(r) : null;
  }

  getSnooze(id: number): SnoozeRow | null {
    const r = this.stmt('SELECT * FROM snoozes WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSnooze(r) : null;
  }

  insertSnooze(input: { emailId: string; mailboxId: string; optionId: string; wakeAt: number; subject?: string | null; now?: number }): number {
    const now = input.now ?? Date.now();
    const res = this.stmt(
      "INSERT INTO snoozes (email_id, mailbox_id, option_id, wake_at, status, subject, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
    ).run(input.emailId, input.mailboxId, input.optionId, input.wakeAt, input.subject ?? null, now, now);
    return Number(res.lastInsertRowid);
  }

  rescheduleSnooze(id: number, input: { mailboxId: string; optionId: string; wakeAt: number; subject?: string | null; now?: number }): void {
    const now = input.now ?? Date.now();
    this.stmt("UPDATE snoozes SET mailbox_id = ?, option_id = ?, wake_at = ?, subject = COALESCE(?, subject), updated_at = ? WHERE id = ? AND status = 'pending'").run(
      input.mailboxId,
      input.optionId,
      input.wakeAt,
      input.subject ?? null,
      now,
      id,
    );
  }

  cancelSnooze(id: number, now: number = Date.now()): void {
    this.stmt("UPDATE snoozes SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, id);
  }

  cancelSnoozesForEmail(emailId: string, now: number = Date.now()): number {
    const res = this.stmt("UPDATE snoozes SET status = 'cancelled', updated_at = ? WHERE email_id = ? AND status = 'pending'").run(now, emailId);
    return Number(res.changes ?? 0);
  }

  markSnoozeStatus(id: number, status: SnoozeStatus, now: number = Date.now()): void {
    this.stmt('UPDATE snoozes SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  }

  markSnoozeReturned(id: number, now: number): void {
    this.stmt("UPDATE snoozes SET status = 'returned', fired_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
  }

  claimDueSnoozes(now: number): SnoozeRow[] {
    return this.transaction(() => {
      const rows = this.stmt("SELECT * FROM snoozes WHERE status = 'pending' AND wake_at <= ? ORDER BY wake_at, id").all(now) as Record<string, unknown>[];
      for (const r of rows) {
        this.stmt("UPDATE snoozes SET status = 'firing', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, Number(r.id));
      }
      return rows.map((r) => this.mapSnooze(r));
    });
  }

  listFiringSnoozes(): SnoozeRow[] {
    return (this.stmt("SELECT * FROM snoozes WHERE status = 'firing' ORDER BY id").all() as Record<string, unknown>[]).map((r) => this.mapSnooze(r));
  }

  listSnoozes(filter: { status?: SnoozeStatus; emailId?: string; limit?: number } = {}): SnoozeRow[] {
    const limit = filter.limit ?? 200;
    if (filter.status && filter.emailId) {
      return (this.stmt('SELECT * FROM snoozes WHERE status = ? AND email_id = ? ORDER BY id DESC LIMIT ?').all(filter.status, filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapSnooze(r));
    }
    if (filter.status) {
      return (this.stmt('SELECT * FROM snoozes WHERE status = ? ORDER BY id DESC LIMIT ?').all(filter.status, limit) as Record<string, unknown>[]).map((r) => this.mapSnooze(r));
    }
    if (filter.emailId) {
      return (this.stmt('SELECT * FROM snoozes WHERE email_id = ? ORDER BY id DESC LIMIT ?').all(filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapSnooze(r));
    }
    return (this.stmt('SELECT * FROM snoozes ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapSnooze(r));
  }

  nextSnoozeDue(): number | null {
    const row = this.stmt("SELECT MIN(wake_at) AS t FROM snoozes WHERE status = 'pending'").get() as { t: number | null } | undefined;
    return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
  }

  // ---------- follow-ups ----------

  private mapFollowUp(r: Record<string, unknown>): FollowUpRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      threadId: (r.thread_id as string | null) ?? null,
      contentHash: (r.content_hash as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      toText: (r.to_text as string | null) ?? null,
      asks: Number(r.asks) === 1,
      confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
      reason: (r.reason as string | null) ?? null,
      dueAt: Number(r.due_at),
      status: String(r.status) as FollowUpStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      firedAt: r.fired_at === null || r.fired_at === undefined ? null : Number(r.fired_at),
    };
  }

  getFollowUpByEmail(emailId: string): FollowUpRow | null {
    const r = this.stmt('SELECT * FROM followups WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    return r ? this.mapFollowUp(r) : null;
  }

  getFollowUp(id: number): FollowUpRow | null {
    const r = this.stmt('SELECT * FROM followups WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapFollowUp(r) : null;
  }

  insertFollowUp(input: {
    emailId: string;
    threadId: string | null;
    contentHash: string | null;
    subject: string | null;
    toText: string | null;
    asks: boolean;
    confidence: number | null;
    reason: string | null;
    dueAt: number;
    now?: number;
  }): number {
    const now = input.now ?? Date.now();
    const res = this.stmt(
      `INSERT INTO followups (email_id, thread_id, content_hash, subject, to_text, asks, confidence, reason, due_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(input.emailId, input.threadId, input.contentHash, input.subject, input.toText, input.asks ? 1 : 0, input.confidence, input.reason, input.dueAt, now, now);
    return Number(res.lastInsertRowid);
  }

  cancelPendingFollowUpsForThread(threadId: string, status: FollowUpStatus, now: number = Date.now()): number {
    const res = this.stmt("UPDATE followups SET status = ?, updated_at = ? WHERE thread_id = ? AND status = 'pending'").run(status, now, threadId);
    return Number(res.changes ?? 0);
  }

  cancelPendingFollowUpForEmail(emailId: string, status: FollowUpStatus, now: number = Date.now()): number {
    const res = this.stmt("UPDATE followups SET status = ?, updated_at = ? WHERE email_id = ? AND status = 'pending'").run(status, now, emailId);
    return Number(res.changes ?? 0);
  }

  markFollowUpStatus(id: number, status: FollowUpStatus, now: number = Date.now()): void {
    this.stmt('UPDATE followups SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  }

  markFollowUpNotified(id: number, now: number): void {
    this.stmt("UPDATE followups SET status = 'notified', fired_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
  }

  claimDueFollowUps(now: number): FollowUpRow[] {
    return this.transaction(() => {
      const rows = this.stmt("SELECT * FROM followups WHERE status = 'pending' AND asks = 1 AND due_at <= ? ORDER BY due_at, id").all(now) as Record<string, unknown>[];
      for (const r of rows) {
        this.stmt("UPDATE followups SET status = 'firing', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, Number(r.id));
      }
      return rows.map((r) => this.mapFollowUp(r));
    });
  }

  listFiringFollowUps(): FollowUpRow[] {
    return (this.stmt("SELECT * FROM followups WHERE status = 'firing' ORDER BY id").all() as Record<string, unknown>[]).map((r) => this.mapFollowUp(r));
  }

  listFollowUps(filter: { status?: FollowUpStatus; emailId?: string; limit?: number } = {}): FollowUpRow[] {
    const limit = filter.limit ?? 200;
    if (filter.status && filter.emailId) {
      return (this.stmt('SELECT * FROM followups WHERE status = ? AND email_id = ? ORDER BY id DESC LIMIT ?').all(filter.status, filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapFollowUp(r));
    }
    if (filter.status) {
      return (this.stmt('SELECT * FROM followups WHERE status = ? ORDER BY id DESC LIMIT ?').all(filter.status, limit) as Record<string, unknown>[]).map((r) => this.mapFollowUp(r));
    }
    if (filter.emailId) {
      return (this.stmt('SELECT * FROM followups WHERE email_id = ? ORDER BY id DESC LIMIT ?').all(filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapFollowUp(r));
    }
    return (this.stmt('SELECT * FROM followups ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapFollowUp(r));
  }

  nextFollowUpDue(): number | null {
    const row = this.stmt("SELECT MIN(due_at) AS t FROM followups WHERE status = 'pending' AND asks = 1").get() as { t: number | null } | undefined;
    return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
  }

  addFollowUpOptout(input: { emailId: string; threadId: string | null; now?: number }): void {
    this.stmt('INSERT INTO followup_optouts (email_id, thread_id, created_at) VALUES (?, ?, ?) ON CONFLICT(email_id) DO UPDATE SET thread_id = excluded.thread_id, created_at = excluded.created_at').run(
      input.emailId,
      input.threadId,
      input.now ?? Date.now(),
    );
  }

  isFollowUpOptedOut(emailId: string, threadId: string | null): boolean {
    const byEmail = this.stmt('SELECT 1 AS x FROM followup_optouts WHERE email_id = ?').get(emailId) as { x: number } | undefined;
    if (byEmail) return true;
    if (threadId !== null) {
      const byThread = this.stmt('SELECT 1 AS x FROM followup_optouts WHERE thread_id = ?').get(threadId) as { x: number } | undefined;
      if (byThread) return true;
    }
    return false;
  }

  listFollowUpOptouts(): FollowUpOptoutRow[] {
    return (this.stmt('SELECT * FROM followup_optouts ORDER BY created_at DESC').all() as Record<string, unknown>[]).map((r) => ({
      emailId: String(r.email_id),
      threadId: (r.thread_id as string | null) ?? null,
      createdAt: Number(r.created_at),
    }));
  }

  // ---------- briefings ----------

  private mapBriefing(r: Record<string, unknown>): BriefingRow {
    return {
      localDate: String(r.local_date),
      status: String(r.status) as BriefingStatus,
      emailId: (r.email_id as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      content: (r.content as string | null) ?? null,
      error: (r.error as string | null) ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getBriefing(localDate: string): BriefingRow | null {
    const r = this.stmt('SELECT * FROM briefings WHERE local_date = ?').get(localDate) as Record<string, unknown> | undefined;
    return r ? this.mapBriefing(r) : null;
  }

  /** Create today's briefing row in 'building' state if it does not exist yet. */
  claimBriefing(localDate: string, now: number = Date.now()): { row: BriefingRow; claimed: boolean } {
    return this.transaction(() => {
      const existing = this.getBriefing(localDate);
      if (existing) return { row: existing, claimed: false };
      this.stmt("INSERT INTO briefings (local_date, status, created_at, updated_at) VALUES (?, 'building', ?, ?)").run(localDate, now, now);
      return { row: this.getBriefing(localDate)!, claimed: true };
    });
  }

  saveBriefingContent(localDate: string, input: { subject: string; content: string; now?: number }): void {
    this.stmt("UPDATE briefings SET subject = ?, content = ?, error = NULL, updated_at = ? WHERE local_date = ? AND status != 'created'").run(
      input.subject,
      input.content,
      input.now ?? Date.now(),
      localDate,
    );
  }

  markBriefingCreated(localDate: string, emailId: string, now: number = Date.now()): void {
    this.stmt("UPDATE briefings SET status = 'created', email_id = ?, error = NULL, updated_at = ? WHERE local_date = ?").run(emailId, now, localDate);
  }

  markBriefingFailed(localDate: string, error: string, now: number = Date.now()): void {
    this.stmt("UPDATE briefings SET status = 'failed', error = ?, updated_at = ? WHERE local_date = ?").run(error.slice(0, 500), now, localDate);
  }

  /** Put a failed briefing back into 'building' so the next scheduler tick retries it. */
  retryBriefing(localDate: string, now: number = Date.now()): void {
    this.stmt("UPDATE briefings SET status = 'building', error = NULL, updated_at = ? WHERE local_date = ? AND status = 'failed'").run(now, localDate);
  }

  listBriefings(limit = 30): BriefingRow[] {
    return (this.stmt('SELECT * FROM briefings ORDER BY local_date DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapBriefing(r));
  }

  // ---------- webhook deliveries ----------

  private mapWebhookDelivery(r: Record<string, unknown>): WebhookDeliveryRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      contentHash: String(r.content_hash),
      status: String(r.status) as WebhookDeliveryStatus,
      attempts: Number(r.attempts),
      lastStatus: r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
      lastError: (r.last_error as string | null) ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getWebhookDelivery(emailId: string, contentHash: string): WebhookDeliveryRow | null {
    const r = this.stmt('SELECT * FROM webhook_deliveries WHERE email_id = ? AND content_hash = ?').get(emailId, contentHash) as Record<string, unknown> | undefined;
    return r ? this.mapWebhookDelivery(r) : null;
  }

  /** Create a pending delivery row if absent. shouldSend is false once a delivery succeeded. */
  ensureWebhookDelivery(emailId: string, contentHash: string, now: number = Date.now()): { delivery: WebhookDeliveryRow; shouldSend: boolean } {
    this.stmt("INSERT INTO webhook_deliveries (email_id, content_hash, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?) ON CONFLICT(email_id, content_hash) DO NOTHING").run(
      emailId,
      contentHash,
      now,
      now,
    );
    const delivery = this.getWebhookDelivery(emailId, contentHash)!;
    return { delivery, shouldSend: delivery.status !== 'sent' };
  }

  markWebhookResult(id: number, result: { status: 'sent' | 'failed'; lastStatus: number | null; lastError: string | null; now?: number }): void {
    this.stmt('UPDATE webhook_deliveries SET status = ?, attempts = attempts + 1, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?').run(
      result.status,
      result.lastStatus,
      result.lastError === null ? null : result.lastError.slice(0, 500),
      result.now ?? Date.now(),
      id,
    );
  }

  listWebhookDeliveries(limit = 200): WebhookDeliveryRow[] {
    return (this.stmt('SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapWebhookDelivery(r));
  }

  // ---------- summaries ----------

  private mapSummary(r: Record<string, unknown>): SummaryRow {
    return {
      emailId: String(r.email_id),
      contentHash: String(r.content_hash),
      summary: String(r.summary),
      provider: (r.provider as string | null) ?? null,
      model: (r.model as string | null) ?? null,
      createdAt: Number(r.created_at),
    };
  }

  getSummary(emailId: string): SummaryRow | null {
    const r = this.stmt('SELECT * FROM summaries WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    return r ? this.mapSummary(r) : null;
  }

  saveSummary(input: { emailId: string; contentHash: string; summary: string; provider: string | null; model: string | null; now?: number }): void {
    this.stmt(
      `INSERT INTO summaries (email_id, content_hash, summary, provider, model, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(email_id) DO UPDATE SET content_hash = excluded.content_hash, summary = excluded.summary,
         provider = excluded.provider, model = excluded.model, created_at = excluded.created_at`,
    ).run(input.emailId, input.contentHash, input.summary, input.provider, input.model, input.now ?? Date.now());
  }

  /** Newest first. `sinceMs` keeps only summaries written at or after that time. */
  listSummaries(filter: { sinceMs?: number; limit?: number } = {}): SummaryRow[] {
    const limit = filter.limit ?? 100;
    return (this.stmt('SELECT * FROM summaries WHERE created_at >= ? ORDER BY created_at DESC, email_id LIMIT ?').all(filter.sinceMs ?? 0, limit) as Record<string, unknown>[]).map((r) =>
      this.mapSummary(r),
    );
  }

  // ---------- reminders (incoming mail that needs a reply) ----------

  private mapReminder(r: Record<string, unknown>): ReminderRow {
    return {
      id: Number(r.id),
      emailId: String(r.email_id),
      threadId: (r.thread_id as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      fromText: (r.from_text as string | null) ?? null,
      receivedAt: r.received_at === null || r.received_at === undefined ? null : Number(r.received_at),
      dueAt: Number(r.due_at),
      status: String(r.status) as ReminderStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      firedAt: r.fired_at === null || r.fired_at === undefined ? null : Number(r.fired_at),
    };
  }

  getReminderByEmail(emailId: string): ReminderRow | null {
    const r = this.stmt('SELECT * FROM reminders WHERE email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    return r ? this.mapReminder(r) : null;
  }

  insertReminder(input: { emailId: string; threadId: string | null; subject: string | null; fromText: string | null; receivedAt: number | null; dueAt: number; now?: number }): number {
    const now = input.now ?? Date.now();
    const res = this.stmt(
      `INSERT INTO reminders (email_id, thread_id, subject, from_text, received_at, due_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(input.emailId, input.threadId, input.subject, input.fromText, input.receivedAt, input.dueAt, now, now);
    return Number(res.lastInsertRowid);
  }

  /** Pending reminders in a thread for mail received at or before `sentAt` (null: all). */
  cancelPendingRemindersForThread(threadId: string, sentAt: number | null, status: ReminderStatus, now: number = Date.now()): number {
    const res =
      sentAt === null
        ? this.stmt("UPDATE reminders SET status = ?, updated_at = ? WHERE thread_id = ? AND status = 'pending'").run(status, now, threadId)
        : this.stmt("UPDATE reminders SET status = ?, updated_at = ? WHERE thread_id = ? AND status = 'pending' AND (received_at IS NULL OR received_at <= ?)").run(
            status,
            now,
            threadId,
            sentAt,
          );
    return Number(res.changes ?? 0);
  }

  markReminderStatus(id: number, status: ReminderStatus, now: number = Date.now()): void {
    this.stmt('UPDATE reminders SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  }

  markReminderNotified(id: number, now: number): void {
    this.stmt("UPDATE reminders SET status = 'notified', fired_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
  }

  /** True when the owner opted a thread (or email) out of reminders by removing the keyword. */
  isReminderOptedOut(emailId: string, threadId: string | null): boolean {
    const byEmail = this.stmt("SELECT 1 AS x FROM reminders WHERE email_id = ? AND status = 'cancelled-optout'").get(emailId) as { x: number } | undefined;
    if (byEmail) return true;
    if (threadId === null) return false;
    const byThread = this.stmt("SELECT 1 AS x FROM reminders WHERE thread_id = ? AND status = 'cancelled-optout'").get(threadId) as { x: number } | undefined;
    return Boolean(byThread);
  }

  claimDueReminders(now: number): ReminderRow[] {
    return this.transaction(() => {
      const rows = this.stmt("SELECT * FROM reminders WHERE status = 'pending' AND due_at <= ? ORDER BY due_at, id").all(now) as Record<string, unknown>[];
      for (const r of rows) {
        this.stmt("UPDATE reminders SET status = 'firing', updated_at = ? WHERE id = ? AND status = 'pending'").run(now, Number(r.id));
      }
      return rows.map((r) => this.mapReminder(r));
    });
  }

  listFiringReminders(): ReminderRow[] {
    return (this.stmt("SELECT * FROM reminders WHERE status = 'firing' ORDER BY id").all() as Record<string, unknown>[]).map((r) => this.mapReminder(r));
  }

  listReminders(filter: { status?: ReminderStatus; emailId?: string; limit?: number } = {}): ReminderRow[] {
    const limit = filter.limit ?? 200;
    if (filter.emailId) {
      return (this.stmt('SELECT * FROM reminders WHERE email_id = ? ORDER BY id DESC LIMIT ?').all(filter.emailId, limit) as Record<string, unknown>[]).map((r) => this.mapReminder(r));
    }
    if (filter.status) {
      return (this.stmt('SELECT * FROM reminders WHERE status = ? ORDER BY id DESC LIMIT ?').all(filter.status, limit) as Record<string, unknown>[]).map((r) => this.mapReminder(r));
    }
    return (this.stmt('SELECT * FROM reminders ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapReminder(r));
  }

  nextReminderDue(): number | null {
    const row = this.stmt("SELECT MIN(due_at) AS t FROM reminders WHERE status = 'pending'").get() as { t: number | null } | undefined;
    return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
  }

  // ---------- auto drafts ----------

  private mapAutoDraft(r: Record<string, unknown>): AutoDraftRow {
    return {
      id: Number(r.id),
      sourceEmailId: String(r.source_email_id),
      threadKey: String(r.thread_key),
      draftEmailId: (r.draft_email_id as string | null) ?? null,
      messageId: String(r.message_id),
      toText: (r.to_text as string | null) ?? null,
      subject: (r.subject as string | null) ?? null,
      status: String(r.status) as AutoDraftStatus,
      runId: r.run_id === null || r.run_id === undefined ? null : Number(r.run_id),
      error: (r.error as string | null) ?? null,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  getAutoDraftBySource(emailId: string): AutoDraftRow | null {
    const r = this.stmt('SELECT * FROM auto_drafts WHERE source_email_id = ?').get(emailId) as Record<string, unknown> | undefined;
    return r ? this.mapAutoDraft(r) : null;
  }

  getAutoDraftByThread(threadKey: string): AutoDraftRow | null {
    const r = this.stmt('SELECT * FROM auto_drafts WHERE thread_key = ?').get(threadKey) as Record<string, unknown> | undefined;
    return r ? this.mapAutoDraft(r) : null;
  }

  getAutoDraftByDraftEmail(draftEmailId: string): AutoDraftRow | null {
    const r = this.stmt('SELECT * FROM auto_drafts WHERE draft_email_id = ?').get(draftEmailId) as Record<string, unknown> | undefined;
    return r ? this.mapAutoDraft(r) : null;
  }

  /** Claim the one draft slot of a thread. Returns null when the thread already has one. */
  claimAutoDraft(input: { sourceEmailId: string; threadKey: string; messageId: string; toText: string; subject: string; runId: number; now?: number }): AutoDraftRow | null {
    const now = input.now ?? Date.now();
    return this.transaction(() => {
      if (this.getAutoDraftByThread(input.threadKey) || this.getAutoDraftBySource(input.sourceEmailId)) return null;
      this.stmt(
        `INSERT INTO auto_drafts (source_email_id, thread_key, message_id, to_text, subject, status, run_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?)`,
      ).run(input.sourceEmailId, input.threadKey, input.messageId, input.toText, input.subject, input.runId, now, now);
      return this.getAutoDraftByThread(input.threadKey);
    });
  }

  markAutoDraft(id: number, input: { status: AutoDraftStatus; draftEmailId?: string | null; error?: string | null; now?: number }): void {
    const row = this.stmt('SELECT * FROM auto_drafts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) return;
    const cur = this.mapAutoDraft(row);
    this.stmt('UPDATE auto_drafts SET status = ?, draft_email_id = ?, error = ?, updated_at = ? WHERE id = ?').run(
      input.status,
      input.draftEmailId !== undefined ? input.draftEmailId : cur.draftEmailId,
      input.error !== undefined ? (input.error === null ? null : input.error.slice(0, 500)) : cur.error,
      input.now ?? Date.now(),
      id,
    );
  }

  listAutoDrafts(limit = 200): AutoDraftRow[] {
    return (this.stmt('SELECT * FROM auto_drafts ORDER BY id DESC LIMIT ?').all(limit) as Record<string, unknown>[]).map((r) => this.mapAutoDraft(r));
  }
}
