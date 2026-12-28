// Durable state for the agent layer, kept in its own SQLite tables (all prefixed
// "agent_") inside the same database file the worker uses. This module does not touch
// any of the worker's tables or its schema version, so it can be added without editing
// src/store/store.ts.

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type AgentMessageRole = 'user' | 'assistant' | 'tool';

export interface AgentConversationRow {
  id: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentMessageRow {
  id: number;
  conversationId: string;
  role: AgentMessageRole;
  content: string;
  toolName: string | null;
  citations: string[];
  pendingActionId: string | null;
  createdAt: number;
}

export type PendingActionStatus = 'pending' | 'executing' | 'executed' | 'rejected' | 'expired' | 'failed';

export interface PendingActionRow {
  id: string;
  conversationId: string | null;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  /** Why approval is needed (e.g. "not_requested_by_user", "recipient_not_allowed"). */
  reason: string | null;
  status: PendingActionStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  result: unknown;
  error: string | null;
}

/** Before/after mailbox state of one email (or a created draft/send reference) for audit + undo. */
export interface AuditState {
  keywords?: string[];
  mailboxIds?: string[];
  [key: string]: unknown;
}

export interface AuditRow {
  id: number;
  actionId: string | null;
  toolName: string;
  emailId: string | null;
  previousState: AuditState | null;
  newState: AuditState | null;
  undoable: boolean;
  createdAt: number;
  undoneAt: number | null;
}

export interface InsertAuditInput {
  actionId: string | null;
  toolName: string;
  emailId: string | null;
  previousState: AuditState | null;
  newState: AuditState | null;
  undoable: boolean;
  createdAt: number;
}

export interface NewPendingAction {
  id: string;
  conversationId: string | null;
  toolName: string;
  arguments: Record<string, unknown>;
  summary: string;
  reason?: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface PendingActionUpdate {
  status?: PendingActionStatus;
  decidedAt?: number | null;
  result?: unknown;
  error?: string | null;
}

export type SendStatus = 'held' | 'scheduled' | 'sent' | 'cancelled' | 'failed';

/** Everything needed to submit a held outgoing message later. Never contains secrets. */
export interface SendPayload {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  textBody: string;
  inReplyTo?: string[];
  references?: string[];
  from?: string;
  /** Optional HTML version; sent together with textBody as multipart/alternative. */
  htmlBody?: string;
  /** Uploaded blobs sent as attachments. */
  attachments?: SendAttachment[];
  /** Message-ID to give the message (without angle brackets); the server picks one when absent. */
  messageId?: string;
  /** Ask the recipient's mail program for a read receipt (Disposition-Notification-To). */
  requestReceipt?: boolean;
}

export interface SendAttachment {
  blobId: string;
  name: string;
  type: string;
  size?: number;
}

export interface SendRow {
  id: string;
  conversationId: string | null;
  toolName: string;
  kind: string;
  payload: SendPayload;
  status: SendStatus;
  createdAt: number;
  releaseAt: number;
  sendAt: string | null;
  sentAt: number | null;
  cancelledAt: number | null;
  submissionId: string | null;
  emailId: string | null;
  auditId: number | null;
  error: string | null;
}

export interface NewSend {
  id: string;
  conversationId: string | null;
  toolName: string;
  kind: string;
  payload: SendPayload;
  status: SendStatus;
  createdAt: number;
  releaseAt: number;
  sendAt: string | null;
  auditId: number | null;
}

export interface SendUpdate {
  status?: SendStatus;
  releaseAt?: number;
  sentAt?: number | null;
  cancelledAt?: number | null;
  submissionId?: string | null;
  emailId?: string | null;
  error?: string | null;
}

export interface ContactResolutionRow {
  id: number;
  conversationId: string | null;
  query: string;
  email: string;
  name: string | null;
  source: string;
  createdAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_conversations (
  id TEXT PRIMARY KEY,
  title TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_name TEXT,
  citations TEXT NOT NULL DEFAULT '[]',
  pending_action_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_messages_conversation ON agent_messages (conversation_id, id);
CREATE TABLE IF NOT EXISTS agent_pending_actions (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  tool_name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  summary TEXT NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  result TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS agent_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action_id TEXT,
  tool_name TEXT NOT NULL,
  email_id TEXT,
  previous_state TEXT,
  new_state TEXT,
  undoable INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  undone_at INTEGER
);
CREATE TABLE IF NOT EXISTS agent_sends (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  tool_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  release_at INTEGER NOT NULL,
  send_at TEXT,
  sent_at INTEGER,
  cancelled_at INTEGER,
  submission_id TEXT,
  email_id TEXT,
  audit_id INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS agent_sends_status ON agent_sends (status, release_at);
CREATE TABLE IF NOT EXISTS agent_tags (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_contact_resolutions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT,
  query TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_contact_resolutions_conv ON agent_contact_resolutions (conversation_id, id);
`;

function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (text === null || text === undefined) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export class AgentStore {
  readonly db: DatabaseSync;
  readonly path: string;
  private readonly cache = new Map<string, StatementSync>();

  constructor(dbPath: string) {
    this.path = dbPath;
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

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  // ---- conversations ----

  createConversation(id: string, title: string | null, now: number): AgentConversationRow {
    this.stmt('INSERT INTO agent_conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, title, now, now);
    return { id, title, createdAt: now, updatedAt: now };
  }

  getConversation(id: string): AgentConversationRow | null {
    const row = this.stmt('SELECT id, title, created_at, updated_at FROM agent_conversations WHERE id = ?').get(id) as
      | { id: string; title: string | null; created_at: number; updated_at: number }
      | undefined;
    if (!row) return null;
    return { id: row.id, title: row.title, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }

  ensureConversation(id: string, title: string | null, now: number): AgentConversationRow {
    return this.tx(() => {
      const existing = this.getConversation(id);
      if (existing) {
        this.stmt('UPDATE agent_conversations SET updated_at = ? WHERE id = ?').run(now, id);
        return { ...existing, updatedAt: now };
      }
      return this.createConversation(id, title, now);
    });
  }

  touchConversation(id: string, now: number): void {
    this.stmt('UPDATE agent_conversations SET updated_at = ? WHERE id = ?').run(now, id);
  }

  // ---- messages ----

  addMessage(input: {
    conversationId: string;
    role: AgentMessageRole;
    content: string;
    toolName?: string | null;
    citations?: string[];
    pendingActionId?: string | null;
    createdAt: number;
  }): AgentMessageRow {
    const citations = input.citations ?? [];
    const res = this.stmt(
      'INSERT INTO agent_messages (conversation_id, role, content, tool_name, citations, pending_action_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.conversationId,
      input.role,
      input.content,
      input.toolName ?? null,
      JSON.stringify(citations),
      input.pendingActionId ?? null,
      input.createdAt,
    );
    return {
      id: Number(res.lastInsertRowid),
      conversationId: input.conversationId,
      role: input.role,
      content: input.content,
      toolName: input.toolName ?? null,
      citations,
      pendingActionId: input.pendingActionId ?? null,
      createdAt: input.createdAt,
    };
  }

  private mapMessage(r: {
    id: number;
    conversation_id: string;
    role: string;
    content: string;
    tool_name: string | null;
    citations: string;
    pending_action_id: string | null;
    created_at: number;
  }): AgentMessageRow {
    return {
      id: Number(r.id),
      conversationId: r.conversation_id,
      role: r.role as AgentMessageRole,
      content: r.content,
      toolName: r.tool_name,
      citations: parseJson<string[]>(r.citations, []),
      pendingActionId: r.pending_action_id,
      createdAt: Number(r.created_at),
    };
  }

  listMessages(conversationId: string): AgentMessageRow[] {
    const rows = this.stmt(
      'SELECT id, conversation_id, role, content, tool_name, citations, pending_action_id, created_at FROM agent_messages WHERE conversation_id = ? ORDER BY id ASC',
    ).all(conversationId) as Array<Parameters<AgentStore['mapMessage']>[0]>;
    return rows.map((r) => this.mapMessage(r));
  }

  /** Most recent user/assistant turns for model context, oldest first. Tool rows are excluded. */
  recentDialogue(conversationId: string, limit: number): AgentMessageRow[] {
    const rows = this.stmt(
      "SELECT id, conversation_id, role, content, tool_name, citations, pending_action_id, created_at FROM agent_messages WHERE conversation_id = ? AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT ?",
    ).all(conversationId, limit) as Array<Parameters<AgentStore['mapMessage']>[0]>;
    return rows.reverse().map((r) => this.mapMessage(r));
  }

  // ---- pending actions ----

  insertPendingAction(input: NewPendingAction): PendingActionRow {
    this.stmt(
      'INSERT INTO agent_pending_actions (id, conversation_id, tool_name, arguments, summary, reason, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.id,
      input.conversationId,
      input.toolName,
      JSON.stringify(input.arguments),
      input.summary,
      input.reason ?? null,
      'pending',
      input.createdAt,
      input.expiresAt,
    );
    return {
      id: input.id,
      conversationId: input.conversationId,
      toolName: input.toolName,
      arguments: input.arguments,
      summary: input.summary,
      reason: input.reason ?? null,
      status: 'pending',
      createdAt: input.createdAt,
      expiresAt: input.expiresAt,
      decidedAt: null,
      result: null,
      error: null,
    };
  }

  private mapPending(r: Record<string, unknown> | undefined): PendingActionRow | null {
    if (!r) return null;
    return {
      id: String(r.id),
      conversationId: typeof r.conversation_id === 'string' ? r.conversation_id : null,
      toolName: String(r.tool_name),
      arguments: parseJson<Record<string, unknown>>(typeof r.arguments === 'string' ? r.arguments : null, {}),
      summary: String(r.summary ?? ''),
      reason: typeof r.reason === 'string' ? r.reason : null,
      status: String(r.status) as PendingActionStatus,
      createdAt: Number(r.created_at),
      expiresAt: Number(r.expires_at),
      decidedAt: r.decided_at === null || r.decided_at === undefined ? null : Number(r.decided_at),
      result: r.result === null || r.result === undefined ? null : parseJson<unknown>(String(r.result), r.result),
      error: typeof r.error === 'string' ? r.error : null,
    };
  }

  getPendingAction(id: string): PendingActionRow | null {
    const row = this.stmt('SELECT * FROM agent_pending_actions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return this.mapPending(row);
  }

  listPendingActions(conversationId?: string | null): PendingActionRow[] {
    const rows = (
      conversationId
        ? this.stmt('SELECT * FROM agent_pending_actions WHERE conversation_id = ? ORDER BY created_at ASC').all(conversationId)
        : this.stmt('SELECT * FROM agent_pending_actions ORDER BY created_at ASC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPending(r)).filter((r): r is PendingActionRow => r !== null);
  }

  updatePendingAction(id: string, update: PendingActionUpdate): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (update.status !== undefined) {
      sets.push('status = ?');
      values.push(update.status);
    }
    if (update.decidedAt !== undefined) {
      sets.push('decided_at = ?');
      values.push(update.decidedAt);
    }
    if (update.result !== undefined) {
      sets.push('result = ?');
      values.push(JSON.stringify(update.result));
    }
    if (update.error !== undefined) {
      sets.push('error = ?');
      values.push(update.error);
    }
    if (sets.length === 0) return;
    values.push(id);
    this.stmt(`UPDATE agent_pending_actions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  // ---- audit ----

  insertAudit(input: InsertAuditInput): number {
    const res = this.stmt(
      'INSERT INTO agent_audit (action_id, tool_name, email_id, previous_state, new_state, undoable, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.actionId,
      input.toolName,
      input.emailId,
      input.previousState === null ? null : JSON.stringify(input.previousState),
      input.newState === null ? null : JSON.stringify(input.newState),
      input.undoable ? 1 : 0,
      input.createdAt,
    );
    return Number(res.lastInsertRowid);
  }

  updateAuditNewState(id: number, newState: AuditState | null, undoable?: boolean): void {
    if (undoable === undefined) {
      this.stmt('UPDATE agent_audit SET new_state = ? WHERE id = ?').run(newState === null ? null : JSON.stringify(newState), id);
    } else {
      this.stmt('UPDATE agent_audit SET new_state = ?, undoable = ? WHERE id = ?').run(
        newState === null ? null : JSON.stringify(newState),
        undoable ? 1 : 0,
        id,
      );
    }
  }

  getAudit(id: number): AuditRow | null {
    const r = this.stmt('SELECT * FROM agent_audit WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return this.mapAudit(r);
  }

  listAudits(limit = 50, emailId?: string | null): AuditRow[] {
    const rows = (
      emailId
        ? this.stmt('SELECT * FROM agent_audit WHERE email_id = ? ORDER BY id DESC LIMIT ?').all(emailId, limit)
        : this.stmt('SELECT * FROM agent_audit ORDER BY id DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAudit(r)).filter((r): r is AuditRow => r !== null);
  }

  markAuditUndone(id: number, undoneAt: number, undoable?: boolean): void {
    if (undoable === undefined) {
      this.stmt('UPDATE agent_audit SET undone_at = ? WHERE id = ?').run(undoneAt, id);
    } else {
      this.stmt('UPDATE agent_audit SET undone_at = ?, undoable = ? WHERE id = ?').run(undoneAt, undoable ? 1 : 0, id);
    }
  }

  private mapAudit(r: Record<string, unknown> | undefined): AuditRow | null {
    if (!r) return null;
    return {
      id: Number(r.id),
      actionId: typeof r.action_id === 'string' ? r.action_id : null,
      toolName: String(r.tool_name),
      emailId: typeof r.email_id === 'string' ? r.email_id : null,
      previousState: parseJson<AuditState | null>(typeof r.previous_state === 'string' ? r.previous_state : null, null),
      newState: parseJson<AuditState | null>(typeof r.new_state === 'string' ? r.new_state : null, null),
      undoable: Boolean(Number(r.undoable)),
      createdAt: Number(r.created_at),
      undoneAt: r.undone_at === null || r.undone_at === undefined ? null : Number(r.undone_at),
    };
  }

  // ---- held / scheduled sends (undo-send window) ----

  insertSend(input: NewSend): SendRow {
    this.stmt(
      'INSERT INTO agent_sends (id, conversation_id, tool_name, kind, payload, status, created_at, release_at, send_at, audit_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      input.id,
      input.conversationId,
      input.toolName,
      input.kind,
      JSON.stringify(input.payload),
      input.status,
      input.createdAt,
      input.releaseAt,
      input.sendAt,
      input.auditId,
    );
    return {
      id: input.id,
      conversationId: input.conversationId,
      toolName: input.toolName,
      kind: input.kind,
      payload: input.payload,
      status: input.status,
      createdAt: input.createdAt,
      releaseAt: input.releaseAt,
      sendAt: input.sendAt,
      sentAt: null,
      cancelledAt: null,
      submissionId: null,
      emailId: null,
      auditId: input.auditId,
      error: null,
    };
  }

  private mapSend(r: Record<string, unknown> | undefined): SendRow | null {
    if (!r) return null;
    const payload = parseJson<SendPayload>(typeof r.payload === 'string' ? r.payload : null, { to: [], subject: '', textBody: '' });
    return {
      id: String(r.id),
      conversationId: typeof r.conversation_id === 'string' ? r.conversation_id : null,
      toolName: String(r.tool_name),
      kind: String(r.kind),
      payload,
      status: String(r.status) as SendStatus,
      createdAt: Number(r.created_at),
      releaseAt: Number(r.release_at),
      sendAt: typeof r.send_at === 'string' ? r.send_at : null,
      sentAt: r.sent_at === null || r.sent_at === undefined ? null : Number(r.sent_at),
      cancelledAt: r.cancelled_at === null || r.cancelled_at === undefined ? null : Number(r.cancelled_at),
      submissionId: typeof r.submission_id === 'string' ? r.submission_id : null,
      emailId: typeof r.email_id === 'string' ? r.email_id : null,
      auditId: r.audit_id === null || r.audit_id === undefined ? null : Number(r.audit_id),
      error: typeof r.error === 'string' ? r.error : null,
    };
  }

  getSend(id: string): SendRow | null {
    const row = this.stmt('SELECT * FROM agent_sends WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return this.mapSend(row);
  }

  listSends(limit = 50): SendRow[] {
    const rows = this.stmt('SELECT * FROM agent_sends ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSend(r)).filter((r): r is SendRow => r !== null);
  }

  /** Held/scheduled sends whose release time has come. */
  listDueSends(now: number): SendRow[] {
    const rows = this.stmt(
      "SELECT * FROM agent_sends WHERE status IN ('held', 'scheduled') AND release_at <= ? ORDER BY created_at ASC",
    ).all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSend(r)).filter((r): r is SendRow => r !== null);
  }

  /** Sends that carry a send-later time (held, waiting locally, or handed to the server). */
  listSendsWithSendAt(limit = 200): SendRow[] {
    const rows = this.stmt(
      "SELECT * FROM agent_sends WHERE send_at IS NOT NULL AND status IN ('held', 'scheduled', 'sent') ORDER BY send_at ASC LIMIT ?",
    ).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSend(r)).filter((r): r is SendRow => r !== null);
  }

  listUnsentSends(): SendRow[] {
    const rows = this.stmt("SELECT * FROM agent_sends WHERE status IN ('held', 'scheduled') ORDER BY created_at ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapSend(r)).filter((r): r is SendRow => r !== null);
  }

  updateSend(id: string, update: SendUpdate): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    for (const key of ['status', 'releaseAt', 'sentAt', 'cancelledAt', 'submissionId', 'emailId', 'error'] as const) {
      if (update[key] !== undefined) {
        const column = key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
        sets.push(`${column} = ?`);
        values.push(update[key] as string | number | null);
      }
    }
    if (sets.length === 0) return;
    values.push(id);
    this.stmt(`UPDATE agent_sends SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  // ---- tags registry (Bulwark "$label:<id>" tags) ----

  registerTag(id: string, now: number): boolean {
    const res = this.stmt('INSERT OR IGNORE INTO agent_tags (id, created_at) VALUES (?, ?)').run(id, now);
    return Number(res.changes) > 0;
  }

  unregisterTag(id: string): void {
    this.stmt('DELETE FROM agent_tags WHERE id = ?').run(id);
  }

  listRegisteredTags(): Array<{ id: string; createdAt: number }> {
    const rows = this.stmt('SELECT id, created_at FROM agent_tags ORDER BY id ASC').all() as Array<{ id: string; created_at: number }>;
    return rows.map((r) => ({ id: r.id, createdAt: Number(r.created_at) }));
  }

  // ---- contact resolutions (for the send recipient check) ----

  addContactResolution(input: {
    conversationId: string | null;
    query: string;
    email: string;
    name: string | null;
    source: string;
    createdAt: number;
  }): void {
    this.stmt(
      'INSERT INTO agent_contact_resolutions (conversation_id, query, email, name, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(input.conversationId, input.query, input.email, input.name, input.source, input.createdAt);
  }

  listContactResolutions(conversationId: string): ContactResolutionRow[] {
    const rows = this.stmt(
      'SELECT id, conversation_id, query, email, name, source, created_at FROM agent_contact_resolutions WHERE conversation_id = ? ORDER BY id ASC',
    ).all(conversationId) as Array<{
      id: number;
      conversation_id: string | null;
      query: string;
      email: string;
      name: string | null;
      source: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: Number(r.id),
      conversationId: r.conversation_id,
      query: r.query,
      email: r.email,
      name: r.name,
      source: r.source,
      createdAt: Number(r.created_at),
    }));
  }
}
