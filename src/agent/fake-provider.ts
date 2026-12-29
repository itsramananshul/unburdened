// Scriptable fake tool-calling model provider for tests. Never touches the network.

import { AgentProviderError } from './errors.ts';
import type {
  AgentAssistantTurn,
  AgentChatMessage,
  AgentChatOptions,
  AgentModelProvider,
  AgentToolCall,
  AgentToolSpec,
} from './provider.ts';

export interface FakeToolCallSpec {
  id?: string;
  name: string;
  /** Arguments as an object (serialized for the model) or raw JSON text (to test bad JSON). */
  arguments?: Record<string, unknown> | string;
}

export type FakeTurnSpec =
  | string
  | {
      content?: string | null;
      toolCalls?: FakeToolCallSpec[];
    };

export interface FakeRespondContext {
  messages: AgentChatMessage[];
  tools: AgentToolSpec[];
  /** 0-based index of this chat() call. */
  callIndex: number;
}

export type FakeResponder = (ctx: FakeRespondContext) => FakeTurnSpec | Promise<FakeTurnSpec>;

export interface FakeAgentProviderOptions {
  model?: string;
  /** Scripted turns returned in order. When exhausted the provider falls back to `respond` or an error. */
  turns?: FakeTurnSpec[];
  respond?: FakeResponder;
  /** Artificial delay before each response (used to test time limits). */
  delayMs?: number;
}

export interface FakeProviderRequest {
  messages: AgentChatMessage[];
  tools: AgentToolSpec[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
    void reject;
  });
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class FakeAgentProvider implements AgentModelProvider {
  readonly name = 'fake';
  readonly model: string;
  readonly requests: FakeProviderRequest[] = [];
  /** Remaining scripted turns (mutated as calls are made); inspectable by tests. */
  turns: FakeTurnSpec[];
  respond: FakeResponder | null;
  delayMs: number;
  /** What transcribe() returns; each call is recorded in `transcriptions`. */
  transcript = 'This is a fake transcript.';
  readonly transcriptions: Array<{ bytes: number; mimeType: string; model: string }> = [];

  constructor(opts: FakeAgentProviderOptions = {}) {
    this.model = opts.model ?? 'fake-model';
    this.turns = [...(opts.turns ?? [])];
    this.respond = opts.respond ?? null;
    this.delayMs = opts.delayMs ?? 0;
  }

  get callCount(): number {
    return this.requests.length;
  }

  private materialize(spec: FakeTurnSpec, callIndex: number): AgentAssistantTurn {
    if (typeof spec === 'string') return { content: spec, toolCalls: [], model: this.model };
    const calls: AgentToolCall[] = (spec.toolCalls ?? []).map((c, i) => {
      let args: string;
      if (typeof c.arguments === 'string') args = c.arguments;
      else args = JSON.stringify(c.arguments ?? {});
      return { id: c.id ?? `call_${callIndex + 1}_${i + 1}`, name: c.name, arguments: args };
    });
    return { content: spec.content ?? null, toolCalls: calls, model: this.model };
  }

  async chat(messages: AgentChatMessage[], tools: AgentToolSpec[], opts: AgentChatOptions = {}): Promise<AgentAssistantTurn> {
    const callIndex = this.requests.length;
    this.requests.push({ messages: clone(messages), tools: clone(tools) });

    if (this.delayMs > 0) {
      const limit = opts.timeoutMs;
      if (limit !== undefined && limit > 0 && limit < this.delayMs) {
        await sleep(limit);
        throw new AgentProviderError(`AI request timed out after ${limit}ms`, { code: 'timeout' });
      }
      await sleep(this.delayMs);
    }
    if (opts.signal?.aborted) throw new AgentProviderError('AI request aborted', { code: 'timeout' });

    let spec: FakeTurnSpec | undefined;
    if (this.turns.length > 0) {
      spec = this.turns.shift();
    } else if (this.respond) {
      spec = await this.respond({ messages: clone(messages), tools: clone(tools), callIndex });
    }
    if (spec === undefined) {
      if (this.respond || this.requests.length === 1) {
        // Nothing scripted and no responder: plain default answer for direct helper calls.
        return { content: 'Done.', toolCalls: [], model: this.model };
      }
      throw new AgentProviderError('Fake provider has no more scripted turns', { code: 'invalid' });
    }
    return this.materialize(spec, callIndex);
  }

  async transcribe(audio: Uint8Array, mimeType: string, model: string): Promise<string> {
    this.transcriptions.push({ bytes: audio.length, mimeType, model });
    return this.transcript;
  }
}

/** Convenience builders for tests. */
export function textTurn(content: string): FakeTurnSpec {
  return { content };
}

export function toolCallTurn(...calls: FakeToolCallSpec[]): FakeTurnSpec {
  return { content: null, toolCalls: calls };
}
