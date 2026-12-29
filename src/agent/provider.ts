// Model provider for the agent loop: OpenAI-compatible chat completions with tools.
//
// Mirrors src/classify/provider.ts: the same baseUrl/model/apiKeyEnv settings and the same
// allow-list guard, a private API key that never appears in errors, a request timeout, and
// a fake provider for tests.

import { normalizeBaseUrl, type EnvMap } from '../config.ts';
import { assertAllowedAiSettings } from '../classify/provider.ts';
import type { AgentConfig } from './config.ts';
import { AgentProviderError } from './errors.ts';
import { FakeAgentProvider } from './fake-provider.ts';

export interface AgentToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AgentToolCall {
  id: string;
  name: string;
  /** Raw JSON text of the arguments (exactly as the model produced it). */
  arguments: string;
}

export interface AgentAssistantTurn {
  content: string | null;
  toolCalls: AgentToolCall[];
  model?: string;
}

export interface AgentToolCallMessage {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface AgentChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** Assistant messages that requested tools. */
  tool_calls?: AgentToolCallMessage[];
  /** Tool result messages: the id of the call being answered. */
  tool_call_id?: string;
  /** Tool result messages: the tool name. */
  name?: string;
}

export interface AgentChatOptions {
  /** Per-call timeout cap; the provider uses the smaller of this and its configured timeout. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentModelProvider {
  readonly name: string;
  readonly model: string;
  chat(messages: AgentChatMessage[], tools: AgentToolSpec[], opts?: AgentChatOptions): Promise<AgentAssistantTurn>;
  /**
   * Speech to text through the same endpoint's OpenAI-compatible /audio/transcriptions, with
   * `model` (e.g. "whisper-1"). Optional: only offered when the owner sets a transcription model.
   */
  transcribe?(audio: Uint8Array, mimeType: string, model: string, opts?: AgentChatOptions): Promise<string>;
}

export interface OpenAiAgentProviderOptions {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  allowedBaseUrls?: string[] | null;
  allowedModelPrefixes?: string[] | null;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number | null;
  fetchImpl?: typeof fetch;
}

function normalizeToolCalls(raw: unknown): AgentToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: AgentToolCall[] = [];
  raw.forEach((entry, i) => {
    if (typeof entry !== 'object' || entry === null) return;
    const e = entry as Record<string, any>;
    const fn = e.function ?? {};
    const name = typeof fn.name === 'string' ? fn.name : typeof e.name === 'string' ? e.name : '';
    let args = '';
    if (typeof fn.arguments === 'string') args = fn.arguments;
    else if (fn.arguments !== undefined && fn.arguments !== null) {
      try {
        args = JSON.stringify(fn.arguments);
      } catch {
        args = '';
      }
    }
    const id = typeof e.id === 'string' && e.id.length > 0 ? e.id : `call_${i + 1}`;
    out.push({ id, name, arguments: args });
  });
  return out;
}

