// Agent configuration (the "agent" section of the config file).
//
// The agent falls back to the existing "ai" section for the things it shares with the
// classifier (provider, baseUrl, model, apiKeyEnv, allowedBaseUrls, allowedModelPrefixes,
// timeoutMs, temperature, maxTokens, maxBodyChars). Everything else has safe defaults.
//
// This module is self-contained so the parent can wire it into src/config.ts with:
//
//   const agent = parseAgentConfig(raw.agent, ai, { needsReplyLabel: briefing.needsReplyLabel });
//   ...
//   return { ..., agent };
//
// without touching any other file.

import { ConfigError } from '../config-error.ts';
import {
  DEFAULT_FAKE_MODEL,
  normalizeBaseUrl,
  type AiConfig,
  type AppConfig,
  type EnvMap,
} from '../config.ts';
import { ALL_TOOL_NAMES, ALWAYS_APPROVAL_TOOLS, type ToolCategory } from './tool-names.ts';

export type AgentProviderKind = 'openai-compatible' | 'fake';

export const AGENT_DEFAULT_MAX_STEPS = 16;
export const AGENT_DEFAULT_TIME_LIMIT_MS = 180000;
export const AGENT_DEFAULT_PENDING_TTL_MS = 600000;
export const AGENT_DEFAULT_MAX_EMAILS_PER_TOOL_CALL = 20;
export const AGENT_DEFAULT_MAX_TOOL_RESULT_CHARS = 16000;
export const AGENT_DEFAULT_MAX_BODY_CHARS = 4000;
export const AGENT_DEFAULT_AUTO_APPROVE = ['read-only'] as const;
export const AGENT_APPROVAL_GROUPS = ['read-only', 'drafts', 'mutating', 'send', 'destructive', 'all'] as const;
export const AGENT_DEFAULT_UNDO_SEND_SECONDS = 10;
export const AGENT_DEFAULT_MAX_BULK_EMAILS = 500;

export interface AgentConfig {
  provider: AgentProviderKind;
  baseUrl: string;
  model: string;
  /** Env var name holding the model API key, or null for no Authorization header. */
  apiKeyEnv: string | null;
  allowedBaseUrls: string[] | null;
  allowedModelPrefixes: string[] | null;
  timeoutMs: number;
  temperature: number;
  maxTokens: number | null;
  /** Maximum model calls (tool rounds) in one ask loop. */
  maxSteps: number;
  /** Wall-clock budget for one ask loop. */
  timeLimitMs: number;
  /**
   * Auto-approve groups or tool names that run even when the user did not directly ask for
   * them ("read-only", "drafts", "mutating", "send", "destructive", "all", or a tool name).
   * Read-only tools and cancel_send always run. Everything else runs immediately only when
   * the user's own message asks for it (hard-checked); otherwise it becomes a pending
   * action. Default: ["read-only"].
   */
  autoApprove: string[];
  /**
   * Tool names that always need explicit approval of a pending action, on top of the
   * built-in policy and regardless of autoApprove or a user request.
   */
  requireApprovalFor: string[];
  /**
   * Undo-send window in seconds. Sent messages are held locally for this long and can be
   * cancelled (POST /v1/sends/:id/cancel, MCP cancel_send). 0 = send immediately.
   */
  undoSendSeconds: number;
  /** Maximum emails one bulk_apply call may touch. */
  maxBulkEmails: number;
  /** How long a pending action waits for a decision before it expires. */
  pendingTtlMs: number;
  /** Upper bound on emails returned by one search/list tool call. */
  maxEmailsPerToolCall: number;
  /** Upper bound on the fenced tool result handed back to the model. */
  maxToolResultChars: number;
  /** Upper bound on an email body included in a tool result or prompt. */
  maxBodyChars: number;
  /** Label id (without keyword prefix) used by find_needs_reply. */
  needsReplyLabel: string;
}

export class AgentConfigError extends ConfigError {}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LABEL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function intInRange(errors: string[], where: string, v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    errors.push(`${where} must be an integer between ${min} and ${max}`);
    return undefined;
  }
  return v;
}

function validateBaseUrl(errors: string[], where: string, v: unknown): string | undefined {
  if (typeof v !== 'string' || v.trim().length === 0) {
    errors.push(`${where} must be a non-empty URL string`);
    return undefined;
  }
  let u: URL | null = null;
  try {
    u = new URL(v);
  } catch {
    errors.push(`${where} must be a valid URL`);
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    errors.push(`${where} must use http or https`);
    return undefined;
  }
  if (u.username || u.password) {
    errors.push(`${where} must not contain credentials; use ${where.replace(/\.baseUrl$/, '')}.apiKeyEnv instead`);
    return undefined;
  }
  return normalizeBaseUrl(v);
}

