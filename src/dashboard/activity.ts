// Activity: what the worker did, read from the local database only (no network calls).
// Recent emails with their labels, one-line summary and the actions taken (tagged, filed,
// archived, reminder, reply draft), and recent runs with whether each can still be undone.

import type { AppConfig } from '../config.ts';
import type { ChangeRow, RunRow, Store } from '../store/store.ts';
import { listRecentSummaries } from '../worker/summaries.ts';

const ACTION_OPS = new Set(['label', 'file', 'archive', 'reminder', 'draft', 'workflow']);
/** Same set undo.ts can reverse. */
const UNDOABLE_OPS = ACTION_OPS;

export interface ActivityAction {
  kind: 'tagged' | 'filed' | 'copied' | 'archived' | 'reminder' | 'draft' | 'workflow';
  text: string;
  runId: number;
  status: string;
  at: number;
}

export interface ActivityEmail {
  emailId: string;
  subject: string | null;
  from: string | null;
  labels: { id: string; name: string }[];
  important: boolean;
  summary: string | null;
  actions: ActivityAction[];
  at: number;
}

export interface ActivityRun {
  id: number;
  kind: string;
  status: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string | null;
  changes: number;
  emails: number;
  undoable: boolean;
  undone: boolean;
  undoOf: number | null;
  error: string | null;
}

export interface ActivityView {
  emails: ActivityEmail[];
  runs: ActivityRun[];
  failedRuns: { id: number; kind: string; at: string; error: string }[];
}

function labelName(config: AppConfig, id: string): string {
  return config.labelIndex.defs.get(id)?.name ?? id;
}

function describe(config: AppConfig, c: ChangeRow): Omit<ActivityAction, 'runId' | 'status' | 'at'> | null {
  const folder = typeof c.reason.folder === 'string' ? c.reason.folder : 'a folder';
  switch (c.op) {
    case 'label': {
      const names = c.addedLabels.map((l) => labelName(config, l));
      return { kind: 'tagged', text: names.length > 0 ? `Tagged ${names.join(', ')}` : 'Tagged' };
    }
    case 'file':
      return c.reason.action === 'copy'
        ? { kind: 'copied', text: `Copied to ${folder} (stays in Inbox)` }
        : { kind: 'filed', text: `Moved to ${folder}` };
    case 'archive':
      return { kind: 'archived', text: 'Archived' };
    case 'reminder':
      return { kind: 'reminder', text: 'Reminder: no reply yet' };
    case 'draft':
      return { kind: 'draft', text: 'Reply draft saved' };
    case 'workflow': {
      const name = typeof c.reason.name === 'string' ? c.reason.name : 'a workflow';
      const steps = Array.isArray(c.reason.steps) ? c.reason.steps.filter((x): x is string => typeof x === 'string') : [];
      return { kind: 'workflow', text: `Workflow ${name}: ${steps.join(', ') || 'changed'}` };
    }
    default:
      return null;
  }
}

export function buildActivity(store: Store, config: AppConfig, opts: { emailLimit?: number; runLimit?: number } = {}): ActivityView {
  const emailLimit = opts.emailLimit ?? 50;
  const runLimit = opts.runLimit ?? 30;
  const runs: RunRow[] = store.listRuns(300);
  const byEmail = new Map<string, ActivityEmail>();
  const runViews: ActivityRun[] = [];
  const failedRuns: ActivityView['failedRuns'] = [];
  const touch = (emailId: string): ActivityEmail => {
    let e = byEmail.get(emailId);
    if (!e) {
      e = { emailId, subject: null, from: null, labels: [], important: false, summary: null, actions: [], at: 0 };
      byEmail.set(emailId, e);
    }
    return e;
  };

  for (const run of runs) {
    const changes = store.listChangesByRun(run.id).filter((c) => ACTION_OPS.has(c.op));
    for (const c of changes) {
      if (c.status !== 'applied' && c.status !== 'undone') continue;
      const d = describe(config, c);
      if (!d) continue;
      const at = c.appliedAt ?? c.createdAt;
      const e = touch(c.emailId);
      e.actions.push({ ...d, runId: run.id, status: c.status, at });
      e.at = Math.max(e.at, at);
    }
    const error = typeof run.summary?.error === 'string' ? run.summary.error : null;
    if (run.status === 'failed' && failedRuns.length < 20) failedRuns.push({ id: run.id, kind: run.kind, at: run.finishedAt ?? run.startedAt, error: error ?? 'failed' });
    if (runViews.length >= runLimit) continue;
    const undoableChanges = changes.filter((c) => UNDOABLE_OPS.has(c.op));
    const quiet = run.kind === 'sync' && undoableChanges.length === 0 && run.status !== 'failed';
    if (quiet) continue;
    const applied = undoableChanges.filter((c) => c.status === 'applied');
    const undone = undoableChanges.length > 0 && undoableChanges.every((c) => c.status === 'undone');
    runViews.push({
      id: run.id,
      kind: run.kind,
      status: run.status,
      dryRun: run.dryRun,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      changes: applied.length,
      emails: new Set(applied.map((c) => c.emailId)).size,
      undoable: run.kind !== 'undo' && !run.dryRun && applied.length > 0,
      undone,
      undoOf: typeof run.params.undoOf === 'number' ? run.params.undoOf : null,
      error,
    });
  }

  for (const s of listRecentSummaries(store, { limit: 100 })) {
    const e = touch(s.emailId);
    e.summary = s.summary;
    e.at = Math.max(e.at, s.createdAt);
  }

  const prefix = config.labels.keywordPrefix;
  const emails = [...byEmail.values()].sort((a, b) => b.at - a.at).slice(0, emailLimit);
  for (const e of emails) {
    const mirror = store.getMirror(e.emailId);
    e.subject = mirror?.subject ?? null;
    e.from = mirror?.fromText ?? null;
    const ids = (mirror?.keywords ?? []).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    e.labels = ids.filter((id) => config.labelIndex.defs.has(id)).map((id) => ({ id, name: labelName(config, id) }));
    e.important = store.getPriority(e.emailId)?.priority === 'important';
    e.actions.sort((a, b) => b.at - a.at);
  }
  return { emails, runs: runViews, failedRuns };
}