/** Any OpenAI-compatible chat completions endpoint that supports `tools` / `tool_calls`. */
export class OpenAiAgentProvider implements AgentModelProvider {
  readonly name = 'openai-compatible';
  readonly model: string;
  private readonly baseUrl: string;
  // A true private field so the key is never serialized (JSON.stringify) or enumerable.
  #apiKey: string | null;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number | null;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAiAgentProviderOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl ?? '');
    this.model = opts.model ?? '';
    assertAllowedAiSettings(this.baseUrl, this.model, opts.allowedBaseUrls ?? null, opts.allowedModelPrefixes ?? null);
    this.#apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.temperature = opts.temperature ?? 0;
    this.maxTokens = opts.maxTokens ?? null;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async chat(messages: AgentChatMessage[], tools: AgentToolSpec[], opts: AgentChatOptions = {}): Promise<AgentAssistantTurn> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    const body: Record<string, unknown> = {
      model: this.model,
      messages,
      temperature: this.temperature,
      stream: false,
    };
    if (tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    if (this.maxTokens !== null) body.max_tokens = this.maxTokens;

    const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? Math.min(this.timeoutMs, opts.timeoutMs) : this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      const e = err as Error;
      if (e?.name === 'TimeoutError' || timeoutSignal.aborted || opts.signal?.aborted || e?.name === 'AbortError') {
        throw new AgentProviderError(`AI request timed out after ${timeoutMs}ms`, { code: 'timeout' });
      }
      throw new AgentProviderError('AI request failed: network error', { code: 'network' });
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new AgentProviderError(`AI request failed: HTTP ${res.status}`, { status: res.status, code: 'http' });
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new AgentProviderError('AI response is not JSON', { status: res.status, code: 'invalid' });
    }
    const message = data?.choices?.[0]?.message;
    if (typeof message !== 'object' || message === null) {
      throw new AgentProviderError('AI response has no message', { status: res.status, code: 'invalid' });
    }
    const content = typeof message.content === 'string' ? message.content : null;
    const toolCalls = normalizeToolCalls(message.tool_calls);
    if (content === null && toolCalls.length === 0) {
      throw new AgentProviderError('AI response has neither content nor tool calls', { status: res.status, code: 'invalid' });
    }
    return { content, toolCalls, model: typeof data?.model === 'string' ? data.model : this.model };
  }

  async transcribe(audio: Uint8Array, mimeType: string, model: string, opts: AgentChatOptions = {}): Promise<string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') || mimeType.includes('m4a') ? 'm4a' : mimeType.includes('wav') ? 'wav' : mimeType.includes('mpeg') ? 'mp3' : 'webm';
    const form = new FormData();
    form.append('file', new Blob([audio], { type: mimeType }), `voice.${ext}`);
    form.append('model', model);
    form.append('response_format', 'json');
    const timeoutMs = opts.timeoutMs !== undefined && opts.timeoutMs > 0 ? Math.min(this.timeoutMs, opts.timeoutMs) : this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/audio/transcriptions`, { method: 'POST', headers, body: form, signal: timeoutSignal });
    } catch (err) {
      const e = err as Error;
      if (e?.name === 'TimeoutError' || timeoutSignal.aborted || e?.name === 'AbortError') {
        throw new AgentProviderError(`Transcription timed out after ${timeoutMs}ms`, { code: 'timeout' });
      }
      throw new AgentProviderError('Transcription failed: network error', { code: 'network' });
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new AgentProviderError(`Transcription failed: HTTP ${res.status}`, { status: res.status, code: 'http' });
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new AgentProviderError('Transcription response is not JSON', { status: res.status, code: 'invalid' });
    }
    if (typeof data?.text !== 'string') throw new AgentProviderError('Transcription response has no text', { status: res.status, code: 'invalid' });
    return data.text;
  }
}

/** Build the agent model provider selected by config. Throws without ever including secret values. */
export function createAgentProvider(agent: AgentConfig, env: EnvMap, opts: { fetchImpl?: typeof fetch } = {}): AgentModelProvider {
  if (agent.provider === 'fake') {
    return new FakeAgentProvider({ model: agent.model || 'fake-model' });
  }
  assertAllowedAiSettings(agent.baseUrl, agent.model, agent.allowedBaseUrls, agent.allowedModelPrefixes);
  let apiKey: string | null = null;
  if (agent.apiKeyEnv !== null) {
    const raw = env[agent.apiKeyEnv];
    apiKey = typeof raw === 'string' && raw.length > 0 ? raw : null;
    if (!apiKey) {
      throw new AgentProviderError(`Environment variable ${agent.apiKeyEnv} is not set`, { code: 'invalid' });
    }
  }
  return new OpenAiAgentProvider({
    baseUrl: agent.baseUrl,
    model: agent.model,
    apiKey,
    allowedBaseUrls: agent.allowedBaseUrls,
    allowedModelPrefixes: agent.allowedModelPrefixes,
    timeoutMs: agent.timeoutMs,
    temperature: agent.temperature,
    maxTokens: agent.maxTokens,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
}
