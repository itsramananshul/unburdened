// AgentRuntime: the single entry point used by the HTTP API and the MCP server.
//
// Responsibilities:
//  - approval policy (hard checks, see intent.ts) for every tool call
//  - pending actions (create / approve / reject / expire) on top of AgentStore
//  - running the model loop for /v1/ask, summaries and draft replies
//  - the undo-send window: outgoing mail is held locally for agent.undoSendSeconds
//    and can be cancelled before it is submitted to the mail server
//  - audit undo for reversible actions

import { createBulwarkTagSync, type BulwarkTagSync } from '../integrations/bulwark.ts';
import { randomUUID } from 'node:crypto';
import { withBulwarkEnv, type AppConfig, type EnvMap } from '../config.ts';
import {
  isToolAutoApproved,
  requiresExplicitApproval,
  resolveAgentConfig,
  type AgentConfig,
  type AppConfigWithAgent,
} from './config.ts';
import { AgentError, AgentProviderError, ToolError } from './errors.ts';
import { formatFencedError, formatFencedJson } from './fence.ts';
import { authorizeRecipients, isUserDirected, recipientArgs, type UserContext } from './intent.ts';
import { runAgentLoop, type LoopPendingAction, type RunAgentLoopResult, type ToolCallOutcome } from './loop.ts';
import type { AgentMailStore } from './mail-access.ts';
import {
  buildAgentSystemPrompt,
  buildDraftReplyMessages,
  buildEmailSummaryMessages,
} from './prompt.ts';
import { createAgentProvider, type AgentModelProvider } from './provider.ts';
import { validateToolArguments } from './schema.ts';
import { AgentStore, type AuditRow, type AuditState, type PendingActionRow, type SendPayload, type SendRow } from './store.ts';
import { ALL_TOOL_NAMES, ALWAYS_ALLOWED_TOOLS, OUTBOUND_TOOL_NAMES } from './tool-names.ts';
import { ALL_AGENT_TOOLS, describeToolCall, getAgentTool, toolSpecs } from './tools/index.ts';
import type { AgentTool, AgentToolContext, SendService } from './tools/types.ts';
import { createJmapAgentMailStore } from '../backends/jmap/agent-ext.ts';

// ---- public view types (JSON-safe for the API and MCP) ----

export interface PendingActionView {
  id: string;
  tool: string;
  arguments: Record<string, unknown>;
  summary: string;
  reason: string | null;
  status: string;
  conversationId: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  result: unknown;
  error: string | null;
}

export interface SendView {
  id: string;
  tool: string;
  kind: string;
  status: string;
  createdAt: string;
  releaseAt: string;
  sendAt: string | null;
  sentAt: string | null;
  cancelledAt: string | null;
  submissionId: string | null;
  conversationId: string | null;
}

export interface AskResult {
  conversationId: string;
  answer: string;
  citations: string[];
  pendingActions: PendingActionView[];
  stoppedReason: RunAgentLoopResult['stoppedReason'];
  steps: number;
}

export interface ToolCallResult {
  /** Fenced JSON text safe to hand to the model or an MCP client. */
  content: string;
  isError: boolean;
  pendingAction?: LoopPendingAction;
  emailIds: string[];
  data?: unknown;
  auditId?: number | null;
  /** Short error message when isError is true (never contains secrets or stacks). */
  errorMessage?: string;
}

export interface CallToolOptions {
  /** True only when executing a pending action that a human approved. */
  approved?: boolean;
  conversationId?: string | null;
  userContext?: UserContext;
  actionId?: string | null;
}

export interface AgentRuntimeOptions {
  config: AppConfig;
  agent: AgentConfig;
  mail: AgentMailStore;
  store: AgentStore;
  provider: AgentModelProvider;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Tests only: allow the one-click unsubscribe POST to reach loopback/private hosts. */
  allowPrivateUnsubscribeHosts?: boolean;
  /** Set false in tests to drive the undo-send window with flushDueSends() instead of timers. */
  timers?: boolean;
  /** Keeps new tags in the Bulwark tag list (null or absent: off). */
  bulwark?: BulwarkTagSync | null;
}

function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function pendingActionView(row: PendingActionRow): PendingActionView {
  return {
    id: row.id,
    tool: row.toolName,
    arguments: row.arguments,
    summary: row.summary,
    reason: row.reason,
    status: row.status,
    conversationId: row.conversationId,
    createdAt: iso(row.createdAt)!,
    expiresAt: iso(row.expiresAt)!,
    decidedAt: iso(row.decidedAt),
    result: row.result,
    error: row.error,
  };
}

export function sendView(row: SendRow): SendView {
  return {
    id: row.id,
    tool: row.toolName,
    kind: row.kind,
    status: row.status,
    createdAt: iso(row.createdAt)!,
    releaseAt: iso(row.releaseAt)!,
    sendAt: row.sendAt,
    sentAt: iso(row.sentAt),
    cancelledAt: iso(row.cancelledAt),
    submissionId: row.submissionId,
    conversationId: row.conversationId,
  };
}

const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

type ApprovalDecision =
  | { action: 'run' }
  | { action: 'pending'; reason: string; summary: string };

export class AgentRuntime {
  readonly config: AppConfig;
  readonly agent: AgentConfig;
  readonly mail: AgentMailStore;
  readonly store: AgentStore;
  readonly provider: AgentModelProvider;
  readonly now: () => number;
  readonly fetchImpl: typeof fetch;
  readonly allowPrivateUnsubscribeHosts: boolean;
  readonly bulwark: BulwarkTagSync | null;
  private readonly timersEnabled: boolean;
  private readonly sendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sendListeners = new Set<(row: SendRow) => void>();
  private flushing: Promise<void> | null = null;
  private closed = false;
  private readonly sendService: SendService;

  constructor(opts: AgentRuntimeOptions) {
    this.config = opts.config;
    this.agent = opts.agent;
    this.mail = opts.mail;
    this.store = opts.store;
    this.provider = opts.provider;
    this.now = opts.now ?? (() => Date.now());
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.allowPrivateUnsubscribeHosts = opts.allowPrivateUnsubscribeHosts ?? false;
    this.bulwark = opts.bulwark ?? null;
    this.timersEnabled = opts.timers ?? true;
    this.sendService = {
      enqueue: (input) => this.enqueueSend(input),
      cancel: (id) => this.cancelSendInternal(id),
    };
    this.resumeUnsentSends();
  }