function parseAllowedBaseUrls(errors: string[], where: string, v: unknown): string[] | null {
  if (v === null) return null;
  if (!Array.isArray(v)) {
    errors.push(`${where} must be an array of URLs (or null)`);
    return null;
  }
  if (v.length === 0) {
    errors.push(`${where} must not be empty when set (use null to allow any base URL)`);
    return null;
  }
  const list: string[] = [];
  v.forEach((entry, i) => {
    const w = `${where}[${i}]`;
    if (typeof entry !== 'string') {
      errors.push(`${w} must be a string`);
      return;
    }
    let u: URL;
    try {
      u = new URL(entry);
    } catch {
      errors.push(`${w} must be a valid URL`);
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      errors.push(`${w} must use http or https`);
      return;
    }
    if (u.username || u.password) {
      errors.push(`${w} must not contain credentials`);
      return;
    }
    list.push(normalizeBaseUrl(entry));
  });
  return list;
}

function parseAllowedModelPrefixes(errors: string[], where: string, v: unknown): string[] | null {
  if (v === null) return null;
  if (!Array.isArray(v)) {
    errors.push(`${where} must be an array of strings (or null)`);
    return null;
  }
  if (v.length === 0) {
    errors.push(`${where} must not be empty when set (use null to allow any model)`);
    return null;
  }
  const list: string[] = [];
  v.forEach((entry, i) => {
    if (typeof entry !== 'string' || entry.length === 0 || /[\s\x00-\x1f]/.test(entry)) {
      errors.push(`${where}[${i}] must be a non-empty string without whitespace or control characters`);
      return;
    }
    list.push(entry);
  });
  return list;
}

function parseAutoApprove(errors: string[], where: string, v: unknown): string[] | undefined {
  if (!Array.isArray(v)) {
    errors.push(`${where} must be an array`);
    return undefined;
  }
  const allowed = new Set<string>([...AGENT_APPROVAL_GROUPS, ...ALL_TOOL_NAMES]);
  const out: string[] = [];
  v.forEach((entry, i) => {
    if (typeof entry !== 'string' || !allowed.has(entry)) {
      errors.push(
        `${where}[${i}] must be one of "read-only", "drafts", "mutating", "send", "destructive", "all", or an agent tool name`,
      );
      return;
    }
    if (!out.includes(entry)) out.push(entry);
  });
  return out;
}

export interface ParseAgentConfigOptions {
  /** Label id for find_needs_reply (default "needs-reply"). */
  needsReplyLabel?: string;
}

function fallbackFromAi(ai: AiConfig, opts: ParseAgentConfigOptions): AgentConfig {
  const provider: AgentProviderKind = ai.provider === 'fake' ? 'fake' : 'openai-compatible';
  return {
    provider,
    baseUrl: ai.baseUrl,
    model: ai.model || (provider === 'fake' ? DEFAULT_FAKE_MODEL : ''),
    apiKeyEnv: ai.apiKeyEnv,
    allowedBaseUrls: ai.allowedBaseUrls,
    allowedModelPrefixes: ai.allowedModelPrefixes,
    timeoutMs: ai.timeoutMs,
    temperature: ai.temperature,
    maxTokens: ai.maxTokens,
    maxSteps: AGENT_DEFAULT_MAX_STEPS,
    timeLimitMs: AGENT_DEFAULT_TIME_LIMIT_MS,
    autoApprove: [...AGENT_DEFAULT_AUTO_APPROVE],
    requireApprovalFor: [],
    undoSendSeconds: AGENT_DEFAULT_UNDO_SEND_SECONDS,
    maxBulkEmails: AGENT_DEFAULT_MAX_BULK_EMAILS,
    pendingTtlMs: AGENT_DEFAULT_PENDING_TTL_MS,
    maxEmailsPerToolCall: AGENT_DEFAULT_MAX_EMAILS_PER_TOOL_CALL,
    maxToolResultChars: AGENT_DEFAULT_MAX_TOOL_RESULT_CHARS,
    maxBodyChars: ai.maxBodyChars || AGENT_DEFAULT_MAX_BODY_CHARS,
    needsReplyLabel: opts.needsReplyLabel ?? 'needs-reply',
  };
}

/**
 * Validate the raw `agent` config section, falling back to `ai` for shared fields.
 * Throws AgentConfigError (a ConfigError) listing every problem when invalid.
 */
