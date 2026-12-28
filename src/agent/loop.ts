// The agent loop: OpenAI-compatible chat completions with `tools` / `tool_calls`.
//
// One ask = up to maxSteps model calls within timeLimitMs. Tool arguments from the model
// are parsed strictly (JSON object only) and handed to `callTool`, which validates the
// schema, applies the approval policy and runs the tool. The loop never calls a tool
// directly, so the approval policy cannot be bypassed by the model.

import { AgentProviderError } from './errors.ts';
import { formatFencedError } from './fence.ts';
import type { AgentChatMessage, AgentModelProvider, AgentToolSpec } from './provider.ts';

export interface LoopPendingAction {
  id: string;
  tool: string;
  summary: string;
  reason: string | null;
  expiresAt: number;
}

export interface ToolCallOutcome {
  /** Already-fenced text handed back to the model as the tool message. */
  content: string;
  /** Email ids this tool call relied on. */
  emailIds?: string[];
  /** Set when the call became a pending action instead of executing. */
  pendingAction?: LoopPendingAction;
  /** True when the call failed (bad arguments, unknown tool, tool error, pending is not an error). */
  isError?: boolean;
}

export type CallToolFn = (name: string, args: Record<string, unknown>) => Promise<ToolCallOutcome>;

export interface RunAgentLoopInput {
  provider: AgentModelProvider;
  messages: AgentChatMessage[];
  tools: AgentToolSpec[];
  callTool: CallToolFn;
  maxSteps: number;
  timeLimitMs: number;
  now: () => number;
}

export type LoopStoppedReason = 'final' | 'max_steps' | 'time_limit';

export interface RunAgentLoopResult {
  answer: string;
  citations: string[];
  pendingActions: LoopPendingAction[];
  /** Number of model calls made. */
  steps: number;
  toolCalls: Array<{ name: string; arguments: string }>;
  stoppedReason: LoopStoppedReason;
}

const CITATION_RE = /\[email:([^\]\s]+)\]/g;

export function parseToolArguments(raw: string): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const text = raw.trim();
  if (text.length === 0) return { ok: true, args: {} };
  if (text.length > 200000) return { ok: false, error: 'arguments are too large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'arguments are not valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'arguments must be a JSON object' };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

export function extractCitations(answer: string, seenEmailIds: Iterable<string>): string[] {
  const seen = new Set(seenEmailIds);
  const cited: string[] = [];
  for (const m of answer.matchAll(CITATION_RE)) {
    const id = m[1].trim();
    if (seen.has(id) && !cited.includes(id)) cited.push(id);
  }
  if (cited.length > 0) return cited;
  // The model relied on tool results without inline citation markers: fall back to the
  // ids actually returned by tools during this loop.
  const out: string[] = [];
  for (const id of seen) {
    if (out.length >= 20) break;
    out.push(id);
  }
  return out;
}

export async function runAgentLoop(input: RunAgentLoopInput): Promise<RunAgentLoopResult> {
  const { provider, tools, callTool, maxSteps, timeLimitMs, now } = input;
  const messages: AgentChatMessage[] = [...input.messages];
  const seenEmailIds: string[] = [];
  const seenSet = new Set<string>();
  const pendingActions: LoopPendingAction[] = [];
  const pendingSet = new Set<string>();
  const toolCalls: Array<{ name: string; arguments: string }> = [];
  const deadline = now() + timeLimitMs;
  let steps = 0;
  let answer = '';
  let stoppedReason: LoopStoppedReason = 'max_steps';

  while (steps < maxSteps) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      stoppedReason = 'time_limit';
      break;
    }
    let turn;
    try {
      turn = await provider.chat(messages, tools, { timeoutMs: Math.max(1, remaining) });
    } catch (err) {
      if (err instanceof AgentProviderError && err.code === 'timeout') {
        stoppedReason = 'time_limit';
        break;
      }
      if (now() >= deadline) {
        stoppedReason = 'time_limit';
        break;
      }
      throw err;
    }
    steps += 1;

    if (turn.toolCalls.length === 0) {
      answer = (turn.content ?? '').trim();
      stoppedReason = 'final';
      break;
    }

    messages.push({
      role: 'assistant',
      content: turn.content ?? null,
      tool_calls: turn.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments && tc.arguments.trim().length > 0 ? tc.arguments : '{}' },
      })),
    });

    for (const tc of turn.toolCalls) {
      toolCalls.push({ name: tc.name, arguments: tc.arguments });
      const parsed = parseToolArguments(tc.arguments);
      if (!parsed.ok) {
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.name,
          content: formatFencedError(`Invalid arguments for tool ${tc.name}: ${parsed.error}. Call it again with a JSON object that matches its schema.`),
        });
        continue;
      }
      // callTool must never throw for expected failures; it converts them to fenced errors.
      const outcome = await callTool(tc.name, parsed.args);
      for (const id of outcome.emailIds ?? []) {
        if (typeof id === 'string' && id.length > 0 && !seenSet.has(id)) {
          seenSet.add(id);
          seenEmailIds.push(id);
        }
      }
      if (outcome.pendingAction && !pendingSet.has(outcome.pendingAction.id)) {
        pendingSet.add(outcome.pendingAction.id);
        pendingActions.push(outcome.pendingAction);
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.name, content: outcome.content });
    }
  }

  if (stoppedReason === 'max_steps' && answer.length === 0) {
    answer = `I stopped after reaching the step limit (${maxSteps}) without finishing. Please ask again or narrow the request.`;
  } else if (stoppedReason === 'time_limit' && answer.length === 0) {
    answer = 'I stopped because the time limit was reached before I could finish. Please ask again or narrow the request.';
  }

  return {
    answer,
    citations: extractCitations(answer, seenEmailIds),
    pendingActions,
    steps,
    toolCalls,
    stoppedReason,
  };
}