  // ---- tool context ----

  private toolContext(opts: { actionId: string | null; conversationId: string | null }): AgentToolContext {
    return {
      mail: this.mail,
      agent: this.agent,
      app: this.config,
      store: this.store,
      model: this.provider,
      now: this.now,
      actionId: opts.actionId,
      conversationId: opts.conversationId,
      sends: this.sendService,
      fetchImpl: this.fetchImpl,
      allowPrivateUnsubscribeHosts: this.allowPrivateUnsubscribeHosts,
      undo: (auditId: number) => this.undoAudit(auditId),
      bulwark: this.bulwark,
    };
  }

  private toolNamesForError(): string {
    return ALL_TOOL_NAMES.join(', ');
  }

  // ---- approval policy ----

  private async checkRecipients(toolName: string, args: Record<string, unknown>, opts: CallToolOptions, userContext: UserContext): Promise<{ ok: boolean; unauthorized: string[] }> {
    const conversationId = opts.conversationId ?? null;
    const resolutions = conversationId
      ? this.store.listContactResolutions(conversationId).map((r) => ({ query: r.query, email: r.email }))
      : [];
    let originalParticipants: string[] = [];
    if ((toolName === 'reply' || toolName === 'reply_all') && typeof args.email_id === 'string') {
      try {
        const res = await this.mail.getEmails([args.email_id]);
        const email = res.emails.find((e) => e.id === args.email_id) ?? res.emails[0];
        if (email) {
          originalParticipants = [...email.from, ...email.to, ...email.cc].map((a) => a.email).filter((e) => typeof e === 'string' && e.length > 0);
        }
      } catch {
        // If the original email cannot be read the send will fail at execution; nothing is authorized here.
      }
    }
    const recipients = recipientArgs(args);
    if ((toolName === 'send_email' || toolName === 'forward') && recipients.length === 0) {
      return { ok: false, unauthorized: ['(no recipients)'] };
    }
    return authorizeRecipients(recipients, { userMessages: userContext.userMessages, resolutions, originalParticipants });
  }

  private async approvalDecision(tool: AgentTool, args: Record<string, unknown>, opts: CallToolOptions): Promise<ApprovalDecision> {
    const summary = describeToolCall(tool.name, args);
    if (requiresExplicitApproval(this.agent, tool.name)) {
      return { action: 'pending', reason: 'requires_approval', summary };
    }
    if (ALWAYS_ALLOWED_TOOLS.has(tool.name)) return { action: 'run' };
    if (isToolAutoApproved(this.agent, tool.name, tool.category)) return { action: 'run' };
    const userContext = opts.userContext ?? { userMessages: [] };
    if (userContext.userMessages.length === 0) {
      return { action: 'pending', reason: 'not_requested_by_user', summary };
    }
    if (!isUserDirected(tool.name, userContext)) {
      return { action: 'pending', reason: 'not_requested_by_user', summary };
    }
    if (OUTBOUND_TOOL_NAMES.has(tool.name)) {
      const check = await this.checkRecipients(tool.name, args, opts, userContext);
      if (!check.ok) {
        return {
          action: 'pending',
          reason: 'recipient_not_allowed',
          summary: `${summary} — recipient(s) not authorized by the owner's message: ${check.unauthorized.join(', ')}`,
        };
      }
    }
    return { action: 'run' };
  }

  private createPendingAction(tool: AgentTool, args: Record<string, unknown>, conversationId: string | null, reason: string, summary: string): PendingActionRow {
    const now = this.now();
    const id = randomUUID();
    const row = this.store.insertPendingAction({
      id,
      conversationId,
      toolName: tool.name,
      arguments: args,
      summary,
      reason,
      createdAt: now,
      expiresAt: now + this.agent.pendingTtlMs,
    });
    return row;
  }

  // ---- executing a validated tool ----

  private async executeValidatedTool(
    tool: AgentTool,
    args: Record<string, unknown>,
    opts: { actionId: string | null; conversationId: string | null },
  ): Promise<ToolCallResult> {
    const ctx = this.toolContext(opts);
    try {
      const outcome = await tool.execute(ctx, args);
      return {
        content: formatFencedJson({ status: 'ok', tool: tool.name, result: outcome.data }, this.agent.maxToolResultChars),
        isError: false,
        emailIds: outcome.emailIds ?? [],
        data: outcome.data,
        auditId: outcome.auditId ?? null,
      };
    } catch (err) {
      let message: string;
      if (err instanceof ToolError || err instanceof AgentError) message = err.message;
      else message = `The tool failed unexpectedly.`;
      return {
        content: formatFencedError(`Tool ${tool.name} failed: ${message}`),
        isError: true,
        emailIds: [],
        errorMessage: message,
      };
    }
  }

  /**
   * Validate arguments against the tool schema, apply the approval policy, then execute.
   * Never throws for expected failures: returns fenced error / pending content instead.
   */
  async callTool(name: string, rawArgs: unknown, opts: CallToolOptions = {}): Promise<ToolCallResult> {
    const tool = getAgentTool(typeof name === 'string' ? name : '');
    if (!tool) {
      const message = `Unknown tool: "${String(name).slice(0, 80)}". Only these tools exist: ${this.toolNamesForError()}.`;
      return { content: formatFencedError(message), isError: true, emailIds: [], errorMessage: message };
    }
    const argsObj = rawArgs === undefined || rawArgs === null ? {} : rawArgs;
    const validated = validateToolArguments(tool.parameters, argsObj);
    if (!validated.ok) {
      const message = `Invalid arguments for tool ${tool.name}: ${validated.errors.slice(0, 8).join('; ')}`;
      return { content: formatFencedError(message), isError: true, emailIds: [], errorMessage: message };
    }
    const args = validated.args;
    const conversationId = opts.conversationId ?? null;

    if (!opts.approved) {
      const decision = await this.approvalDecision(tool, args, opts);
      if (decision.action === 'pending') {
        const row = this.createPendingAction(tool, args, conversationId, decision.reason, decision.summary);
        const pending: LoopPendingAction = {
          id: row.id,
          tool: tool.name,
          summary: row.summary,
          reason: row.reason,
          expiresAt: row.expiresAt,
        };
        const content = formatFencedJson(
          {
            status: 'pending_approval',
            pending_action_id: row.id,
            tool: tool.name,
            summary: row.summary,
            reason: row.reason,
            expires_at: iso(row.expiresAt),
            message:
              'This action was NOT executed. It needs the mailbox owner\'s approval: POST /v1/actions/' +
              row.id +
              '/approve (or /reject), or approve it in the MCP client.',
          },
          this.agent.maxToolResultChars,
        );
        return { content, isError: false, pendingAction: pending, emailIds: [] };
      }
    }
    return this.executeValidatedTool(tool, args, { actionId: opts.actionId ?? null, conversationId });
  }