export function parseAgentConfig(raw: unknown, ai: AiConfig, opts: ParseAgentConfigOptions = {}): AgentConfig {
  const base = fallbackFromAi(ai, opts);
  const errors: string[] = [];
  if (raw === undefined || raw === null) {
    if (base.provider !== 'fake') validateResolved(errors, base);
    if (errors.length > 0) throw new AgentConfigError(errors);
    return base;
  }
  if (!isObj(raw)) {
    throw new AgentConfigError(['agent must be an object']);
  }

  const known = [
    'provider',
    'baseUrl',
    'model',
    'apiKeyEnv',
    'allowedBaseUrls',
    'allowedModelPrefixes',
    'timeoutMs',
    'temperature',
    'maxTokens',
    'maxSteps',
    'timeLimitMs',
    'autoApprove',
    'requireApprovalFor',
    'undoSendSeconds',
    'maxBulkEmails',
    'pendingTtlMs',
    'maxEmailsPerToolCall',
    'maxToolResultChars',
    'maxBodyChars',
    'needsReplyLabel',
  ];
  for (const k of Object.keys(raw)) {
    if (!known.includes(k)) {
      // Unknown keys are ignored (the parent's config parser reports warnings).
    }
  }

  let provider: AgentProviderKind = base.provider;
  if (raw.provider !== undefined) {
    if (raw.provider === 'openai-compatible' || raw.provider === 'fake') provider = raw.provider;
    else errors.push('agent.provider must be "openai-compatible" or "fake" (tests only)');
  }

  // When the agent provider is resolved, shared fields fall back to the ai section unless
  // the ai section is itself the fake test provider (then openai-compatible needs its own).
  const aiIsFake = ai.provider === 'fake';
  const shared = aiIsFake && provider !== 'fake' ? null : ai;

  let baseUrl = base.baseUrl;
  if (raw.baseUrl !== undefined) {
    const parsed = validateBaseUrl(errors, 'agent.baseUrl', raw.baseUrl);
    if (parsed !== undefined) baseUrl = parsed;
  } else if (shared === null) {
    baseUrl = '';
  }

  let model = base.model;
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || raw.model.trim().length === 0 || /[\s\x00-\x1f]/.test(raw.model)) {
      errors.push('agent.model must be a non-empty string without whitespace or control characters');
    } else {
      model = raw.model;
    }
  } else if (shared === null) {
    model = provider === 'fake' ? DEFAULT_FAKE_MODEL : '';
  }

  let apiKeyEnv: string | null = shared === null ? null : base.apiKeyEnv;
  if (raw.apiKeyEnv === null) apiKeyEnv = null;
  else if (raw.apiKeyEnv !== undefined) {
    if (typeof raw.apiKeyEnv !== 'string' || !ENV_NAME_RE.test(raw.apiKeyEnv)) {
      errors.push('agent.apiKeyEnv must be an environment variable name (letters, digits, underscore) or null');
    } else {
      apiKeyEnv = raw.apiKeyEnv;
    }
  }

  let allowedBaseUrls: string[] | null = shared === null ? null : base.allowedBaseUrls;
  if (raw.allowedBaseUrls !== undefined) allowedBaseUrls = parseAllowedBaseUrls(errors, 'agent.allowedBaseUrls', raw.allowedBaseUrls);

  let allowedModelPrefixes: string[] | null = shared === null ? null : base.allowedModelPrefixes;
  if (raw.allowedModelPrefixes !== undefined) {
    allowedModelPrefixes = parseAllowedModelPrefixes(errors, 'agent.allowedModelPrefixes', raw.allowedModelPrefixes);
  }

  let timeoutMs = shared === null ? ai.timeoutMs : base.timeoutMs;
  if (raw.timeoutMs !== undefined) {
    const v = intInRange(errors, 'agent.timeoutMs', raw.timeoutMs, 50, 600000);
    if (v !== undefined) timeoutMs = v;
  }

  let temperature = shared === null ? ai.temperature : base.temperature;
  if (raw.temperature !== undefined) {
    if (typeof raw.temperature !== 'number' || !Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2) {
      errors.push('agent.temperature must be a number between 0 and 2');
    } else temperature = raw.temperature;
  }

  let maxTokens: number | null = shared === null ? null : base.maxTokens;
  if (raw.maxTokens === null) maxTokens = null;
  else if (raw.maxTokens !== undefined) {
    const v = intInRange(errors, 'agent.maxTokens', raw.maxTokens, 1, 200000);
    if (v !== undefined) maxTokens = v;
  }

  let maxSteps = base.maxSteps;
  if (raw.maxSteps !== undefined) {
    const v = intInRange(errors, 'agent.maxSteps', raw.maxSteps, 1, 50);
    if (v !== undefined) maxSteps = v;
  }

  let timeLimitMs = base.timeLimitMs;
  if (raw.timeLimitMs !== undefined) {
    const v = intInRange(errors, 'agent.timeLimitMs', raw.timeLimitMs, 100, 600000);
    if (v !== undefined) timeLimitMs = v;
  }

  let autoApprove = base.autoApprove;
  if (raw.autoApprove !== undefined) {
    const v = parseAutoApprove(errors, 'agent.autoApprove', raw.autoApprove);
    if (v !== undefined) autoApprove = v;
  }

  let requireApprovalFor = base.requireApprovalFor;
  if (raw.requireApprovalFor !== undefined) {
    if (!Array.isArray(raw.requireApprovalFor)) {
      errors.push('agent.requireApprovalFor must be an array of tool names');
    } else {
      const out: string[] = [];
      raw.requireApprovalFor.forEach((entry, i) => {
        if (typeof entry !== 'string' || !(ALL_TOOL_NAMES as readonly string[]).includes(entry)) {
          errors.push(`agent.requireApprovalFor[${i}] must be an agent tool name`);
          return;
        }
        if (!out.includes(entry)) out.push(entry);
      });
      requireApprovalFor = out;
    }
  }

  let undoSendSeconds = base.undoSendSeconds;
  if (raw.undoSendSeconds !== undefined) {
    const v = intInRange(errors, 'agent.undoSendSeconds', raw.undoSendSeconds, 0, 600);
    if (v !== undefined) undoSendSeconds = v;
  }

  let maxBulkEmails = base.maxBulkEmails;
  if (raw.maxBulkEmails !== undefined) {
    const v = intInRange(errors, 'agent.maxBulkEmails', raw.maxBulkEmails, 1, 5000);
    if (v !== undefined) maxBulkEmails = v;
  }

  let pendingTtlMs = base.pendingTtlMs;
  if (raw.pendingTtlMs !== undefined) {
    const v = intInRange(errors, 'agent.pendingTtlMs', raw.pendingTtlMs, 1000, 7 * 24 * 60 * 60 * 1000);
    if (v !== undefined) pendingTtlMs = v;
  }

  let maxEmailsPerToolCall = base.maxEmailsPerToolCall;
  if (raw.maxEmailsPerToolCall !== undefined) {
    const v = intInRange(errors, 'agent.maxEmailsPerToolCall', raw.maxEmailsPerToolCall, 1, 100);
    if (v !== undefined) maxEmailsPerToolCall = v;
  }

  let maxToolResultChars = base.maxToolResultChars;
  if (raw.maxToolResultChars !== undefined) {
    const v = intInRange(errors, 'agent.maxToolResultChars', raw.maxToolResultChars, 500, 400000);
    if (v !== undefined) maxToolResultChars = v;
  }

  let maxBodyChars = shared === null ? ai.maxBodyChars || AGENT_DEFAULT_MAX_BODY_CHARS : base.maxBodyChars;
  if (raw.maxBodyChars !== undefined) {
    const v = intInRange(errors, 'agent.maxBodyChars', raw.maxBodyChars, 100, 200000);
    if (v !== undefined) maxBodyChars = v;
  }

  let needsReplyLabel = base.needsReplyLabel;
  if (raw.needsReplyLabel !== undefined) {
    if (typeof raw.needsReplyLabel !== 'string' || !LABEL_ID_RE.test(raw.needsReplyLabel)) {
      errors.push('agent.needsReplyLabel must be a label id (lowercase letters, digits and hyphens)');
    } else needsReplyLabel = raw.needsReplyLabel;
  }

  const resolved: AgentConfig = {
    provider,
    baseUrl: normalizeBaseUrl(baseUrl),
    model: model || (provider === 'fake' ? DEFAULT_FAKE_MODEL : ''),
    apiKeyEnv,
    allowedBaseUrls,
    allowedModelPrefixes,
    timeoutMs,
    temperature,
    maxTokens,
    maxSteps,
    timeLimitMs,
    autoApprove,
    requireApprovalFor,
    undoSendSeconds,
    maxBulkEmails,
    pendingTtlMs,
    maxEmailsPerToolCall,
    maxToolResultChars,
    maxBodyChars,
    needsReplyLabel,
  };
  if (provider !== 'fake') validateResolved(errors, resolved);
  if (errors.length > 0) throw new AgentConfigError(errors);
  return resolved;
}

