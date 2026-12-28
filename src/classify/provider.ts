// Model provider interface plus the OpenAI-compatible chat completions provider.
//
// The endpoint, model and API key env var all come from config; nothing about a
// particular server or gateway is baked in. Optional allow-lists in config
// (ai.allowedBaseUrls, ai.allowedModelPrefixes) are enforced here and in config parsing.

import { DEFAULT_API_KEY_ENV, normalizeBaseUrl, type AiConfig, type EnvMap } from '../config.ts';
import type { ClassificationEmail } from '../mail/email.ts';
import type { ChatMessage } from './prompt.ts';
import { FakeProvider } from './fake.ts';

export type ProviderTask = 'labels' | 'priority' | 'followup' | 'briefing' | 'summary' | 'draft';

export interface ClassifyRequest {
  /** Which task the messages are for; defaults to "labels". */
  task?: ProviderTask;
  /** The email being judged. For the briefing task it is an empty placeholder; only messages are read. */
  email: ClassificationEmail;
  messages: ChatMessage[];
  allowedLabelIds: string[];
}

export interface ClassifyResponse {
  raw: string;
  model: string;
  provider: string;
}

export interface ClassifierProvider {
  readonly name: string;
  readonly model: string;
  classify(req: ClassifyRequest): Promise<ClassifyResponse>;
}

export class ProviderError extends Error {
  status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

export interface OpenAiProviderOptions {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  allowedBaseUrls?: string[] | null;
  allowedModelPrefixes?: string[] | null;
  timeoutMs?: number;
  temperature?: number;
  maxTokens?: number | null;
  responseFormat?: boolean;
  fetchImpl?: typeof fetch;
}

/** Guard used by config validation, startup and the provider itself. */
export function assertAllowedAiSettings(
  baseUrl: string,
  model: string,
  allowedBaseUrls: string[] | null = null,
  allowedModelPrefixes: string[] | null = null,
): void {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized.length === 0) throw new ProviderError('AI base URL is required');
  if (model.trim().length === 0 || /[\s\x00-\x1f]/.test(model)) throw new ProviderError(`AI model "${model}" is not valid`);
  if (allowedBaseUrls !== null && allowedBaseUrls.length > 0) {
    const allowed = allowedBaseUrls.map(normalizeBaseUrl);
    if (!allowed.includes(normalized)) {
      throw new ProviderError(`AI base URL "${normalized}" is not allowed by ai.allowedBaseUrls`);
    }
  }
  if (allowedModelPrefixes !== null && allowedModelPrefixes.length > 0) {
    const ok = allowedModelPrefixes.some((p) => model.startsWith(p) && model.length > p.length);
    if (!ok) throw new ProviderError(`AI model "${model}" is not allowed by ai.allowedModelPrefixes`);
  }
}

/** Any OpenAI-compatible chat completions endpoint (Ollama, vLLM, a gateway, a hosted API). */
export class OpenAiProvider implements ClassifierProvider {
  readonly name = 'openai-compatible';
  readonly model: string;
  private readonly baseUrl: string;
  // A true private field so the key is never serialized (JSON.stringify) or enumerable.
  #apiKey: string | null;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly maxTokens: number | null;
  private readonly responseFormat: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: OpenAiProviderOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl ?? '');
    this.model = opts.model ?? '';
    assertAllowedAiSettings(this.baseUrl, this.model, opts.allowedBaseUrls ?? null, opts.allowedModelPrefixes ?? null);
    this.#apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 60000;
    this.temperature = opts.temperature ?? 0;
    this.maxTokens = opts.maxTokens ?? null;
    this.responseFormat = opts.responseFormat ?? true;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async classify(req: ClassifyRequest): Promise<ClassifyResponse> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
    const body: Record<string, unknown> = {
      model: this.model,
      messages: req.messages,
      temperature: this.temperature,
    };
    if (this.maxTokens !== null) body.max_tokens = this.maxTokens;
    if (this.responseFormat) body.response_format = { type: 'json_object' };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const reason = e.name === 'TimeoutError' || e.name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : `network error: ${e.message}`;
      throw new ProviderError(`AI request failed: ${reason}`);
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new ProviderError(`AI request failed: HTTP ${res.status}`, res.status);
    }
    let data: any;
    try {
      data = await res.json();
    } catch {
      throw new ProviderError('AI response is not JSON', res.status);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new ProviderError('AI response has no message content', res.status);
    }
    return { raw: content, model: this.model, provider: this.name };
  }
}

/** Build the provider selected by config. Throws ProviderError (never containing a secret). */
export function createProvider(config: AiConfig, env: EnvMap): ClassifierProvider {
  if (config.provider === 'fake') {
    return new FakeProvider({
      rules: config.fake?.rules ?? [],
      priorityRules: config.fake?.priorityRules ?? [],
      followUpRules: config.fake?.followUpRules ?? [],
      briefing: config.fake?.briefing,
      model: config.model || 'fake-model',
    });
  }
  assertAllowedAiSettings(config.baseUrl, config.model, config.allowedBaseUrls, config.allowedModelPrefixes);
  let apiKey: string | null = null;
  if (config.apiKeyEnv !== null) {
    const raw = env[config.apiKeyEnv];
    apiKey = typeof raw === 'string' && raw.length > 0 ? raw : null;
    if (!apiKey) {
      throw new ProviderError(`Environment variable ${config.apiKeyEnv} is not set`);
    }
  }
  return new OpenAiProvider({
    baseUrl: config.baseUrl,
    model: config.model,
    apiKey,
    allowedBaseUrls: config.allowedBaseUrls,
    allowedModelPrefixes: config.allowedModelPrefixes,
    timeoutMs: config.timeoutMs,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    responseFormat: config.responseFormat,
  });
}

export { DEFAULT_API_KEY_ENV };