  /** Direct tool invocation (MCP): no user chat context, so mutating tools become pending actions. */
  async callToolDirect(name: string, args: unknown): Promise<ToolCallResult> {
    const result = await this.callTool(name, args, {
      approved: false,
      conversationId: null,
      userContext: { userMessages: [] },
    });
    // MCP has no chat conversation to remember a pending action in; keep it in the store
    // (conversation_id null) so it can still be listed/approved through the API.
    return result;
  }

  // ---- /v1/ask ----

  async ask(input: { question: string; conversationId?: string | null }): Promise<AskResult> {
    if (typeof input.question !== 'string' || input.question.trim().length === 0) {
      throw new AgentError('invalid_request', 'question must be a non-empty string', 400);
    }
    const question = input.question.trim();
    if (question.length > 4000) throw new AgentError('invalid_request', 'question is too long (max 4000 characters)', 400);
    let conversationId: string;
    if (input.conversationId === undefined || input.conversationId === null || input.conversationId === '') {
      conversationId = randomUUID();
    } else if (typeof input.conversationId === 'string' && CONVERSATION_ID_RE.test(input.conversationId)) {
      conversationId = input.conversationId;
    } else {
      throw new AgentError('invalid_request', 'conversation_id may only contain letters, digits, "-" and "_" (max 100)', 400);
    }

    const now = this.now();
    const existing = this.store.getConversation(conversationId);
    this.store.ensureConversation(conversationId, question.replace(/\s+/g, ' ').slice(0, 80), now);
    const history = existing ? this.store.recentDialogue(conversationId, 12) : [];
    const priorUserMessages = this.store
      .listMessages(conversationId)
      .filter((m) => m.role === 'user')
      .map((m) => m.content);
    this.store.addMessage({ conversationId, role: 'user', content: question, createdAt: now });
    const userContext: UserContext = { userMessages: [...priorUserMessages, question] };

    const messages = [
      { role: 'system' as const, content: buildAgentSystemPrompt({ toolNames: ALL_AGENT_TOOLS.map((t) => t.name) }) },
      ...history.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      { role: 'user' as const, content: question },
    ];

    const callTool = async (name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> => {
      const res = await this.callTool(name, args, { approved: false, conversationId, userContext });
      this.store.addMessage({
        conversationId,
        role: 'tool',
        content: res.content.slice(0, 2000),
        toolName: name.slice(0, 64),
        pendingActionId: res.pendingAction?.id ?? null,
        createdAt: this.now(),
      });
      return { content: res.content, emailIds: res.emailIds, pendingAction: res.pendingAction, isError: res.isError };
    };

    let loop: RunAgentLoopResult;
    try {
      loop = await runAgentLoop({
        provider: this.provider,
        messages,
        tools: toolSpecs(),
        callTool,
        maxSteps: this.agent.maxSteps,
        timeLimitMs: this.agent.timeLimitMs,
        now: this.now,
      });
    } catch (err) {
      if (err instanceof AgentProviderError) throw new AgentError('model_error', 'The AI provider request failed', 502);
      throw new AgentError('agent_error', 'The agent failed while answering', 500);
    }

    const doneAt = this.now();
    this.store.addMessage({
      conversationId,
      role: 'assistant',
      content: loop.answer,
      citations: loop.citations,
      createdAt: doneAt,
    });
    this.store.touchConversation(conversationId, doneAt);
    const pendingActions: PendingActionView[] = [];
    for (const p of loop.pendingActions) {
      const row = this.store.getPendingAction(p.id);
      if (row) pendingActions.push(pendingActionView(row));
    }
    return {
      conversationId,
      answer: loop.answer,
      citations: loop.citations,
      pendingActions,
      stoppedReason: loop.stoppedReason,
      steps: loop.steps,
    };
  }

  getConversation(id: string): {
    conversationId: string;
    title: string | null;
    createdAt: string;
    updatedAt: string;
    messages: Array<{
      id: number;
      role: string;
      content: string;
      toolName: string | null;
      citations: string[];
      pendingActionId: string | null;
      createdAt: string;
    }>;
    pendingActions: PendingActionView[];
  } {
    const row = this.store.getConversation(id);
    if (!row) throw new AgentError('not_found', 'Conversation not found', 404);
    const messages = this.store.listMessages(id).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      toolName: m.toolName,
      citations: m.citations,
      pendingActionId: m.pendingActionId,
      createdAt: iso(m.createdAt)!,
    }));
    return {
      conversationId: row.id,
      title: row.title,
      createdAt: iso(row.createdAt)!,
      updatedAt: iso(row.updatedAt)!,
      messages,
      pendingActions: this.store.listPendingActions(id).map(pendingActionView),
    };
  }

  // ---- pending actions ----

  getAction(id: string): PendingActionView {
    const row = this.store.getPendingAction(id);
    if (!row) throw new AgentError('not_found', 'Pending action not found', 404);
    let current = row;
    if (row.status === 'pending' && this.now() > row.expiresAt) {
      this.store.updatePendingAction(id, { status: 'expired' });
      current = this.store.getPendingAction(id) ?? { ...row, status: 'expired' };
    }
    return pendingActionView(current);
  }

  listActions(conversationId?: string | null): PendingActionView[] {
    return this.store.listPendingActions(conversationId ?? null).map(pendingActionView);
  }

  async approveAction(id: string): Promise<PendingActionView> {
    const row = this.store.getPendingAction(id);
    if (!row) throw new AgentError('not_found', 'Pending action not found', 404);
    if (row.status === 'pending' && this.now() > row.expiresAt) {
      this.store.updatePendingAction(id, { status: 'expired' });
      throw new AgentError('action_expired', 'Pending action has expired', 410);
    }
    if (row.status !== 'pending') {
      throw new AgentError('action_not_pending', `Pending action is ${row.status}, not pending`, 409);
    }
    const tool = getAgentTool(row.toolName);
    const now = this.now();
    if (!tool) {
      this.store.updatePendingAction(id, { status: 'failed', decidedAt: now, error: 'Unknown tool' });
      throw new AgentError('action_failed', 'Pending action refers to an unknown tool', 409);
    }
    const validated = validateToolArguments(tool.parameters, row.arguments);
    if (!validated.ok) {
      this.store.updatePendingAction(id, { status: 'failed', decidedAt: now, error: 'Invalid arguments' });
      throw new AgentError('action_failed', 'Pending action arguments are no longer valid', 409);
    }
    this.store.updatePendingAction(id, { status: 'executing', decidedAt: now });
    const result = await this.executeValidatedTool(tool, validated.args, { actionId: id, conversationId: row.conversationId });
    if (result.isError) {
      this.store.updatePendingAction(id, { status: 'failed', error: result.errorMessage ?? 'The action failed' });
      if (row.conversationId) {
        this.store.addMessage({
          conversationId: row.conversationId,
          role: 'tool',
          content: result.content.slice(0, 2000),
          toolName: row.toolName,
          pendingActionId: id,
          createdAt: this.now(),
        });
      }
      throw new AgentError('action_failed', result.errorMessage ?? 'The approved action failed', 409);
    }
    this.store.updatePendingAction(id, {
      status: 'executed',
      result: { data: result.data ?? null, auditId: result.auditId ?? null, emailIds: result.emailIds },
    });
    if (row.conversationId) {
      this.store.addMessage({
        conversationId: row.conversationId,
        role: 'tool',
        content: result.content.slice(0, 2000),
        toolName: row.toolName,
        pendingActionId: id,
        createdAt: this.now(),
      });
    }
    return this.getAction(id);
  }

  rejectAction(id: string): PendingActionView {
    const row = this.store.getPendingAction(id);
    if (!row) throw new AgentError('not_found', 'Pending action not found', 404);
    if (row.status === 'pending' && this.now() > row.expiresAt) {
      this.store.updatePendingAction(id, { status: 'expired' });
      throw new AgentError('action_expired', 'Pending action has expired', 410);
    }
    if (row.status !== 'pending') {
      throw new AgentError('action_not_pending', `Pending action is ${row.status}, not pending`, 409);
    }
    this.store.updatePendingAction(id, { status: 'rejected', decidedAt: this.now() });
    return this.getAction(id);
  }

  // ---- audit / undo ----

  listAudits(limit = 50, emailId?: string | null): AuditRow[] {
    return this.store.listAudits(Math.max(1, Math.min(limit, 200)), emailId ?? null);
  }

  async undoAudit(auditId: number): Promise<{ auditId: number; tool: string; status: 'undone'; details: Record<string, unknown> }> {
    const row = this.store.getAudit(auditId);
    if (!row) throw new AgentError('not_found', 'Audit entry not found', 404);
    if (row.undoneAt !== null) throw new AgentError('already_undone', 'This action was already undone', 409);
    const prev = row.previousState;
    const next = row.newState;

    // Sends are audited with undoable=false (they are cancellable while held, not generically
    // reversible), so handle the send branch before the undoable guard. A held/scheduled send
    // is cancelled; a sent, cancelled or failed one is refused with a specific error.
    if (next !== null && typeof next.send_id === 'string' && row.emailId === null) {
      const send = this.store.getSend(next.send_id);
      if (!send) throw new AgentError('not_found', 'The held send no longer exists', 409);
      if (send.status === 'sent') throw new AgentError('already_sent', 'The message was already sent and cannot be undone', 409);
      if (send.status === 'cancelled') throw new AgentError('already_cancelled', 'The send was already cancelled', 409);
      if (send.status === 'failed') throw new AgentError('not_undoable', 'The failed send cannot be undone', 409);
      await this.cancelSendInternal(send.id);
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { send_id: send.id, cancelled: true } };
    }

    if (!row.undoable || next === null) throw new AgentError('not_undoable', 'This action cannot be undone', 409);

    // Bulk apply (and the inbox's multi-email actions): restore every email's previous keywords/mailboxes.
    if (row.toolName === 'bulk_apply' || (row.toolName.startsWith('inbox_') && Array.isArray(next.items))) {
      const items = Array.isArray(next.items) ? (next.items as Array<Record<string, unknown>>) : [];
      const prevItems = Array.isArray(prev?.items) ? (prev.items as Array<Record<string, unknown>>) : [];
      const prevById = new Map<string, { keywords: string[]; mailboxIds: string[] }>();
      for (const it of prevItems) {
        if (typeof it.emailId === 'string') {
          prevById.set(it.emailId, {
            keywords: Array.isArray(it.keywords) ? (it.keywords as string[]) : [],
            mailboxIds: Array.isArray(it.mailboxIds) ? (it.mailboxIds as string[]) : [],
          });
        }
      }
      const ctx = this.toolContext({ actionId: null, conversationId: null });
      let restored = 0;
      const failures: Array<{ id: string; error: string }> = [];
      for (const it of items) {
        const id = typeof it.emailId === 'string' ? it.emailId : '';
        const want = prevById.get(id);
        if (!id || !want) continue;
        try {
          const cur = await this.currentEmailState(id);
          if (!cur) {
            failures.push({ id, error: 'email no longer exists' });
            continue;
          }
          const res = await this.applyStateDelta(ctx, id, cur, want);
          if (res.changed) restored += 1;
        } catch (err) {
          failures.push({ id, error: errText(err).slice(0, 200) });
        }
      }
      if (restored === 0 && failures.length > 0) {
        throw new AgentError('undo_failed', 'None of the emails in this batch could be restored', 409);
      }
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { restored, failed: failures.length, failures } };
    }

    // Single-email state changes: restore the previous keywords/mailboxes.
    if (row.emailId && Array.isArray(next.keywords) && Array.isArray(next.mailboxIds)) {
      const want: AuditState = { keywords: Array.isArray(prev?.keywords) ? prev.keywords : [], mailboxIds: Array.isArray(prev?.mailboxIds) ? prev.mailboxIds : [] };
      const ctx = this.toolContext({ actionId: null, conversationId: null });
      const cur = await this.currentEmailState(row.emailId);
      if (!cur) throw new AgentError('not_found', 'The email no longer exists', 409);
      const res = await this.applyStateDelta(ctx, row.emailId, cur, want);
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { email_id: row.emailId, restored: res.changed, keywords: res.after.keywords, mailbox_ids: res.after.mailboxIds } };
    }

    // Tag registry.
    if (row.toolName === 'create_tag' && typeof next.tag === 'string') {
      this.store.unregisterTag(next.tag);
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { tag_removed_from_registry: next.tag } };
    }

    // Folders.
    if (row.toolName === 'create_folder' && typeof next.folder_id === 'string') {
      const folderId = next.folder_id;
      const mailboxes = (await this.mail.listMailboxes()).mailboxes;
      if (!mailboxes.some((m) => m.id === folderId)) throw new AgentError('not_found', 'The folder no longer exists', 409);
      if (mailboxes.some((m) => (m.parentId ?? null) === folderId)) {
        throw new AgentError('folder_not_empty', 'The folder has subfolders; move or delete them first', 409);
      }
      const inFolder = await this.mail.searchEmails({ inMailbox: folderId, limit: 1 });
      if (inFolder.ids.length > 0 || (inFolder.total ?? 0) > 0) {
        throw new AgentError('folder_not_empty', 'The folder is not empty; move its mail out before undoing', 409);
      }
      await this.mail.deleteMailbox(folderId);
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { folder_deleted: folderId } };
    }
    if ((row.toolName === 'rename_folder' || row.toolName === 'move_folder') && typeof next.folder_id === 'string' && prev && typeof prev.name === 'string') {
      const folderId = next.folder_id as string;
      if (row.toolName === 'rename_folder') {
        await this.mail.renameMailbox(folderId, prev.name as string);
        this.store.markAuditUndone(auditId, this.now(), false);
        return { auditId, tool: row.toolName, status: 'undone', details: { folder_id: folderId, name: prev.name } };
      }
      const prevParent = typeof prev.parent_id === 'string' ? (prev.parent_id as string) : null;
      await this.mail.moveMailbox(folderId, prevParent);
      this.store.markAuditUndone(auditId, this.now(), false);
      return { auditId, tool: row.toolName, status: 'undone', details: { folder_id: folderId, parent_id: prevParent } };
    }
    throw new AgentError('not_undoable', 'This action cannot be undone', 409);
  }

  private async currentEmailState(emailId: string): Promise<{ keywords: string[]; mailboxIds: string[] } | null> {
    const meta = (await this.mail.getEmailMeta([emailId])).get(emailId);
    if (!meta) return null;
    return { keywords: [...meta.keywords].sort(), mailboxIds: [...meta.mailboxIds].sort() };
  }

  private async applyStateDelta(
    ctx: AgentToolContext,
    emailId: string,
    cur: { keywords: string[]; mailboxIds: string[] },
    want: { keywords?: string[]; mailboxIds?: string[] },
  ): Promise<{ changed: boolean; after: { keywords: string[]; mailboxIds: string[] } }> {
    const wantKw = want.keywords ?? cur.keywords;
    const wantMb = want.mailboxIds ?? cur.mailboxIds;
    const kwAdd = wantKw.filter((k) => !cur.keywords.includes(k));
    const kwRemove = cur.keywords.filter((k) => !wantKw.includes(k));
    const mbAdd = wantMb.filter((id) => !cur.mailboxIds.includes(id));
    const mbRemove = cur.mailboxIds.filter((id) => !wantMb.includes(id));
    if (kwAdd.length > 0 || kwRemove.length > 0) {
      await this.mail.setKeywords(emailId, {
        ...(kwAdd.length > 0 ? { add: kwAdd } : {}),
        ...(kwRemove.length > 0 ? { remove: kwRemove } : {}),
      });
    }
    if (mbAdd.length > 0) await this.mail.addToMailboxes(emailId, mbAdd);
    if (mbRemove.length > 0) await this.mail.removeFromMailboxes(emailId, mbRemove);
    const after = (await this.currentEmailState(emailId)) ?? cur;
    void ctx;
    return { changed: kwAdd.length + kwRemove.length + mbAdd.length + mbRemove.length > 0, after };
  }

  // ---- summary / draft reply ----

  async summarizeEmail(emailId: string): Promise<{ emailId: string; subject: string; summary: string }> {
    if (typeof emailId !== 'string' || emailId.trim().length === 0 || emailId.length > 256) {
      throw new AgentError('invalid_request', 'email id is not valid', 400);
    }
    const res = await this.mail.getEmails([emailId]);
    const email = res.emails.find((e) => e.id === emailId) ?? res.emails[0];
    if (!email) throw new AgentError('not_found', 'Email not found', 404);
    const messages = buildEmailSummaryMessages(email, { maxBodyChars: this.agent.maxBodyChars, maxChars: this.agent.maxToolResultChars });
    let turn;
    try {
      turn = await this.provider.chat(messages, [], { timeoutMs: this.agent.timeLimitMs });
    } catch (err) {
      if (err instanceof AgentProviderError) throw new AgentError('model_error', 'The AI provider request failed', 502);
      throw new AgentError('model_error', 'The AI provider request failed', 502);
    }
    const summary = (turn.content ?? '').trim();
    if (summary.length === 0) throw new AgentError('model_error', 'The AI provider returned an empty summary', 502);
    return { emailId: email.id, subject: email.subject, summary };
  }

  async draftReply(
    emailId: string,
    instructions?: string | null,
  ): Promise<
    | { pending: false; emailId: string; draft: Record<string, unknown> }
    | { pending: true; emailId: string; pendingAction: PendingActionView }
  > {
    if (typeof emailId !== 'string' || emailId.trim().length === 0 || emailId.length > 256) {
      throw new AgentError('invalid_request', 'email id is not valid', 400);
    }
    let note: string | undefined;
    if (instructions !== undefined && instructions !== null) {
      if (typeof instructions !== 'string') throw new AgentError('invalid_request', 'instructions must be a string', 400);
      if (instructions.length > 2000) throw new AgentError('invalid_request', 'instructions are too long (max 2000 characters)', 400);
      if (instructions.trim().length > 0) note = instructions.trim();
    }
    const res = await this.mail.getEmails([emailId]);
    const email = res.emails.find((e) => e.id === emailId) ?? res.emails[0];
    if (!email) throw new AgentError('not_found', 'Email not found', 404);
    const messages = buildDraftReplyMessages(email, note, { maxBodyChars: this.agent.maxBodyChars, maxChars: this.agent.maxToolResultChars });
    let turn;
    try {
      turn = await this.provider.chat(messages, [], { timeoutMs: this.agent.timeLimitMs });
    } catch {
      throw new AgentError('model_error', 'The AI provider request failed', 502);
    }
    const body = (turn.content ?? '').trim();
    if (body.length === 0) throw new AgentError('model_error', 'The AI provider returned an empty draft', 502);
    const result = await this.callTool(
      'create_draft_reply',
      { email_id: emailId, body },
      {
        approved: false,
        conversationId: null,
        userContext: { userMessages: [note ? `Draft a reply to this email: ${note}` : 'Draft a reply to this email'] },
      },
    );
    if (result.isError) throw new AgentError('draft_failed', result.errorMessage ?? 'The draft could not be created', 502);
    if (result.pendingAction) {
      const row = this.store.getPendingAction(result.pendingAction.id);
      if (row) return { pending: true, emailId, pendingAction: pendingActionView(row) };
      throw new AgentError('draft_failed', 'The draft is waiting for approval', 409);
    }
    const data = (result.data ?? {}) as Record<string, unknown>;
    return {
      pending: false,
      emailId,
      draft: {
        draft_id: data.draft_id ?? null,
        thread_id: data.thread_id ?? null,
        mailbox: data.mailbox ?? 'Drafts',
        to: data.to ?? [],
        subject: data.subject ?? null,
        in_reply_to: data.in_reply_to ?? [],
        references: data.references ?? [],
        audit_id: data.audit_id ?? result.auditId ?? null,
        note: data.note ?? 'Saved to Drafts only; nothing was sent.',
      },
    };
  }

  // ---- undo-send window ----

  private auditStateForSend(row: SendRow, status: string, extra: Record<string, unknown> = {}): AuditState {
    return {
      send_id: row.id,
      kind: row.kind,
      to: row.payload.to,
      cc: row.payload.cc ?? [],
      bcc: row.payload.bcc ?? [],
      subject: row.payload.subject,
      send_at: row.sendAt,
      status,
      release_at: iso(row.releaseAt),
      ...extra,
    };
  }

  /**
   * Queue a message the mailbox owner wrote in the inbox. It goes through the same held-send
   * table, undo window, durability and send-later handling as the agent's sends; undoSeconds
   * overrides agent.undoSendSeconds for this one message.
   */
  async enqueueOwnerSend(input: {
    kind: string;
    emailId: string | null;
    payload: SendPayload;
    sendAt?: string | null;
    undoSeconds?: number;
  }): Promise<{ send: SendRow; mode: 'held' | 'scheduled' | 'sent' }> {
    return this.enqueueSend({
      toolName: 'inbox_send',
      kind: input.kind,
      conversationId: null,
      emailId: input.emailId,
      payload: input.payload,
      sendAt: input.sendAt ?? null,
      ...(input.undoSeconds !== undefined ? { undoSeconds: input.undoSeconds } : {}),
    });
  }

  /**
   * Queue a forward or reply of an approved workflow. The worker passes only recipients the
   * owner typed into the workflow; the message goes through the same held-send table, undo
   * window and audit as every other send, and can be cancelled until it is released.
   */
  async enqueueWorkflowSend(input: {
    workflowId: number;
    emailId: string;
    kind: 'forward' | 'reply';
    payload: SendPayload;
  }): Promise<{ send: SendRow; mode: 'held' | 'scheduled' | 'sent' }> {
    return this.enqueueSend({
      toolName: 'workflow_send',
      kind: `workflow-${input.kind}`,
      conversationId: null,
      emailId: input.emailId,
      payload: input.payload,
      sendAt: null,
    });
  }

  /** Sends with a send-later time that have not gone out yet (held locally or held by the server). */
  listScheduledSends(): SendRow[] {
    const now = this.now();
    return this.store.listSendsWithSendAt().filter((r) => {
      if (r.status === 'held' || r.status === 'scheduled') return true;
      const at = Date.parse(r.sendAt ?? '');
      return r.status === 'sent' && r.submissionId !== null && !Number.isNaN(at) && at > now;
    });
  }

  /**
   * Cancel a send-later message. A locally held one is cancelled like any held send; one the
   * server holds (FUTURERELEASE) is cancelled with EmailSubmission undoStatus "canceled".
   */
  async cancelScheduledSend(sendId: string): Promise<{ send: SendRow }> {
    const row = this.store.getSend(sendId);
    if (!row) throw new AgentError('not_found', 'Send not found', 404);
    if (row.status !== 'sent' || row.sendAt === null || row.submissionId === null) return this.cancelSendInternal(sendId);
    const now = this.now();
    const at = Date.parse(row.sendAt);
    if (Number.isNaN(at) || at <= now) throw new AgentError('already_sent', 'This message was already sent and cannot be cancelled', 409);
    if (typeof this.mail.cancelSubmission !== 'function') throw new AgentError('not_cancellable', 'This mail server cannot cancel a scheduled send', 409);
    try {
      await this.mail.cancelSubmission(row.submissionId, row.emailId);
    } catch (err) {
      throw new AgentError('not_cancellable', `The mail server refused to cancel the send: ${errText(err).slice(0, 200)}`, 409);
    }
    this.store.updateSend(sendId, { status: 'cancelled', cancelledAt: now });
    if (row.auditId !== null) {
      this.store.updateAuditNewState(row.auditId, this.auditStateForSend(row, 'cancelled', { cancelled_at: iso(now) }));
    }
    return { send: this.store.getSend(sendId) ?? row };
  }

  /** Called after each send is submitted to the server (or fails). Returns an unsubscribe function. */
  onSendFinished(listener: (row: SendRow) => void): () => void {
    this.sendListeners.add(listener);
    return () => this.sendListeners.delete(listener);
  }

  private notifySend(id: string): void {
    if (this.sendListeners.size === 0) return;
    const row = this.store.getSend(id);
    if (!row) return;
    for (const l of this.sendListeners) {
      try {
        l(row);
      } catch {
        /* a listener must not break sending */
      }
    }
  }

  private async enqueueSend(input: {
    toolName: string;
    kind: string;
    conversationId: string | null;
    emailId: string | null;
    payload: SendPayload;
    sendAt?: string | null;
    undoSeconds?: number;
  }): Promise<{ send: SendRow; mode: 'held' | 'scheduled' | 'sent' }> {
    const now = this.now();
    let sendAtIso: string | null = null;
    if (input.sendAt !== undefined && input.sendAt !== null && input.sendAt !== '') {
      const ts = Date.parse(input.sendAt);
      if (Number.isNaN(ts) || ts <= now) throw new ToolError('send_at must be a valid ISO 8601 time in the future');
      sendAtIso = new Date(ts).toISOString();
    }
    const windowMs = Math.max(0, input.undoSeconds ?? this.agent.undoSendSeconds) * 1000;
    const releaseAt = now + windowMs;
    const id = randomUUID();
    const baseAudit = {
      send_id: id,
      kind: input.kind,
      to: input.payload.to,
      cc: input.payload.cc ?? [],
      bcc: input.payload.bcc ?? [],
      subject: input.payload.subject,
      send_at: sendAtIso,
      status: 'held',
      release_at: iso(releaseAt),
    };
    const auditId = this.store.insertAudit({
      actionId: null,
      toolName: input.toolName,
      emailId: input.emailId,
      previousState: null,
      newState: baseAudit,
      undoable: false,
      createdAt: now,
    });
    let row = this.store.insertSend({
      id,
      conversationId: input.conversationId,
      toolName: input.toolName,
      kind: input.kind,
      payload: input.payload,
      status: 'held',
      createdAt: now,
      releaseAt,
      sendAt: sendAtIso,
      auditId,
    });
    if (releaseAt <= now) {
      // Undo window disabled: release (or schedule) right away.
      await this.flushDueSends();
      row = this.store.getSend(id) ?? row;
      const mode = row.status === 'sent' ? 'sent' : row.status === 'scheduled' ? 'scheduled' : 'held';
      return { send: row, mode };
    }
    this.scheduleSendTimer(id, releaseAt - now);
    return { send: row, mode: 'held' };
  }

  private scheduleSendTimer(sendId: string, delayMs: number): void {
    if (!this.timersEnabled || this.closed) return;
    const existing = this.sendTimers.get(sendId);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, Math.min(delayMs, 2_000_000_000));
    const timer = setTimeout(() => {
      this.sendTimers.delete(sendId);
      void this.flushDueSends().catch(() => undefined);
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.sendTimers.set(sendId, timer);
  }

  private clearSendTimer(sendId: string): void {
    const t = this.sendTimers.get(sendId);
    if (t) {
      clearTimeout(t);
      this.sendTimers.delete(sendId);
    }
  }

  private resumeUnsentSends(): void {
    for (const row of this.store.listUnsentSends()) {
      // A local "scheduled" row releases at its sendAt; a held row at its releaseAt.
      const releaseAt = row.sendAt !== null && row.releaseAt <= this.now() ? Math.max(row.releaseAt, Date.parse(row.sendAt) || row.releaseAt) : row.releaseAt;
      this.scheduleSendTimer(row.id, releaseAt - this.now());
    }
  }

  private async submitSendRow(row: SendRow, sendAt: string | null): Promise<void> {
    try {
      const res = await this.mail.submitEmail({
        to: row.payload.to,
        ...(row.payload.cc && row.payload.cc.length > 0 ? { cc: row.payload.cc } : {}),
        ...(row.payload.bcc && row.payload.bcc.length > 0 ? { bcc: row.payload.bcc } : {}),
        subject: row.payload.subject,
        textBody: row.payload.textBody,
        ...(row.payload.inReplyTo && row.payload.inReplyTo.length > 0 ? { inReplyTo: row.payload.inReplyTo } : {}),
        ...(row.payload.references && row.payload.references.length > 0 ? { references: row.payload.references } : {}),
        ...(row.payload.from ? { from: row.payload.from } : {}),
        ...(row.payload.htmlBody ? { htmlBody: row.payload.htmlBody } : {}),
        ...(row.payload.attachments && row.payload.attachments.length > 0 ? { attachments: row.payload.attachments } : {}),
        ...(row.payload.messageId ? { messageId: row.payload.messageId } : {}),
        ...(row.payload.requestReceipt ? { requestReceipt: true } : {}),
        ...(sendAt !== null ? { sendAt } : {}),
      });
      const sentAt = this.now();
      this.store.updateSend(row.id, {
        status: 'sent',
        sentAt,
        submissionId: res.submissionId,
        emailId: res.emailId,
        error: null,
      });
      if (row.auditId !== null) {
        this.store.updateAuditNewState(row.auditId, this.auditStateForSend(row, 'sent', {
          submission_id: res.submissionId,
          submitted_email_id: res.emailId,
          sent_at: iso(sentAt),
        }));
      }
    } catch (err) {
      const message = errText(err).slice(0, 500);
      this.store.updateSend(row.id, { status: 'failed', error: message });
      if (row.auditId !== null) {
        this.store.updateAuditNewState(row.auditId, this.auditStateForSend(row, 'failed', { error: message }));
      }
    }
    this.notifySend(row.id);
  }

  /** Release every held/scheduled send whose release time has come. Safe to call at any time. */
  async flushDueSends(): Promise<void> {
    if (this.flushing) {
      await this.flushing;
      return;
    }
    this.flushing = this.doFlushDueSends().finally(() => {
      this.flushing = null;
    });
    await this.flushing;
  }

  private async doFlushDueSends(): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    const due = this.store.listDueSends(now);
    if (due.length === 0) return;
    let capsFutureRelease = false;
    let capsMaxDelay: number | null = null;
    let capsChecked = false;
    for (const row of due) {
      this.clearSendTimer(row.id);
      if (row.sendAt !== null) {
        const sendAtMs = Date.parse(row.sendAt);
        if (!Number.isNaN(sendAtMs) && sendAtMs > now) {
          if (!capsChecked) {
            capsChecked = true;
            try {
              const caps = await this.mail.capabilities();
              capsFutureRelease = caps.futureRelease;
              capsMaxDelay = typeof caps.maxDelayedSend === 'number' ? caps.maxDelayedSend : null;
            } catch {
              capsFutureRelease = false;
            }
          }
          // RFC 8621 maxDelayedSend: 0 means no delayed send at all; otherwise the server only
          // holds a message for that many seconds, so a later send stays with us.
          const fitsServer = capsMaxDelay === null || (capsMaxDelay > 0 && (sendAtMs - now) / 1000 <= capsMaxDelay);
          if (capsFutureRelease && fitsServer) {
            await this.submitSendRow(row, row.sendAt);
            continue;
          }
          // No server-side FUTURERELEASE: keep it locally until send_at.
          this.store.updateSend(row.id, { status: 'scheduled', releaseAt: sendAtMs });
          if (row.auditId !== null) {
            this.store.updateAuditNewState(row.auditId, this.auditStateForSend({ ...row, releaseAt: sendAtMs }, 'scheduled'));
          }
          this.scheduleSendTimer(row.id, sendAtMs - now);
          continue;
        }
      }
      await this.submitSendRow(row, null);
    }
  }

  private async cancelSendInternal(sendId: string): Promise<{ send: SendRow }> {
    const row = this.store.getSend(sendId);
    if (!row) throw new AgentError('not_found', 'Send not found', 404);
    const now = this.now();
    if (row.status === 'cancelled') throw new AgentError('already_cancelled', 'This send was already cancelled', 409);
    if (row.status === 'sent') throw new AgentError('already_sent', 'This message was already sent and cannot be cancelled', 409);
    if (row.status === 'failed') throw new AgentError('not_cancellable', 'This send failed and cannot be cancelled', 409);
    if (row.status === 'executing') throw new AgentError('not_cancellable', 'This send is being submitted and cannot be cancelled', 409);
    if (row.sendAt !== null) {
      const sendAtMs = Date.parse(row.sendAt);
      if (!Number.isNaN(sendAtMs) && sendAtMs <= now) {
        throw new AgentError('undo_window_closed', 'The scheduled send time has passed; the message can no longer be cancelled', 409);
      }
    } else if (now >= row.releaseAt) {
      throw new AgentError('undo_window_closed', 'The undo window has closed; the message can no longer be cancelled', 409);
    }
    this.clearSendTimer(sendId);
    this.store.updateSend(sendId, { status: 'cancelled', cancelledAt: now });
    if (row.auditId !== null) {
      this.store.updateAuditNewState(row.auditId, this.auditStateForSend(row, 'cancelled', { cancelled_at: iso(now) }));
    }
    const fresh = this.store.getSend(sendId) ?? row;
    return { send: fresh };
  }

  /** Cancel a held or scheduled send (HTTP API / tests). */
  async cancelSend(sendId: string): Promise<{ send: SendRow }> {
    return this.cancelSendInternal(sendId);
  }

  getSend(sendId: string): SendRow {
    const row = this.store.getSend(sendId);
    if (!row) throw new AgentError('not_found', 'Send not found', 404);
    return row;
  }

  close(): void {
    this.closed = true;
    for (const t of this.sendTimers.values()) clearTimeout(t);
    this.sendTimers.clear();
  }
}