function validateResolved(errors: string[], cfg: AgentConfig): void {
  if (!cfg.baseUrl) {
    errors.push('agent.baseUrl is required when the agent provider is "openai-compatible"');
  } else {
    try {
      const u = new URL(cfg.baseUrl);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') errors.push('agent.baseUrl must use http or https');
      if (u.username || u.password) errors.push('agent.baseUrl must not contain credentials');
    } catch {
      errors.push('agent.baseUrl must be a valid URL');
    }
  }
  if (!cfg.model || /[\s\x00-\x1f]/.test(cfg.model)) errors.push('agent.model is required when the agent provider is "openai-compatible"');
  if (cfg.allowedBaseUrls !== null && cfg.baseUrl && !cfg.allowedBaseUrls.includes(normalizeBaseUrl(cfg.baseUrl))) {
    errors.push('agent.baseUrl is not allowed by agent.allowedBaseUrls');
  }
  if (cfg.allowedModelPrefixes !== null && cfg.model && !cfg.allowedModelPrefixes.some((p) => cfg.model.startsWith(p) && cfg.model.length > p.length)) {
    errors.push('agent.model does not start with any prefix in agent.allowedModelPrefixes');
  }
  if (cfg.maxTokens !== null && cfg.maxTokens < 1) errors.push('agent.maxTokens must be positive');
}

