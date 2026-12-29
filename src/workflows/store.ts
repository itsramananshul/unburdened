// Workflow tables in the worker database (created when first used):
//
//   workflows       the owner's workflows: trigger, steps, enabled, approved
//   workflow_runs   one row per workflow and email: what was done (or would have been done),
//                   the worker run that holds the undoable changes, the held sends

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { Store } from '../store/store.ts';
import type { WorkflowInput, WorkflowStep, WorkflowTrigger } from './model.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  approved INTEGER NOT NULL DEFAULT 0,
  trigger_json TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  approved_at INTEGER
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id INTEGER NOT NULL,
  email_id TEXT NOT NULL,
  subject TEXT,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  run_id INTEGER,
  steps_json TEXT NOT NULL DEFAULT '[]',
  send_ids_json TEXT NOT NULL DEFAULT '[]',
  snooze_ids_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  UNIQUE (workflow_id, email_id)
);
CREATE INDEX IF NOT EXISTS workflow_runs_created ON workflow_runs (created_at);
`;

export interface WorkflowRow extends WorkflowInput {
  id: number;
  enabled: boolean;
  approved: boolean;
  createdAt: number;
  updatedAt: number;
  approvedAt: number | null;
}

export interface StepOutcome {
  step: number;
  type: string;
  text: string;
  status: 'done' | 'would' | 'skipped' | 'failed' | 'held';
  note?: string;
  sendId?: string;
  draftEmailId?: string;
}

export type WorkflowRunMode = 'applied' | 'would';
export type WorkflowRunStatus = 'running' | 'done' | 'partial' | 'failed' | 'logged';

export interface WorkflowRunRow {
  id: number;
  workflowId: number;
  emailId: string;
  subject: string | null;
  mode: WorkflowRunMode;
  status: WorkflowRunStatus;
  runId: number | null;
  steps: StepOutcome[];
  sendIds: string[];
  snoozeIds: number[];
  error: string | null;
  createdAt: number;
  undoneAt: number | null;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  try {
    return typeof raw === 'string' ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export class WorkflowStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(SCHEMA);
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  private mapWorkflow(r: Record<string, unknown>): WorkflowRow {
    return {
      id: Number(r.id),
      name: String(r.name),
      enabled: Number(r.enabled) === 1,
      approved: Number(r.approved) === 1,
      trigger: parseJson<WorkflowTrigger>(r.trigger_json, { labels: [], rules: [] }),
      steps: parseJson<WorkflowStep[]>(r.steps_json, []),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      approvedAt: r.approved_at === null || r.approved_at === undefined ? null : Number(r.approved_at),
    };
  }

  private mapRun(r: Record<string, unknown>): WorkflowRunRow {
    return {
      id: Number(r.id),
      workflowId: Number(r.workflow_id),
      emailId: String(r.email_id),
      subject: r.subject === null || r.subject === undefined ? null : String(r.subject),
      mode: String(r.mode) as WorkflowRunMode,
      status: String(r.status) as WorkflowRunStatus,
      runId: r.run_id === null || r.run_id === undefined ? null : Number(r.run_id),
      steps: parseJson<StepOutcome[]>(r.steps_json, []),
      sendIds: parseJson<string[]>(r.send_ids_json, []),
      snoozeIds: parseJson<number[]>(r.snooze_ids_json, []),
      error: r.error === null || r.error === undefined ? null : String(r.error),
      createdAt: Number(r.created_at),
      undoneAt: r.undone_at === null || r.undone_at === undefined ? null : Number(r.undone_at),
    };
  }

  // ---- workflows ----

  list(): WorkflowRow[] {
    return (this.stmt('SELECT * FROM workflows ORDER BY id').all() as Record<string, unknown>[]).map((r) => this.mapWorkflow(r));
  }

  listEnabled(): WorkflowRow[] {
    return (this.stmt('SELECT * FROM workflows WHERE enabled = 1 ORDER BY id').all() as Record<string, unknown>[]).map((r) => this.mapWorkflow(r));
  }

  hasEnabled(): boolean {
    return this.stmt('SELECT 1 FROM workflows WHERE enabled = 1 LIMIT 1').get() !== undefined;
  }

  get(id: number): WorkflowRow | null {
    const r = this.stmt('SELECT * FROM workflows WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapWorkflow(r) : null;
  }

  /** New workflows start switched on but not approved: they only log what they would do. */
  insert(input: WorkflowInput, now: number): WorkflowRow {
    const res = this.stmt('INSERT INTO workflows (name, enabled, approved, trigger_json, steps_json, created_at, updated_at) VALUES (?, 1, 0, ?, ?, ?, ?)').run(
      input.name,
      JSON.stringify(input.trigger),
      JSON.stringify(input.steps),
      now,
      now,
    );
    return this.get(Number(res.lastInsertRowid)) as WorkflowRow;
  }

  /** Save an edit. A change to the trigger or the steps takes the approval away. */
  update(id: number, input: WorkflowInput, now: number): WorkflowRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    const trigger = JSON.stringify(input.trigger);
    const steps = JSON.stringify(input.steps);
    const changed = trigger !== JSON.stringify(cur.trigger) || steps !== JSON.stringify(cur.steps);
    this.stmt('UPDATE workflows SET name = ?, trigger_json = ?, steps_json = ?, approved = ?, approved_at = ?, updated_at = ? WHERE id = ?').run(
      input.name,
      trigger,
      steps,
      changed ? 0 : cur.approved ? 1 : 0,
      changed ? null : cur.approvedAt,
      now,
      id,
    );
    return this.get(id);
  }

  setApproved(id: number, approved: boolean, now: number): WorkflowRow | null {
    this.stmt('UPDATE workflows SET approved = ?, approved_at = ?, updated_at = ? WHERE id = ?').run(approved ? 1 : 0, approved ? now : null, now, id);
    return this.get(id);
  }

  setEnabled(id: number, enabled: boolean, now: number): WorkflowRow | null {
    this.stmt('UPDATE workflows SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, now, id);
    return this.get(id);
  }

  delete(id: number): boolean {
    return Number(this.stmt('DELETE FROM workflows WHERE id = ?').run(id).changes) > 0;
  }

  // ---- runs ----

  /** Claim the one run of this workflow for this email; null when it already ran (or logged). */
  claimRun(input: { workflowId: number; emailId: string; subject: string | null; mode: WorkflowRunMode; now: number }): WorkflowRunRow | null {
    const res = this.stmt(
      'INSERT OR IGNORE INTO workflow_runs (workflow_id, email_id, subject, mode, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(input.workflowId, input.emailId, input.subject, input.mode, input.mode === 'would' ? 'logged' : 'running', input.now);
    if (Number(res.changes) === 0) return null;
    return this.getRun(Number(res.lastInsertRowid));
  }

  finishRun(id: number, patch: { status: WorkflowRunStatus; runId: number | null; steps: StepOutcome[]; sendIds: string[]; snoozeIds: number[]; error?: string | null }): void {
    this.stmt('UPDATE workflow_runs SET status = ?, run_id = ?, steps_json = ?, send_ids_json = ?, snooze_ids_json = ?, error = ? WHERE id = ?').run(
      patch.status,
      patch.runId,
      JSON.stringify(patch.steps),
      JSON.stringify(patch.sendIds),
      JSON.stringify(patch.snoozeIds),
      patch.error ?? null,
      id,
    );
  }

  markUndone(id: number, now: number): void {
    this.stmt('UPDATE workflow_runs SET undone_at = ? WHERE id = ?').run(now, id);
  }

  getRun(id: number): WorkflowRunRow | null {
    const r = this.stmt('SELECT * FROM workflow_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRun(r) : null;
  }

  getRunByWorkerRun(runId: number): WorkflowRunRow | null {
    const r = this.stmt('SELECT * FROM workflow_runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined;
    return r ? this.mapRun(r) : null;
  }

  listRuns(limit = 50, workflowId?: number): WorkflowRunRow[] {
    const rows = workflowId === undefined
      ? this.stmt('SELECT * FROM workflow_runs ORDER BY id DESC LIMIT ?').all(limit)
      : this.stmt('SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY id DESC LIMIT ?').all(workflowId, limit);
    return (rows as Record<string, unknown>[]).map((r) => this.mapRun(r));
  }
}

const byStore = new WeakMap<Store, WorkflowStore>();

/** The workflow tables on the worker database of this Store (one instance per Store). */
export function workflowStoreFor(store: Store): WorkflowStore {
  let w = byStore.get(store);
  if (!w) {
    w = new WorkflowStore(store.db);
    byStore.set(store, w);
  }
  return w;
}