export interface CreateRuntimeOptions {
  env?: EnvMap;
  fetchImpl?: typeof fetch;
  agentConfig?: AgentConfig;
  provider?: AgentModelProvider;
  mail?: AgentMailStore;
  storePath?: string;
  now?: () => number;
  allowPrivateUnsubscribeHosts?: boolean;
  timers?: boolean;
  bulwark?: BulwarkTagSync | null;
}

/** The Bulwark tag sync for a config with an enabled bulwark section and basic JMAP auth. */
export function bulwarkFromConfig(config: AppConfig, env: EnvMap, fetchImpl?: typeof fetch): BulwarkTagSync | null {
  const effective = withBulwarkEnv(config, env, (message) => console.warn(`warning: ${message}`));
  const b = effective.bulwark;
  if (!b || !b.enabled || effective.jmap.auth.type !== 'basic') return null;
  const username = b.username || env[effective.jmap.auth.userEnv];
  const password = env[effective.jmap.auth.passEnv];
  if (!username || !password) return null;
  return createBulwarkTagSync({ url: b.url, serverUrl: b.serverUrl, username, password, ...(fetchImpl ? { fetchImpl } : {}) });
}

/** Build the runtime from a parsed AppConfig (used by the API and MCP entry points). */
export function createRuntimeFromConfig(config: AppConfig, opts: CreateRuntimeOptions = {}): AgentRuntime {
  const env = opts.env ?? process.env;
  const effectiveConfig = withBulwarkEnv(config, env, (message) => console.warn(`warning: ${message}`));
  const agent = opts.agentConfig ?? resolveAgentConfig(effectiveConfig as AppConfigWithAgent);
  const mailOpts = opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {};
  const mail = opts.mail ?? createJmapAgentMailStore(effectiveConfig, env, mailOpts);
  const store = new AgentStore(opts.storePath ?? effectiveConfig.worker.dbPath);
  const provider = opts.provider ?? createAgentProvider(agent, env, mailOpts);
  return new AgentRuntime({
    config: effectiveConfig,
    agent,
    mail,
    store,
    provider,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.allowPrivateUnsubscribeHosts !== undefined ? { allowPrivateUnsubscribeHosts: opts.allowPrivateUnsubscribeHosts } : {}),
    ...(opts.timers !== undefined ? { timers: opts.timers } : {}),
    bulwark: opts.bulwark !== undefined ? opts.bulwark : bulwarkFromConfig(effectiveConfig, env, opts.fetchImpl),
  });
}