/**
 * Detection helper: is this object an already-parsed AgentConfig (as stored by config.ts)
 * rather than a raw JSON section?
 */
export function isParsedAgentConfig(v: unknown): v is AgentConfig {
  return (
    isObj(v) &&
    typeof v.provider === 'string' &&
    Array.isArray(v.autoApprove) &&
    typeof v.maxSteps === 'number' &&
    Array.isArray(v.requireApprovalFor) &&
    typeof v.undoSendSeconds === 'number' &&
    typeof v.pendingTtlMs === 'number' &&
    typeof v.maxEmailsPerToolCall === 'number' &&
    typeof v.timeLimitMs === 'number'
  );
}

export type AppConfigWithAgent = AppConfig & { agent?: AgentConfig | Record<string, unknown> };

/**
 * Resolve the agent config from an AppConfig. If the config parser already attached a
 * parsed `agent` object, use it (validating the resolved settings); otherwise fall back to
 * the `ai` section and defaults.
 */
export function resolveAgentConfig(app: AppConfigWithAgent, opts: ParseAgentConfigOptions = {}): AgentConfig {
  const mergedOpts: ParseAgentConfigOptions = {
    needsReplyLabel: opts.needsReplyLabel ?? app.briefing?.needsReplyLabel ?? 'needs-reply',
  };
  if (isParsedAgentConfig(app.agent)) {
    const errors: string[] = [];
    if (app.agent.provider !== 'fake') validateResolved(errors, app.agent);
    if (errors.length > 0) throw new AgentConfigError(errors);
    return app.agent;
  }
  return parseAgentConfig(app.agent, app.ai, mergedOpts);
}

/** Is this tool covered by the autoApprove list (runs even without a user directive)? */
export function isToolAutoApproved(agent: AgentConfig, toolName: string, category: ToolCategory): boolean {
  const list = agent.autoApprove;
  if (list.includes('all')) return true;
  if (list.includes(toolName)) return true;
  if (category === 'read') return list.includes('read-only');
  if (category === 'reversible') return list.includes('mutating');
  if (category === 'draft') return list.includes('drafts');
  if (category === 'send') return list.includes('send');
  if (category === 'destructive') return list.includes('destructive');
  return false;
}

/** Tools in ALWAYS_APPROVAL_TOOLS or listed in agent.requireApprovalFor always need approval. */
export function requiresExplicitApproval(agent: AgentConfig, toolName: string): boolean {
  return ALWAYS_APPROVAL_TOOLS.has(toolName) || agent.requireApprovalFor.includes(toolName);
}

/** Env vars the agent needs (names only, never values). */
export function agentRequiredEnvVars(agent: AgentConfig, env: EnvMap): { name: string; purpose: string; required: boolean }[] {
  const vars: { name: string; purpose: string; required: boolean }[] = [];
  if (agent.provider !== 'fake' && agent.apiKeyEnv !== null) {
    vars.push({ name: agent.apiKeyEnv, purpose: 'Agent model API key', required: true });
  }
  void env;
  return vars;
}
