// Configuration loading and validation.
//
// Configuration files are JSON and never contain secrets: only the *names* of
// environment variables that hold secrets live here.

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { AgentConfigError, parseAgentConfig, type AgentConfig } from './agent/config.ts';
import { parseApiConfig, type ApiConfig } from './api/config.ts';
import { parseMcpConfig, type McpConfig } from './mcp/config.ts';
import { parseDashboardConfig, type DashboardConfig } from './dashboard/config.ts';
import { parseInboxConfig, type InboxConfig } from './inbox/config.ts';
import { ConfigError } from './config-error.ts';

export const DEFAULT_API_KEY_ENV = 'UNBURDENED_API_KEY';
export const DEFAULT_FAKE_MODEL = 'fake-model';
export const KEYWORD_MAX_LENGTH = 128;
export const BULWARK_URL_ENV = 'UNBURDENED_BULWARK_URL';
export const BULWARK_USERNAME_ENV = 'UNBURDENED_BULWARK_USERNAME';
export const BULWARK_SERVER_URL_ENV = 'UNBURDENED_BULWARK_SERVER_URL';

export type EnvMap = Record<string, string | undefined>;

export { ConfigError };

export interface JmapAuthBasic {
  type: 'basic';
  userEnv: string;
  passEnv: string;
}
export interface JmapAuthBearer {
  type: 'bearer';
  tokenEnv: string;
}
export type JmapAuthConfig = JmapAuthBasic | JmapAuthBearer;

export interface JmapConfig {
  baseUrl: string;
  auth: JmapAuthConfig;
  accountId: string | null;
  requestTimeoutMs: number;
  reconcileIntervalMs: number;
  reconnectMinMs: number;
  reconnectMaxMs: number;
}

export type ImapAuthConfig =
  | { type: 'basic'; userEnv: string; passEnv: string }
  | { type: 'bearer'; userEnv: string; tokenEnv: string };

export interface ImapConfig {
  host: string;
  /** Null uses the default for the security mode (993 for tls, 143 otherwise). */
  port: number | null;
  security: 'tls' | 'starttls' | 'none';
  auth: ImapAuthConfig;
  /** SQLite file for the IMAP backend's local index. */
  indexPath: string;
  pollIntervalMs: number;
}

export interface FakeRuleConfig {
  when?: { from?: string; subject?: string; body?: string };
  labels: { label: string; confidence: number; reason?: string }[];
}

export interface FakePriorityRuleConfig {
  when?: { from?: string; subject?: string; body?: string };
  priority: 'important' | 'other';
  confidence: number;
  reason?: string;
}

export interface FakeFollowUpRuleConfig {
  when?: { from?: string; subject?: string; body?: string };
  asks: boolean;
  confidence: number;
  reason?: string;
}

export interface FakeConfig {
  rules: FakeRuleConfig[];
  priorityRules: FakePriorityRuleConfig[];
  followUpRules: FakeFollowUpRuleConfig[];
  briefing: string;
}

export interface AiConfig {
  /** "openai-compatible" talks to any OpenAI-compatible chat completions endpoint; "fake" is for tests. */
  provider: 'openai-compatible' | 'fake';
  baseUrl: string;
  model: string;
  /** Name of the env var holding the API key, or null to send no Authorization header (e.g. local Ollama). */
  apiKeyEnv: string | null;
  /** Optional allow-list; when set, only these base URLs (after trimming a trailing slash) are accepted. */
  allowedBaseUrls: string[] | null;
  /** Optional allow-list; when set, the model must start with one of these prefixes. */
  allowedModelPrefixes: string[] | null;
  promptVersion: string;
  timeoutMs: number;
  temperature: number;
  maxTokens: number | null;
  responseFormat: boolean;
  maxBodyChars: number;
  fake: FakeConfig | null;
}

export type StringMatcher =
  | string
  | { contains: string }
  | { equals: string }
  | { regex: string; flags?: string };

export interface RuleMatchConfig {
  from?: StringMatcher;
  to?: StringMatcher;
  subject?: StringMatcher;
  listId?: StringMatcher;
  /** Only allowed for priority and follow-up rules, never for label rules. */
  body?: StringMatcher;
  header?: { name: string; value: StringMatcher }[];
}

export interface RuleConfig {
  id: string;
  labels: string[];
  match: RuleMatchConfig;
  note?: string;
}

export interface LabelNodeConfig {
  id: string;
  name?: string;
  description?: string;
  minConfidence?: number;
  children?: LabelNodeConfig[];
}

export interface CrossCuttingConfig {
  id: string;
  name?: string;
  description: string;
  minConfidence?: number;
}

export interface ApplyConfig {
  /** Also put the email into a real mailbox per label. Off by default: keywords are the tags clients show. */
  mirrorMailboxes: boolean;
  /** Root mailbox under which label mailboxes are created, e.g. AI/Career/Interviews. */
  mailboxRoot: string;
}

export interface WorkerConfig {
  /** `serve` also runs the background worker in the same process. Off by default. */
  enabled: boolean;
  dbPath: string;
  maxAttempts: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

export interface BackfillConfig {
  defaultLimit: number | null;
  batchSize: number;
  reportDir: string;
  sampleSize: number;
}

export interface CorrectionsConfig {
  fewShotLimit: number;
}

export type PriorityValue = 'important' | 'other';

export interface PriorityRuleConfig {
  id: string;
  priority: PriorityValue;
  match: RuleMatchConfig;
  reason?: string;
}

export interface PriorityConfig {
  /** Off when the priority section is absent; on by default when the section is present. */
  enabled: boolean;
  minConfidence: number;
  /** Also add important emails to a real mailbox (apply.mailboxRoot + "Important"). Off by default. */
  mailbox: boolean;
  rules: PriorityRuleConfig[];
}

export interface AutoArchiveRuleConfig {
  id: string;
  /** Only an approved rule acts; unapproved rules just log what they would do. */
  approved: boolean;
  labels: string[];
  /** Top-level rule ids from `rules` whose matches trigger archiving. */
  rules: string[];
  note?: string;
}

export interface AutoArchiveConfig {
  enabled: boolean;
  rules: AutoArchiveRuleConfig[];
}

export type SnoozeKind = 'today' | 'tomorrow' | 'this-weekend' | 'next-week' | 'next-month';

export interface SnoozeOptionConfig {
  id: string;
  name: string;
  kind: SnoozeKind;
  /** Local time of day "HH:MM" (24 hour) in the configured timezone. */
  time: string;
  /** For kind "today": wake this many minutes from now when today's time has already passed. */
  afterMinutes: number;
}

export interface SnoozeConfig {
  enabled: boolean;
  parent: string;
  options: SnoozeOptionConfig[];
}

export interface FollowUpRuleConfig {
  id: string;
  asks: boolean;
  match: RuleMatchConfig;
  reason?: string;
}

export interface FollowUpsConfig {
  enabled: boolean;
  businessDays: number;
  minConfidence: number;
  rules: FollowUpRuleConfig[];
}

export interface BriefingConfig {
  enabled: boolean;
  time: string;
  from: string;
  to: string;
  needsReplyLabel: string;
  deadlineLabel: string;
  maxItems: number;
}

export type FilingAction = 'move' | 'copy';

export interface FilingRuleConfig {
  id: string;
  /** Only an approved rule acts; unapproved rules just audit what they would do. */
  approved: boolean;
  /** Target folder path, e.g. ["GitHub"] or ["Projects", "GitHub"]; created if missing. */
  folder: string[];
  /** move: add the folder and leave Inbox. copy: add the folder and stay in Inbox. */
  action: FilingAction;
  labels: string[];
  /** Top-level rule ids from `rules` whose matches trigger filing. */
  rules: string[];
  note?: string;
}

export interface FilingConfig {
  enabled: boolean;
  rules: FilingRuleConfig[];
}

export interface SummariesConfig {
  enabled: boolean;
  /** Longest stored summary, in characters. */
  maxChars: number;
}

export interface RemindersConfig {
  enabled: boolean;
  /** Label id that marks incoming mail as needing a reply. */
  label: string;
  /** Hours without a reply from the owner before the reminder fires. */
  hours: number;
}

export interface AutoDraftsConfig {
  enabled: boolean;
  /** Label id that marks incoming mail as needing a reply. */
  label: string;
  /** From address of the drafts; empty means the JMAP login when it is an email address. */
  from: string;
  /** Optional allowlist of sender addresses or "@domain" suffixes; empty allows every sender. */
  senders: string[];
  /** Optional allowlist of label ids; when set the email must also carry one of them. */
  labels: string[];
}

export interface WebhookConfig {
  enabled: boolean;
  url: string;
  secretEnv: string;
  timeoutMs: number;
}

/** Optional: keep the agent's tags in the Bulwark webmail tag list (needs Bulwark settings sync). */
export interface BulwarkConfig {
  enabled: boolean;
  /** Bulwark's own address, e.g. https://webmail.example.com */
  url: string;
  /** The JMAP server address as Bulwark knows it; defaults to jmap.baseUrl. */
  serverUrl: string;
  /**
   * The login exactly as typed into Bulwark's sign-in page; defaults to the JMAP user.
   * Bulwark files settings under that spelling, capitals included.
   */
  username: string;
}

export interface AppConfig {
  configPath: string;
  /** Holds defaults only when the imap section is used instead. */
  jmap: JmapConfig;
  /** Set when the config uses an IMAP server instead of JMAP. */
  imap: ImapConfig | null;
  ai: AiConfig;
  labels: {
    keywordPrefix: string;
    defaultMinConfidence: number;
    maxLabelsPerEmail: number;
    categories: LabelNodeConfig[];
    crossCutting: CrossCuttingConfig[];
  };
  rules: RuleConfig[];
  apply: ApplyConfig;
  worker: WorkerConfig;
  backfill: BackfillConfig;
  corrections: CorrectionsConfig;
  /** IANA timezone name used for snoozes, follow-up business days and the daily briefing. */
  timezone: string;
  priority: PriorityConfig;
  autoArchive: AutoArchiveConfig;
  snooze: SnoozeConfig;
  followUps: FollowUpsConfig;
  briefing: BriefingConfig;
  filing: FilingConfig;
  summaries: SummariesConfig;
  reminders: RemindersConfig;
  autoDrafts: AutoDraftsConfig;
  webhook: WebhookConfig;
  bulwark: BulwarkConfig;
  agent: AgentConfig;
  api: ApiConfig;
  mcp: McpConfig;
  dashboard: DashboardConfig;
  /** The web inbox in the dashboard. */
  inbox: InboxConfig;
  /** Derived: every configured label, keyed by label id. */
  labelIndex: LabelIndex;
}

export interface LabelDef {
  id: string;
  /** Display name of the last path segment, e.g. "Interviews". */
  name: string;
  description: string;
  keyword: string;
  minConfidence: number;
  kind: 'category' | 'cross-cutting';
  parent: string | null;
  /** Mailbox path including the root, e.g. ["AI", "Career", "Interviews"]. */
  mailboxPath: string[];
}

export interface LabelIndex {
  defs: Map<string, LabelDef>;
  order: string[];
}

export function titleCaseSegment(id: string): string {
  return id
    .split('-')
    .filter((s) => s.length > 0)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join(' ');
}

const ID_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ROOT_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const KEYWORD_PREFIX_RE = /^\$?[A-Za-z0-9][A-Za-z0-9_.:-]*[/:]$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function defaultSnoozeOptions(): SnoozeOptionConfig[] {
  return [
    { id: 'later-today', name: 'Later Today', kind: 'today', time: '17:00', afterMinutes: 60 },
    { id: 'tomorrow', name: 'Tomorrow', kind: 'tomorrow', time: '08:00', afterMinutes: 0 },
    { id: 'this-weekend', name: 'This Weekend', kind: 'this-weekend', time: '09:00', afterMinutes: 0 },
    { id: 'next-week', name: 'Next Week', kind: 'next-week', time: '08:00', afterMinutes: 0 },
    { id: 'next-month', name: 'Next Month', kind: 'next-month', time: '08:00', afterMinutes: 0 },
  ];
}
// Mailbox name restrictions: no path separators or control characters, not dot segments.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export function keywordAllowed(keyword: string): string | null {
  if (keyword.length === 0) return 'keyword is empty';
  if (keyword.length > KEYWORD_MAX_LENGTH) {
    return `keyword is longer than ${KEYWORD_MAX_LENGTH} characters (Stalwart limit)`;
  }
  if (!/^[\x21-\x7e]+$/.test(keyword)) return 'keyword contains whitespace, control or non-ASCII characters';
  return null;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function expectString(errors: string[], where: string, v: unknown): string | undefined {
  if (typeof v !== 'string' || v.trim().length === 0) {
    errors.push(`${where} must be a non-empty string`);
    return undefined;
  }
  return v;
}

function optString(errors: string[], where: string, v: unknown): string | undefined {
  if (v === undefined) return undefined;
  return expectString(errors, where, v);
}

function optNumber(
  errors: string[],
  where: string,
  v: unknown,
  def: number,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    errors.push(`${where} must be a number`);
    return def;
  }
  if (opts.integer && !Number.isInteger(v)) {
    errors.push(`${where} must be an integer`);
    return def;
  }
  if (opts.min !== undefined && v < opts.min) {
    errors.push(`${where} must be >= ${opts.min}`);
    return def;
  }
  if (opts.max !== undefined && v > opts.max) {
    errors.push(`${where} must be <= ${opts.max}`);
    return def;
  }
  return v;
}

function optBool(errors: string[], where: string, v: unknown, def: boolean): boolean {
  if (v === undefined) return def;
  if (typeof v !== 'boolean') {
    errors.push(`${where} must be a boolean`);
    return def;
  }
  return v;
}

function optEnvName(errors: string[], where: string, v: unknown, def: string | undefined): string | undefined {
  if (v === undefined) return def;
  if (typeof v !== 'string' || !ENV_NAME_RE.test(v)) {
    errors.push(`${where} must be an environment variable name (letters, digits, underscore)`);
    return def;
  }
  return v;
}

function resolvePath(baseDir: string, p: string): string {
  return isAbsolute(p) ? p : resolve(baseDir, p);
}

export function normalizeBaseUrl(u: string): string {
  return u.trim().replace(/\/+$/, '');
}

function parseMatcher(errors: string[], where: string, v: unknown): StringMatcher | undefined {
  if (typeof v === 'string') {
    if (v.length === 0) {
      errors.push(`${where} must not be empty`);
      return undefined;
    }
    return v;
  }
  if (!isObj(v)) {
    errors.push(`${where} must be a string, or {"contains": ...}, {"equals": ...} or {"regex": ..., "flags": ...}`);
    return undefined;
  }
  const keys = Object.keys(v);
  const hasRegex = keys.includes('regex');
  const kind = hasRegex ? 'regex' : keys.length === 1 ? keys[0] : '';
  if (kind !== 'regex' && kind !== 'contains' && kind !== 'equals') {
    errors.push(`${where} must have exactly one of "contains", "equals" or "regex"`);
    return undefined;
  }
  const allowedKeys = kind === 'regex' ? ['regex', 'flags'] : [kind];
  const unknown = keys.filter((k) => !allowedKeys.includes(k));
  if (unknown.length > 0) {
    errors.push(`${where} has unknown key(s): ${unknown.join(', ')}`);
    return undefined;
  }
  if (kind === 'contains' || kind === 'equals') {
    const s = expectString(errors, `${where}.${kind}`, v[kind]);
    return s === undefined ? undefined : ({ [kind]: s } as StringMatcher);
  }
  const pattern = expectString(errors, `${where}.regex`, v.regex);
  const flags = optString(errors, `${where}.flags`, v.flags);
  if (flags !== undefined && !/^[imsu]*$/.test(flags)) {
    errors.push(`${where}.flags may only contain i, m, s, u`);
    return undefined;
  }
  if (pattern !== undefined) {
    try {
      new RegExp(pattern, flags ?? 'i');
    } catch (err) {
      errors.push(`${where}.regex does not compile: ${(err as Error).message}`);
      return undefined;
    }
  }
  if (pattern === undefined) return undefined;
  return { regex: pattern, flags: flags ?? 'i' };
}

function parseRuleMatch(errors: string[], where: string, v: unknown, allowBody = false): RuleMatchConfig {
  const out: RuleMatchConfig = {};
  if (v === undefined) {
    errors.push(`${where} is required (at least one matcher)`);
    return out;
  }
  if (!isObj(v)) {
    errors.push(`${where} must be an object`);
    return out;
  }
  const fields = allowBody ? (['from', 'to', 'subject', 'listId', 'body'] as const) : (['from', 'to', 'subject', 'listId'] as const);
  for (const key of Object.keys(v)) {
    if (!['from', 'to', 'subject', 'listId', 'header', ...(allowBody ? ['body'] : [])].includes(key)) {
      errors.push(`${where}.${key} is not a supported matcher (supported: ${fields.join(', ')}, header)`);
    }
  }
  let count = 0;
  for (const field of fields) {
    if (v[field] !== undefined) {
      const m = parseMatcher(errors, `${where}.${field}`, v[field]);
      if (m !== undefined) out[field] = m;
      count++;
    }
  }
  if (v.header !== undefined) {
    const headers = Array.isArray(v.header) ? v.header : [v.header];
    if (headers.length === 0) errors.push(`${where}.header must not be empty`);
    const list: { name: string; value: StringMatcher }[] = [];
    headers.forEach((h, i) => {
      const w = `${where}.header[${i}]`;
      if (!isObj(h)) {
        errors.push(`${w} must be an object with "name" and "value"`);
        return;
      }
      const name = expectString(errors, `${w}.name`, h.name);
      if (name !== undefined && !/^[A-Za-z0-9-]+$/.test(name)) {
        errors.push(`${w}.name must be a header field name (letters, digits, hyphen)`);
        return;
      }
      const value = parseMatcher(errors, `${w}.value`, h.value);
      if (name !== undefined && value !== undefined) {
        list.push({ name, value });
        count++;
      }
    });
    out.header = list;
  }
  if (count === 0 && errors.length === 0) {
    errors.push(`${where} must contain at least one matcher`);
  }
  return out;
}

export interface ParseConfigOptions {
  configPath?: string;
  baseDir?: string;
  /** Environment map for the optional UNBURDENED_BULWARK_* overrides. */
  env?: EnvMap;
}

function checkBulwarkUrl(where: string, value: string): { ok: true; url: string } | { ok: false; error: string } {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { ok: false, error: `${where} must use https or http` };
    if (parsed.username || parsed.password) return { ok: false, error: `${where} must not contain credentials` };
    return { ok: true, url: value.replace(/\/+$/, '') };
  } catch {
    return { ok: false, error: `${where} must be a valid URL` };
  }
}

function envSetting(env: EnvMap, name: string): string | null {
  const v = env[name];
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function bulwarkEnvSignature(env: EnvMap): string | null {
  const values = [envSetting(env, BULWARK_URL_ENV), envSetting(env, BULWARK_SERVER_URL_ENV), envSetting(env, BULWARK_USERNAME_ENV)];
  return values.some((v) => v !== null) ? JSON.stringify(values) : null;
}

function bulwarkFromEnv(base: BulwarkConfig, jmapBaseUrl: string, basicAuth: boolean, env: EnvMap, warn: (message: string) => void): BulwarkConfig {
  const url = envSetting(env, BULWARK_URL_ENV);
  const serverUrl = envSetting(env, BULWARK_SERVER_URL_ENV);
  const username = envSetting(env, BULWARK_USERNAME_ENV);
  if (url === null && serverUrl === null && username === null) return base;
  const out: BulwarkConfig = { ...base };
  if (url !== null) {
    const checked = checkBulwarkUrl(BULWARK_URL_ENV, url);
    if (!checked.ok) warn(`${checked.error}; ignoring the environment override`);
    else if (!basicAuth) warn(`${BULWARK_URL_ENV} needs jmap basic auth: the same login signs in to Bulwark; ignoring the environment override`);
    else {
      out.enabled = true;
      out.url = checked.url;
    }
  }
  if (serverUrl !== null) {
    const checked = checkBulwarkUrl(BULWARK_SERVER_URL_ENV, serverUrl);
    if (checked.ok) out.serverUrl = checked.url;
    else warn(`${checked.error}; ignoring the environment override`);
  }
  if (username !== null) out.username = username;
  if (out.enabled && !out.serverUrl) out.serverUrl = jmapBaseUrl.replace(/\/+$/, '');
  return out;
}

const BULWARK_ENV_APPLIED = Symbol('bulwarkEnvApplied');

interface ConfigWithWarnings extends AppConfig {
  warnings?: string[];
  [BULWARK_ENV_APPLIED]?: string;
}

/**
 * Apply the optional UNBURDENED_BULWARK_URL, _USERNAME and _SERVER_URL environment variables to a
 * config. A set variable wins over the config file; an invalid URL is warned about and ignored.
 * Returns the same config when none of the variables is set.
 */
export function withBulwarkEnv(config: AppConfig, env: EnvMap, onWarn?: (message: string) => void): AppConfig {
  const signature = bulwarkEnvSignature(env);
  if (signature === null) return config;
  const current = config as ConfigWithWarnings;
  if (current[BULWARK_ENV_APPLIED] === signature) return config;
  const warnings: string[] = [];
  const bulwark = bulwarkFromEnv(config.bulwark, config.jmap.baseUrl, config.jmap.auth.type === 'basic', env, (message) => warnings.push(message));
  const out: ConfigWithWarnings = { ...config, bulwark };
  const allWarnings = [...configWarnings(config), ...warnings];
  if (allWarnings.length > 0) out.warnings = allWarnings;
  Object.defineProperty(out, BULWARK_ENV_APPLIED, { value: signature, enumerable: false });
  for (const w of warnings) onWarn?.(w);
  return out;
}

/** Parse and validate a raw config object. Throws ConfigError listing every problem found. */
export function parseConfig(raw: unknown, opts: ParseConfigOptions = {}): AppConfig {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(raw)) {
    throw new ConfigError(['config must be a JSON object']);
  }
  const configPath = opts.configPath ?? '<inline>';
  const baseDir = opts.baseDir ?? (opts.configPath ? dirname(opts.configPath) : process.cwd());

  const knownTop = [
    'jmap',
    'ai',
    'labels',
    'rules',
    'apply',
    'worker',
    'backfill',
    'corrections',
    'timezone',
    'priority',
    'autoArchive',
    'snooze',
    'followUps',
    'briefing',
    'filing',
    'summaries',
    'reminders',
    'autoDrafts',
    'webhook',
    'bulwark',
    'imap',
    'agent',
    'api',
    'mcp',
    'dashboard',
    'inbox',
    '$schema',
  ];
  for (const k of Object.keys(raw)) {
    if (!knownTop.includes(k)) warnings.push(`unknown top-level key "${k}" ignored`);
  }

  // ---- jmap ----
  let jmap: JmapConfig = {
    baseUrl: '',
    auth: { type: 'basic', userEnv: 'UNBURDENED_JMAP_USER', passEnv: 'UNBURDENED_JMAP_PASS' },
    accountId: null,
    requestTimeoutMs: 20000,
    reconcileIntervalMs: 300000,
    reconnectMinMs: 1000,
    reconnectMaxMs: 30000,
  };
  if (raw.imap !== undefined && raw.jmap !== undefined) {
    errors.push('configure either jmap or imap, not both');
  }
  if (raw.jmap === undefined && raw.imap !== undefined) {
    // IMAP backend: parsed below.
  } else if (!isObj(raw.jmap)) {
    errors.push('jmap is required and must be an object');
  } else {
    const j = raw.jmap;
    for (const k of Object.keys(j)) {
      if (!['baseUrl', 'auth', 'accountId', 'requestTimeoutMs', 'reconcileIntervalMs', 'reconnectMinMs', 'reconnectMaxMs'].includes(k)) {
        warnings.push(`unknown key jmap.${k} ignored`);
      }
    }
    const baseUrl = expectString(errors, 'jmap.baseUrl', j.baseUrl);
    if (baseUrl !== undefined) {
      let u: URL | null = null;
      try {
        u = new URL(baseUrl);
      } catch {
        errors.push('jmap.baseUrl must be a valid URL');
      }
      if (u && u.protocol !== 'http:' && u.protocol !== 'https:') {
        errors.push('jmap.baseUrl must use http or https');
      }
      if (u && (u.username || u.password)) {
        errors.push('jmap.baseUrl must not contain credentials; use jmap.auth env var names instead');
      }
    }
    let auth: JmapAuthConfig | undefined;
    if (!isObj(j.auth)) {
      errors.push('jmap.auth is required and must be an object');
    } else {
      if (j.auth.type === 'basic') {
        const userEnv = optEnvName(errors, 'jmap.auth.userEnv', j.auth.userEnv, 'UNBURDENED_JMAP_USER');
        const passEnv = optEnvName(errors, 'jmap.auth.passEnv', j.auth.passEnv, 'UNBURDENED_JMAP_PASS');
        if (userEnv && passEnv) auth = { type: 'basic', userEnv, passEnv };
      } else if (j.auth.type === 'bearer') {
        const tokenEnv = optEnvName(errors, 'jmap.auth.tokenEnv', j.auth.tokenEnv, 'UNBURDENED_JMAP_TOKEN');
        if (tokenEnv) auth = { type: 'bearer', tokenEnv };
      } else {
        errors.push('jmap.auth.type must be "basic" or "bearer"');
      }
    }
    const accountId = optString(errors, 'jmap.accountId', j.accountId) ?? null;
    const requestTimeoutMs = optNumber(errors, 'jmap.requestTimeoutMs', j.requestTimeoutMs, 20000, { min: 100 });
    const reconcileIntervalMs = optNumber(errors, 'jmap.reconcileIntervalMs', j.reconcileIntervalMs, 300000, { min: 50 });
    const reconnectMinMs = optNumber(errors, 'jmap.reconnectMinMs', j.reconnectMinMs, 1000, { min: 5 });
    const reconnectMaxMs = optNumber(errors, 'jmap.reconnectMaxMs', j.reconnectMaxMs, 30000, { min: 5 });
    if (reconnectMaxMs < reconnectMinMs) errors.push('jmap.reconnectMaxMs must be >= jmap.reconnectMinMs');
    jmap = {
      baseUrl: baseUrl === undefined ? '' : normalizeBaseUrl(baseUrl),
      auth: auth ?? { type: 'basic', userEnv: 'UNBURDENED_JMAP_USER', passEnv: 'UNBURDENED_JMAP_PASS' },
      accountId,
      requestTimeoutMs,
      reconcileIntervalMs,
      reconnectMinMs,
      reconnectMaxMs,
    };
  }

  // ---- imap ----
  const imap = raw.imap === undefined ? null : parseImap(errors, warnings, raw.imap, baseDir);

  // ---- ai ----
  let ai: AiConfig = {
    provider: 'openai-compatible',
    baseUrl: '',
    model: '',
    apiKeyEnv: DEFAULT_API_KEY_ENV,
    allowedBaseUrls: null,
    allowedModelPrefixes: null,
    promptVersion: '1',
    timeoutMs: 60000,
    temperature: 0,
    maxTokens: null,
    responseFormat: true,
    maxBodyChars: 4000,
    fake: null,
  };
  if (raw.ai === undefined) {
    errors.push('ai is required and must be an object (use ai.provider "fake" for tests)');
  } else if (!isObj(raw.ai)) {
    errors.push('ai must be an object');
  } else {
      const a = raw.ai;
      for (const k of Object.keys(a)) {
        if (
          ![
            'provider',
            'baseUrl',
            'model',
            'apiKeyEnv',
            'allowedBaseUrls',
            'allowedModelPrefixes',
            'promptVersion',
            'timeoutMs',
            'temperature',
            'maxTokens',
            'responseFormat',
            'maxBodyChars',
            'fake',
          ].includes(k)
        ) {
          warnings.push(`unknown key ai.${k} ignored`);
        }
      }
      let provider: AiConfig['provider'] = 'openai-compatible';
      if (a.provider !== undefined) {
        if (a.provider === 'openai-compatible' || a.provider === 'fake') provider = a.provider;
        else errors.push('ai.provider must be "openai-compatible" or "fake" (tests only)');
      }
      const needsEndpoint = provider !== 'fake';

      let baseUrl: string | undefined;
      if (a.baseUrl === undefined) {
        if (needsEndpoint) errors.push('ai.baseUrl is required when ai.provider is "openai-compatible"');
      } else {
        baseUrl = expectString(errors, 'ai.baseUrl', a.baseUrl);
        if (baseUrl !== undefined) {
          let u: URL | null = null;
          try {
            u = new URL(baseUrl);
          } catch {
            errors.push('ai.baseUrl must be a valid URL');
          }
          if (u && u.protocol !== 'http:' && u.protocol !== 'https:') errors.push('ai.baseUrl must use http or https');
          if (u && (u.username || u.password)) errors.push('ai.baseUrl must not contain credentials; use ai.apiKeyEnv instead');
        }
      }

      let model: string | undefined;
      if (a.model === undefined) {
        if (needsEndpoint) errors.push('ai.model is required when ai.provider is "openai-compatible"');
      } else {
        model = expectString(errors, 'ai.model', a.model);
        if (model !== undefined && /[\s\x00-\x1f]/.test(model)) {
          errors.push('ai.model must not contain whitespace or control characters');
          model = undefined;
        }
      }

      let apiKeyEnv: string | null = DEFAULT_API_KEY_ENV;
      if (a.apiKeyEnv === null) apiKeyEnv = null;
      else if (a.apiKeyEnv !== undefined) apiKeyEnv = optEnvName(errors, 'ai.apiKeyEnv', a.apiKeyEnv, DEFAULT_API_KEY_ENV) ?? DEFAULT_API_KEY_ENV;

      let allowedBaseUrls: string[] | null = null;
      if (a.allowedBaseUrls !== undefined) {
        if (!Array.isArray(a.allowedBaseUrls)) {
          errors.push('ai.allowedBaseUrls must be an array of URLs');
        } else if (a.allowedBaseUrls.length === 0) {
          errors.push('ai.allowedBaseUrls must not be empty when set (omit it to allow any base URL)');
        } else {
          const list: string[] = [];
          a.allowedBaseUrls.forEach((entry, i) => {
            const w = `ai.allowedBaseUrls[${i}]`;
            const s = expectString(errors, w, entry);
            if (s === undefined) return;
            let u: URL;
            try {
              u = new URL(s);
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
            list.push(normalizeBaseUrl(s));
          });
          if (list.length === a.allowedBaseUrls.length) allowedBaseUrls = list;
        }
      }

      let allowedModelPrefixes: string[] | null = null;
      if (a.allowedModelPrefixes !== undefined) {
        if (!Array.isArray(a.allowedModelPrefixes)) {
          errors.push('ai.allowedModelPrefixes must be an array of strings');
        } else if (a.allowedModelPrefixes.length === 0) {
          errors.push('ai.allowedModelPrefixes must not be empty when set (omit it to allow any model)');
        } else {
          const list: string[] = [];
          a.allowedModelPrefixes.forEach((entry, i) => {
            const w = `ai.allowedModelPrefixes[${i}]`;
            const s = expectString(errors, w, entry);
            if (s === undefined) return;
            if (/[\s\x00-\x1f]/.test(s)) {
              errors.push(`${w} must not contain whitespace or control characters`);
              return;
            }
            list.push(s);
          });
          if (list.length === a.allowedModelPrefixes.length) allowedModelPrefixes = list;
        }
      }

      const promptVersion = optString(errors, 'ai.promptVersion', a.promptVersion) ?? '1';
      const timeoutMs = optNumber(errors, 'ai.timeoutMs', a.timeoutMs, 60000, { min: 50 });
      const temperature = optNumber(errors, 'ai.temperature', a.temperature, 0, { min: 0, max: 2 });
      const maxTokens =
        a.maxTokens === undefined || a.maxTokens === null
          ? null
          : optNumber(errors, 'ai.maxTokens', a.maxTokens, 800, { min: 1, integer: true });
      const responseFormat = optBool(errors, 'ai.responseFormat', a.responseFormat, true);
      const maxBodyChars = optNumber(errors, 'ai.maxBodyChars', a.maxBodyChars, 4000, { min: 100, integer: true });

      let fake: AiConfig['fake'] = null;
      if (provider === 'fake') {
        fake = { rules: [], priorityRules: [], followUpRules: [], briefing: 'Daily summary.' };
        if (a.fake !== undefined) {
          if (!isObj(a.fake)) {
            errors.push('ai.fake must be an object');
          } else {
            if (a.fake.briefing !== undefined) {
              const b = expectString(errors, 'ai.fake.briefing', a.fake.briefing);
              if (b !== undefined) fake.briefing = b;
            }
            if (a.fake.priorityRules !== undefined) {
              if (!Array.isArray(a.fake.priorityRules)) {
                errors.push('ai.fake.priorityRules must be an array');
              } else {
                a.fake.priorityRules.forEach((r, i) => {
                  const w = `ai.fake.priorityRules[${i}]`;
                  if (!isObj(r)) {
                    errors.push(`${w} must be an object`);
                    return;
                  }
                  const when: { from?: string; subject?: string; body?: string } = {};
                  if (r.when !== undefined) {
                    if (!isObj(r.when)) {
                      errors.push(`${w}.when must be an object`);
                    } else {
                      for (const f of ['from', 'subject', 'body'] as const) {
                        const s = optString(errors, `${w}.when.${f}`, r.when[f]);
                        if (s !== undefined) when[f] = s;
                      }
                    }
                  }
                  if (r.priority !== 'important' && r.priority !== 'other') {
                    errors.push(`${w}.priority must be "important" or "other"`);
                    return;
                  }
                  const confidence = r.confidence;
                  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
                    errors.push(`${w}.confidence must be a number between 0 and 1`);
                    return;
                  }
                  const reason = optString(errors, `${w}.reason`, r.reason);
                  fake!.priorityRules.push({ ...(Object.keys(when).length > 0 ? { when } : {}), priority: r.priority, confidence, ...(reason ? { reason } : {}) });
                });
              }
            }
            if (a.fake.followUpRules !== undefined) {
              if (!Array.isArray(a.fake.followUpRules)) {
                errors.push('ai.fake.followUpRules must be an array');
              } else {
                a.fake.followUpRules.forEach((r, i) => {
                  const w = `ai.fake.followUpRules[${i}]`;
                  if (!isObj(r)) {
                    errors.push(`${w} must be an object`);
                    return;
                  }
                  const when: { from?: string; subject?: string; body?: string } = {};
                  if (r.when !== undefined) {
                    if (!isObj(r.when)) {
                      errors.push(`${w}.when must be an object`);
                    } else {
                      for (const f of ['from', 'subject', 'body'] as const) {
                        const s = optString(errors, `${w}.when.${f}`, r.when[f]);
                        if (s !== undefined) when[f] = s;
                      }
                    }
                  }
                  if (typeof r.asks !== 'boolean') {
                    errors.push(`${w}.asks must be a boolean`);
                    return;
                  }
                  const confidence = r.confidence;
                  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
                    errors.push(`${w}.confidence must be a number between 0 and 1`);
                    return;
                  }
                  const reason = optString(errors, `${w}.reason`, r.reason);
                  fake!.followUpRules.push({ ...(Object.keys(when).length > 0 ? { when } : {}), asks: r.asks, confidence, ...(reason ? { reason } : {}) });
                });
              }
            }
            if (a.fake.rules !== undefined) {
              if (!Array.isArray(a.fake.rules)) {
                errors.push('ai.fake.rules must be an array');
              } else {
                a.fake.rules.forEach((r, i) => {
                  const w = `ai.fake.rules[${i}]`;
                  if (!isObj(r)) {
                    errors.push(`${w} must be an object`);
                    return;
                  }
                  const when: { from?: string; subject?: string; body?: string } = {};
                  if (r.when !== undefined) {
                    if (!isObj(r.when)) {
                      errors.push(`${w}.when must be an object`);
                    } else {
                      for (const f of ['from', 'subject', 'body'] as const) {
                        const s = optString(errors, `${w}.when.${f}`, r.when[f]);
                        if (s !== undefined) when[f] = s;
                      }
                    }
                  }
                  if (!Array.isArray(r.labels) || r.labels.length === 0) {
                    errors.push(`${w}.labels must be a non-empty array`);
                    return;
                  }
                  const labels: FakeRuleConfig['labels'] = [];
                  r.labels.forEach((l, li) => {
                    const lw = `${w}.labels[${li}]`;
                    if (!isObj(l)) {
                      errors.push(`${lw} must be an object`);
                      return;
                    }
                    const label = expectString(errors, `${lw}.label`, l.label);
                    const confidence = l.confidence;
                    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
                      errors.push(`${lw}.confidence must be a number between 0 and 1`);
                      return;
                    }
                    const reason = optString(errors, `${lw}.reason`, l.reason);
                    if (label !== undefined) labels.push({ label, confidence, ...(reason ? { reason } : {}) });
                  });
                  fake!.rules.push({ ...(Object.keys(when).length > 0 ? { when } : {}), labels });
                });
              }
            }
          }
        }
      } else if (a.fake !== undefined) {
        warnings.push('ai.fake is only used when ai.provider is "fake"; ignored');
      }

      if (provider !== 'fake') {
        // Optional allow-lists: when set, anything outside them is refused here (check-config
        // and every startup path load config through parseConfig) and again by the provider.
        if (baseUrl !== undefined && allowedBaseUrls !== null && !allowedBaseUrls.includes(normalizeBaseUrl(baseUrl))) {
          errors.push(
            `ai.baseUrl "${normalizeBaseUrl(baseUrl)}" is not allowed by ai.allowedBaseUrls (allowed: ${allowedBaseUrls.join(', ')})`,
          );
        }
        if (model !== undefined && allowedModelPrefixes !== null && !allowedModelPrefixes.some((p) => model.startsWith(p) && model.length > p.length)) {
          errors.push(`ai.model "${model}" does not start with any prefix in ai.allowedModelPrefixes (${allowedModelPrefixes.join(', ')})`);
        }
      }
      ai = {
        provider,
        baseUrl: baseUrl === undefined ? '' : normalizeBaseUrl(baseUrl),
        model: model ?? (provider === 'fake' ? DEFAULT_FAKE_MODEL : ''),
        apiKeyEnv,
        allowedBaseUrls,
        allowedModelPrefixes,
        promptVersion,
        timeoutMs,
        temperature,
        maxTokens,
        responseFormat,
        maxBodyChars,
        fake,
      };
  }

  // ---- labels ----
  const labelsCfg: AppConfig['labels'] = {
    keywordPrefix: '$label:',
    defaultMinConfidence: 0.7,
    maxLabelsPerEmail: 8,
    categories: [],
    crossCutting: [],
  };
  if (!isObj(raw.labels)) {
    errors.push('labels is required and must be an object');
  } else {
    const l = raw.labels;
    for (const k of Object.keys(l)) {
      if (!['keywordPrefix', 'defaultMinConfidence', 'maxLabelsPerEmail', 'categories', 'crossCutting'].includes(k)) {
        warnings.push(`unknown key labels.${k} ignored`);
      }
    }
    if (l.keywordPrefix !== undefined) {
      const p = expectString(errors, 'labels.keywordPrefix', l.keywordPrefix);
      if (p !== undefined) {
        if (!KEYWORD_PREFIX_RE.test(p)) {
          errors.push('labels.keywordPrefix must look like "$label:" or "$ai/" (letters, digits, $, _, ., -, : and a trailing ":" or "/")');
        } else {
          labelsCfg.keywordPrefix = p;
        }
      }
    }
    labelsCfg.defaultMinConfidence = optNumber(errors, 'labels.defaultMinConfidence', l.defaultMinConfidence, 0.7, { min: 0, max: 1 });
    labelsCfg.maxLabelsPerEmail = optNumber(errors, 'labels.maxLabelsPerEmail', l.maxLabelsPerEmail, 8, { min: 1, max: 50, integer: true });

    const topIds = new Set<string>();
    if (!Array.isArray(l.categories) || l.categories.length === 0) {
      errors.push('labels.categories must be a non-empty array');
    } else {
      const parseNode = (node: unknown, where: string, depth: number): LabelNodeConfig | undefined => {
        if (!isObj(node)) {
          errors.push(`${where} must be an object`);
          return undefined;
        }
        for (const k of Object.keys(node)) {
          if (!['id', 'name', 'description', 'minConfidence', 'children'].includes(k)) {
            warnings.push(`unknown key ${where}.${k} ignored`);
          }
        }
        const id = expectString(errors, `${where}.id`, node.id);
        if (id !== undefined && !ID_SEGMENT_RE.test(id)) {
          errors.push(`${where}.id "${id}" must be lowercase letters, digits and single hyphens (e.g. "ci-failures")`);
          return undefined;
        }
        if (id !== undefined) {
          if (depth === 0) {
            if (!ROOT_ID_RE.test(id)) errors.push(`${where}.id "${id}" must start with a lowercase letter`);
          }
          if (depth > 0 && !ROOT_ID_RE.test(id)) errors.push(`${where}.id "${id}" must start with a lowercase letter`);
        }
        const name = optString(errors, `${where}.name`, node.name);
        const description = optString(errors, `${where}.description`, node.description);
        const minConfidence =
          node.minConfidence === undefined
            ? undefined
            : optNumber(errors, `${where}.minConfidence`, node.minConfidence, labelsCfg.defaultMinConfidence, { min: 0, max: 1 });
        let children: LabelNodeConfig[] | undefined;
        if (node.children !== undefined) {
          if (!Array.isArray(node.children)) {
            errors.push(`${where}.children must be an array`);
          } else if (node.children.length > 0) {
            const seen = new Set<string>();
            children = [];
            node.children.forEach((c, i) => {
              const parsed = parseNode(c, `${where}.children[${i}]`, depth + 1);
              if (parsed) {
                if (seen.has(parsed.id)) {
                  errors.push(`${where}.children has duplicate id "${parsed.id}"`);
                } else {
                  seen.add(parsed.id);
                  children.push(parsed);
                }
              }
            });
          }
        }
        if (description === undefined && (!children || children.length === 0)) {
          errors.push(`${where}.description is required for a leaf label`);
        }
        if (id === undefined) return undefined;
        return {
          id,
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(minConfidence !== undefined ? { minConfidence } : {}),
          ...(children !== undefined ? { children } : {}),
        };
      };
      l.categories.forEach((c, i) => {
        const parsed = parseNode(c, `labels.categories[${i}]`, 0);
        if (parsed) {
          if (topIds.has(parsed.id)) errors.push(`labels.categories has duplicate id "${parsed.id}"`);
          else {
            topIds.add(parsed.id);
            labelsCfg.categories.push(parsed);
          }
        }
      });
    }
    if (l.crossCutting !== undefined) {
      if (!Array.isArray(l.crossCutting)) {
        errors.push('labels.crossCutting must be an array');
      } else {
        const seen = new Set<string>();
        l.crossCutting.forEach((c, i) => {
          const w = `labels.crossCutting[${i}]`;
          if (!isObj(c)) {
            errors.push(`${w} must be an object`);
            return;
          }
          const id = expectString(errors, `${w}.id`, c.id);
          if (id !== undefined && !ROOT_ID_RE.test(id)) {
            errors.push(`${w}.id "${id}" must be lowercase letters, digits and hyphens, starting with a letter`);
          }
          const name = optString(errors, `${w}.name`, c.name);
          const description = expectString(errors, `${w}.description`, c.description);
          const minConfidence =
            c.minConfidence === undefined
              ? undefined
              : optNumber(errors, `${w}.minConfidence`, c.minConfidence, labelsCfg.defaultMinConfidence, { min: 0, max: 1 });
          if (id === undefined || description === undefined) return;
          if (topIds.has(id)) {
            errors.push(`${w}.id "${id}" collides with a category id (cross-cutting labels live at the top level too)`);
            return;
          }
          if (seen.has(id)) {
            errors.push(`labels.crossCutting has duplicate id "${id}"`);
            return;
          }
          seen.add(id);
          labelsCfg.crossCutting.push({ id, ...(name !== undefined ? { name } : {}), description, ...(minConfidence !== undefined ? { minConfidence } : {}) });
        });
      }
    }
  }

  // ---- apply ----
  const apply: ApplyConfig = { mirrorMailboxes: false, mailboxRoot: 'AI' };
  if (raw.apply !== undefined) {
    if (!isObj(raw.apply)) {
      errors.push('apply must be an object');
    } else {
      const ap = raw.apply;
      for (const k of Object.keys(ap)) {
        if (!['mirrorMailboxes', 'mailboxRoot'].includes(k)) warnings.push(`unknown key apply.${k} ignored`);
      }
      apply.mirrorMailboxes = optBool(errors, 'apply.mirrorMailboxes', ap.mirrorMailboxes, false);
      if (ap.mailboxRoot !== undefined) {
        const root = expectString(errors, 'apply.mailboxRoot', ap.mailboxRoot);
        if (root !== undefined) {
          if (root === '.' || root === '..' || root.includes('/') || root.includes('\\') || CONTROL_CHARS_RE.test(root) || root !== root.trim()) {
            errors.push('apply.mailboxRoot must be a single mailbox name without slashes');
          } else {
            apply.mailboxRoot = root;
          }
        }
      }
    }
  }

  // ---- rules ----
  const rules: RuleConfig[] = [];
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) {
      errors.push('rules must be an array');
    } else {
      const seen = new Set<string>();
      raw.rules.forEach((r, i) => {
        const w = `rules[${i}]`;
        if (!isObj(r)) {
          errors.push(`${w} must be an object`);
          return;
        }
        for (const k of Object.keys(r)) {
          if (!['id', 'labels', 'match', 'note'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
        }
        const id = expectString(errors, `${w}.id`, r.id);
        if (id !== undefined) {
          if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
          if (seen.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
          seen.add(id);
        }
        let labels: string[] = [];
        if (!Array.isArray(r.labels) || r.labels.length === 0) {
          errors.push(`${w}.labels must be a non-empty array of label ids`);
        } else {
          r.labels.forEach((lab, li) => {
            const s = expectString(errors, `${w}.labels[${li}]`, lab);
            if (s !== undefined) labels.push(s);
          });
        }
        const match = parseRuleMatch(errors, `${w}.match`, r.match);
        const note = optString(errors, `${w}.note`, r.note);
        if (id !== undefined) rules.push({ id, labels, match, ...(note !== undefined ? { note } : {}) });
      });
    }
  }

  // ---- worker / backfill / corrections ----
  let worker: WorkerConfig = { enabled: false, dbPath: resolve(baseDir, 'unburdened.db'), maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 60000 };
  if (raw.worker !== undefined) {
    if (!isObj(raw.worker)) {
      errors.push('worker must be an object');
    } else {
      const wk = raw.worker;
      for (const k of Object.keys(wk)) {
        if (!['enabled', 'dbPath', 'maxAttempts', 'retryBaseMs', 'retryMaxMs'].includes(k)) warnings.push(`unknown key worker.${k} ignored`);
      }
      const enabled = optBool(errors, 'worker.enabled', wk.enabled, false);
      const dbPath = optString(errors, 'worker.dbPath', wk.dbPath) ?? 'unburdened.db';
      const maxAttempts = optNumber(errors, 'worker.maxAttempts', wk.maxAttempts, 3, { min: 1, max: 100, integer: true });
      const retryBaseMs = optNumber(errors, 'worker.retryBaseMs', wk.retryBaseMs, 1000, { min: 1 });
      const retryMaxMs = optNumber(errors, 'worker.retryMaxMs', wk.retryMaxMs, 60000, { min: 1 });
      if (retryMaxMs < retryBaseMs) errors.push('worker.retryMaxMs must be >= worker.retryBaseMs');
      worker = { enabled, dbPath: resolvePath(baseDir, dbPath), maxAttempts, retryBaseMs, retryMaxMs };
    }
  }
  let backfill: BackfillConfig = { defaultLimit: null, batchSize: 20, reportDir: resolve(baseDir, 'reports'), sampleSize: 5 };
  if (raw.backfill !== undefined) {
    if (!isObj(raw.backfill)) {
      errors.push('backfill must be an object');
    } else {
      const b = raw.backfill;
      for (const k of Object.keys(b)) {
        if (!['defaultLimit', 'batchSize', 'reportDir', 'sampleSize'].includes(k)) warnings.push(`unknown key backfill.${k} ignored`);
      }
      const defaultLimit =
        b.defaultLimit === undefined || b.defaultLimit === null ? null : optNumber(errors, 'backfill.defaultLimit', b.defaultLimit, 0, { min: 1, integer: true });
      const batchSize = optNumber(errors, 'backfill.batchSize', b.batchSize, 20, { min: 1, max: 500, integer: true });
      const reportDir = optString(errors, 'backfill.reportDir', b.reportDir) ?? 'reports';
      const sampleSize = optNumber(errors, 'backfill.sampleSize', b.sampleSize, 5, { min: 0, max: 100, integer: true });
      backfill = { defaultLimit, batchSize, reportDir: resolvePath(baseDir, reportDir), sampleSize };
    }
  }
  let corrections: CorrectionsConfig = { fewShotLimit: 8 };
  if (raw.corrections !== undefined) {
    if (!isObj(raw.corrections)) {
      errors.push('corrections must be an object');
    } else {
      const c = raw.corrections;
      for (const k of Object.keys(c)) {
        if (!['fewShotLimit'].includes(k)) warnings.push(`unknown key corrections.${k} ignored`);
      }
      corrections = { fewShotLimit: optNumber(errors, 'corrections.fewShotLimit', c.fewShotLimit, 8, { min: 0, max: 50, integer: true }) };
    }
  }

  // ---- timezone ----
  let timezone = 'UTC';
  if (raw.timezone !== undefined) {
    const tz = expectString(errors, 'timezone', raw.timezone);
    if (tz !== undefined) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
        timezone = tz;
      } catch {
        errors.push('timezone must be a valid IANA timezone name (for example "UTC" or "Europe/London")');
      }
    }
  }

  // ---- priority ----
  const priority: PriorityConfig = { enabled: false, minConfidence: labelsCfg.defaultMinConfidence, mailbox: false, rules: [] };
  if (raw.priority !== undefined) {
    if (!isObj(raw.priority)) {
      errors.push('priority must be an object');
    } else {
      const p = raw.priority;
      for (const k of Object.keys(p)) {
        if (!['enabled', 'minConfidence', 'mailbox', 'rules'].includes(k)) warnings.push(`unknown key priority.${k} ignored`);
      }
      priority.enabled = optBool(errors, 'priority.enabled', p.enabled, true);
      priority.minConfidence = optNumber(errors, 'priority.minConfidence', p.minConfidence, labelsCfg.defaultMinConfidence, { min: 0, max: 1 });
      priority.mailbox = optBool(errors, 'priority.mailbox', p.mailbox, false);
      if (p.rules !== undefined) {
        if (!Array.isArray(p.rules)) {
          errors.push('priority.rules must be an array');
        } else {
          const seen = new Set<string>();
          p.rules.forEach((r, i) => {
            const w = `priority.rules[${i}]`;
            if (!isObj(r)) {
              errors.push(`${w} must be an object`);
              return;
            }
            for (const k of Object.keys(r)) {
              if (!['id', 'priority', 'match', 'reason'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
            }
            const id = expectString(errors, `${w}.id`, r.id);
            if (id !== undefined) {
              if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
              if (seen.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
              seen.add(id);
            }
            if (r.priority !== 'important' && r.priority !== 'other') {
              errors.push(`${w}.priority must be "important" or "other"`);
            }
            const match = parseRuleMatch(errors, `${w}.match`, r.match, true);
            const reason = optString(errors, `${w}.reason`, r.reason);
            if (id !== undefined && (r.priority === 'important' || r.priority === 'other')) {
              priority.rules.push({ id, priority: r.priority, match, ...(reason !== undefined ? { reason } : {}) });
            }
          });
        }
      }
    }
  }

  // ---- autoArchive ----
  const autoArchive: AutoArchiveConfig = { enabled: false, rules: [] };
  if (raw.autoArchive !== undefined) {
    if (!isObj(raw.autoArchive)) {
      errors.push('autoArchive must be an object');
    } else {
      const aa = raw.autoArchive;
      for (const k of Object.keys(aa)) {
        if (!['enabled', 'rules'].includes(k)) warnings.push(`unknown key autoArchive.${k} ignored`);
      }
      autoArchive.enabled = optBool(errors, 'autoArchive.enabled', aa.enabled, true);
      if (!Array.isArray(aa.rules)) {
        errors.push('autoArchive.rules must be an array');
      } else {
        const seen = new Set<string>();
        aa.rules.forEach((r, i) => {
          const w = `autoArchive.rules[${i}]`;
          if (!isObj(r)) {
            errors.push(`${w} must be an object`);
            return;
          }
          for (const k of Object.keys(r)) {
            if (!['id', 'approved', 'labels', 'rules', 'note'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
          }
          const id = expectString(errors, `${w}.id`, r.id);
          if (id !== undefined) {
            if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
            if (seen.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
            seen.add(id);
          }
          const approved = optBool(errors, `${w}.approved`, r.approved, false);
          const labelList: string[] = [];
          if (r.labels !== undefined) {
            if (!Array.isArray(r.labels)) errors.push(`${w}.labels must be an array of label ids`);
            else
              r.labels.forEach((lab, li) => {
                const s = expectString(errors, `${w}.labels[${li}]`, lab);
                if (s !== undefined) labelList.push(s);
              });
          }
          const ruleList: string[] = [];
          if (r.rules !== undefined) {
            if (!Array.isArray(r.rules)) errors.push(`${w}.rules must be an array of rule ids`);
            else
              r.rules.forEach((rid, ri) => {
                const s = expectString(errors, `${w}.rules[${ri}]`, rid);
                if (s !== undefined) ruleList.push(s);
              });
          }
          if (labelList.length === 0 && ruleList.length === 0) {
            errors.push(`${w} must name at least one label or rule`);
          }
          const note = optString(errors, `${w}.note`, r.note);
          if (id !== undefined) {
            autoArchive.rules.push({ id, approved, labels: labelList, rules: ruleList, ...(note !== undefined ? { note } : {}) });
          }
        });
      }
    }
  }

  // ---- snooze ----
  const snooze: SnoozeConfig = { enabled: false, parent: 'Snoozed', options: [] };
  if (raw.snooze !== undefined) {
    if (!isObj(raw.snooze)) {
      errors.push('snooze must be an object');
    } else {
      const s = raw.snooze;
      for (const k of Object.keys(s)) {
        if (!['enabled', 'parent', 'options'].includes(k)) warnings.push(`unknown key snooze.${k} ignored`);
      }
      snooze.enabled = optBool(errors, 'snooze.enabled', s.enabled, true);
      if (s.parent !== undefined) {
        const parent = expectString(errors, 'snooze.parent', s.parent);
        if (parent !== undefined) {
          if (parent === '.' || parent === '..' || parent.includes('/') || parent.includes('\\') || CONTROL_CHARS_RE.test(parent) || parent !== parent.trim()) {
            errors.push('snooze.parent must be a single mailbox name without slashes');
          } else {
            snooze.parent = parent;
          }
        }
      }
      if (s.options === undefined) {
        snooze.options = defaultSnoozeOptions();
      } else if (!Array.isArray(s.options)) {
        errors.push('snooze.options must be an array');
      } else {
        const seenIds = new Set<string>();
        const seenNames = new Set<string>();
        s.options.forEach((o, i) => {
          const w = `snooze.options[${i}]`;
          if (!isObj(o)) {
            errors.push(`${w} must be an object`);
            return;
          }
          for (const k of Object.keys(o)) {
            if (!['id', 'name', 'kind', 'time', 'afterMinutes'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
          }
          const id = expectString(errors, `${w}.id`, o.id);
          if (id !== undefined) {
            if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
            if (seenIds.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
            seenIds.add(id);
          }
          const name = expectString(errors, `${w}.name`, o.name);
          if (name !== undefined) {
            if (name.includes('/') || name.includes('\\') || CONTROL_CHARS_RE.test(name) || name !== name.trim()) {
              errors.push(`${w}.name must be a single mailbox name without slashes`);
            } else if (seenNames.has(name.toLowerCase())) {
              errors.push(`${w}.name "${name}" is duplicated`);
            }
            seenNames.add(name.toLowerCase());
          }
          const kinds: SnoozeKind[] = ['today', 'tomorrow', 'this-weekend', 'next-week', 'next-month'];
          let kind: SnoozeKind | undefined;
          if (typeof o.kind === 'string' && (kinds as string[]).includes(o.kind)) kind = o.kind as SnoozeKind;
          else errors.push(`${w}.kind must be one of ${kinds.join(', ')}`);
          const time = o.time === undefined ? '08:00' : expectString(errors, `${w}.time`, o.time);
          if (time !== undefined && !TIME_RE.test(time)) {
            errors.push(`${w}.time must be "HH:MM" in 24-hour local time`);
          }
          const afterMinutes = optNumber(errors, `${w}.afterMinutes`, o.afterMinutes, kind === 'today' ? 60 : 0, { min: 0, max: 100000, integer: true });
          if (id !== undefined && name !== undefined && kind !== undefined && time !== undefined && TIME_RE.test(time)) {
            snooze.options.push({ id, name, kind, time, afterMinutes });
          }
        });
      }
    }
  }

  // ---- followUps ----
  const followUps: FollowUpsConfig = { enabled: false, businessDays: 3, minConfidence: labelsCfg.defaultMinConfidence, rules: [] };
  if (raw.followUps !== undefined) {
    if (!isObj(raw.followUps)) {
      errors.push('followUps must be an object');
    } else {
      const f = raw.followUps;
      for (const k of Object.keys(f)) {
        if (!['enabled', 'businessDays', 'minConfidence', 'rules'].includes(k)) warnings.push(`unknown key followUps.${k} ignored`);
      }
      followUps.enabled = optBool(errors, 'followUps.enabled', f.enabled, true);
      followUps.businessDays = optNumber(errors, 'followUps.businessDays', f.businessDays, 3, { min: 1, max: 60, integer: true });
      followUps.minConfidence = optNumber(errors, 'followUps.minConfidence', f.minConfidence, labelsCfg.defaultMinConfidence, { min: 0, max: 1 });
      if (f.rules !== undefined) {
        if (!Array.isArray(f.rules)) {
          errors.push('followUps.rules must be an array');
        } else {
          const seen = new Set<string>();
          f.rules.forEach((r, i) => {
            const w = `followUps.rules[${i}]`;
            if (!isObj(r)) {
              errors.push(`${w} must be an object`);
              return;
            }
            for (const k of Object.keys(r)) {
              if (!['id', 'asks', 'match', 'reason'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
            }
            const id = expectString(errors, `${w}.id`, r.id);
            if (id !== undefined) {
              if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
              if (seen.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
              seen.add(id);
            }
            if (typeof r.asks !== 'boolean') errors.push(`${w}.asks must be a boolean`);
            const match = parseRuleMatch(errors, `${w}.match`, r.match, true);
            const reason = optString(errors, `${w}.reason`, r.reason);
            if (id !== undefined && typeof r.asks === 'boolean') {
              followUps.rules.push({ id, asks: r.asks, match, ...(reason !== undefined ? { reason } : {}) });
            }
          });
        }
      }
    }
  }

  // ---- briefing ----
  const briefing: BriefingConfig = {
    enabled: false,
    time: '08:00',
    from: '',
    to: '',
    needsReplyLabel: 'needs-reply',
    deadlineLabel: 'deadline',
    maxItems: 10,
  };
  if (raw.briefing !== undefined) {
    if (!isObj(raw.briefing)) {
      errors.push('briefing must be an object');
    } else {
      const b = raw.briefing;
      for (const k of Object.keys(b)) {
        if (!['enabled', 'time', 'from', 'to', 'needsReplyLabel', 'deadlineLabel', 'maxItems'].includes(k)) {
          warnings.push(`unknown key briefing.${k} ignored`);
        }
      }
      briefing.enabled = optBool(errors, 'briefing.enabled', b.enabled, true);
      if (b.time !== undefined) {
        const t = expectString(errors, 'briefing.time', b.time);
        if (t !== undefined) {
          if (!TIME_RE.test(t)) errors.push('briefing.time must be "HH:MM" in 24-hour local time');
          else briefing.time = t;
        }
      }
      const parseAddress = (where: string, v: unknown): string => {
        const s = expectString(errors, where, v);
        if (s === undefined) return '';
        if (!/^[^\s@<>]+@[^\s@<>]+$/.test(s)) {
          errors.push(`${where} must be an email address`);
          return '';
        }
        return s;
      };
      if (briefing.enabled || b.from !== undefined) briefing.from = parseAddress('briefing.from', b.from);
      if (briefing.enabled || b.to !== undefined) briefing.to = parseAddress('briefing.to', b.to);
      briefing.needsReplyLabel = optString(errors, 'briefing.needsReplyLabel', b.needsReplyLabel) ?? 'needs-reply';
      briefing.deadlineLabel = optString(errors, 'briefing.deadlineLabel', b.deadlineLabel) ?? 'deadline';
      briefing.maxItems = optNumber(errors, 'briefing.maxItems', b.maxItems, 10, { min: 1, max: 50, integer: true });
    }
  }

  // ---- webhook ----
  const webhook: WebhookConfig = { enabled: false, url: '', secretEnv: 'UNBURDENED_WEBHOOK_SECRET', timeoutMs: 5000 };
  if (raw.webhook !== undefined) {
    if (!isObj(raw.webhook)) {
      errors.push('webhook must be an object');
    } else {
      const wh = raw.webhook;
      for (const k of Object.keys(wh)) {
        if (!['enabled', 'url', 'secretEnv', 'timeoutMs'].includes(k)) warnings.push(`unknown key webhook.${k} ignored`);
      }
      webhook.enabled = optBool(errors, 'webhook.enabled', wh.enabled, false);
      if (webhook.enabled || wh.url !== undefined) {
        const u = expectString(errors, 'webhook.url', wh.url);
        if (u !== undefined) {
          try {
            const parsed = new URL(u);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') errors.push('webhook.url must use http or https');
            else if (parsed.username || parsed.password) errors.push('webhook.url must not contain credentials; use webhook.secretEnv instead');
            else webhook.url = u;
          } catch {
            errors.push('webhook.url must be a valid URL');
          }
        }
      }
      webhook.secretEnv = optEnvName(errors, 'webhook.secretEnv', wh.secretEnv, 'UNBURDENED_WEBHOOK_SECRET') ?? 'UNBURDENED_WEBHOOK_SECRET';
      webhook.timeoutMs = optNumber(errors, 'webhook.timeoutMs', wh.timeoutMs, 5000, { min: 50 });
    }
  }

  // ---- filing ----
  const filing: FilingConfig = { enabled: false, rules: [] };
  if (raw.filing !== undefined) {
    if (!isObj(raw.filing)) {
      errors.push('filing must be an object');
    } else {
      const fl = raw.filing;
      for (const k of Object.keys(fl)) {
        if (!['enabled', 'rules'].includes(k)) warnings.push(`unknown key filing.${k} ignored`);
      }
      filing.enabled = optBool(errors, 'filing.enabled', fl.enabled, true);
      if (!Array.isArray(fl.rules)) {
        errors.push('filing.rules must be an array');
      } else {
        const seen = new Set<string>();
        fl.rules.forEach((r, i) => {
          const w = `filing.rules[${i}]`;
          if (!isObj(r)) {
            errors.push(`${w} must be an object`);
            return;
          }
          for (const k of Object.keys(r)) {
            if (!['id', 'approved', 'folder', 'action', 'labels', 'rules', 'note'].includes(k)) warnings.push(`unknown key ${w}.${k} ignored`);
          }
          const id = expectString(errors, `${w}.id`, r.id);
          if (id !== undefined) {
            if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) errors.push(`${w}.id must be lowercase letters, digits, hyphens or underscores`);
            if (seen.has(id)) errors.push(`${w}.id "${id}" is duplicated`);
            seen.add(id);
          }
          const approved = optBool(errors, `${w}.approved`, r.approved, false);
          let folder: string[] | undefined;
          const folderText = expectString(errors, `${w}.folder`, r.folder);
          if (folderText !== undefined) {
            const parts = folderText.split('/');
            const bad = parts.some((p) => p.length === 0 || p === '.' || p === '..' || p.includes('\\') || CONTROL_CHARS_RE.test(p) || p !== p.trim());
            if (bad) errors.push(`${w}.folder must be a folder path like "GitHub" or "Projects/GitHub"`);
            else if (parts.length === 1 && parts[0].toLowerCase() === 'inbox') errors.push(`${w}.folder cannot be the Inbox`);
            else folder = parts;
          }
          let action: FilingAction = 'move';
          if (r.action !== undefined) {
            if (r.action === 'move' || r.action === 'copy') action = r.action;
            else errors.push(`${w}.action must be "move" or "copy"`);
          }
          const labelList: string[] = [];
          if (r.labels !== undefined) {
            if (!Array.isArray(r.labels)) errors.push(`${w}.labels must be an array of label ids`);
            else
              r.labels.forEach((lab, li) => {
                const s = expectString(errors, `${w}.labels[${li}]`, lab);
                if (s !== undefined) labelList.push(s);
              });
          }
          const ruleList: string[] = [];
          if (r.rules !== undefined) {
            if (!Array.isArray(r.rules)) errors.push(`${w}.rules must be an array of rule ids`);
            else
              r.rules.forEach((rid, ri) => {
                const s = expectString(errors, `${w}.rules[${ri}]`, rid);
                if (s !== undefined) ruleList.push(s);
              });
          }
          if (labelList.length === 0 && ruleList.length === 0) errors.push(`${w} must name at least one label or rule`);
          const note = optString(errors, `${w}.note`, r.note);
          if (id !== undefined && folder !== undefined) {
            filing.rules.push({ id, approved, folder, action, labels: labelList, rules: ruleList, ...(note !== undefined ? { note } : {}) });
          }
        });
      }
    }
  }

  // ---- summaries ----
  const summaries: SummariesConfig = { enabled: false, maxChars: 140 };
  if (raw.summaries !== undefined) {
    if (!isObj(raw.summaries)) {
      errors.push('summaries must be an object');
    } else {
      const sm = raw.summaries;
      for (const k of Object.keys(sm)) {
        if (!['enabled', 'maxChars'].includes(k)) warnings.push(`unknown key summaries.${k} ignored`);
      }
      summaries.enabled = optBool(errors, 'summaries.enabled', sm.enabled, true);
      summaries.maxChars = optNumber(errors, 'summaries.maxChars', sm.maxChars, 140, { min: 40, max: 500, integer: true });
    }
  }

  // ---- reminders ----
  const reminders: RemindersConfig = { enabled: false, label: briefing.needsReplyLabel, hours: 48 };
  if (raw.reminders !== undefined) {
    if (!isObj(raw.reminders)) {
      errors.push('reminders must be an object');
    } else {
      const rm = raw.reminders;
      for (const k of Object.keys(rm)) {
        if (!['enabled', 'label', 'hours'].includes(k)) warnings.push(`unknown key reminders.${k} ignored`);
      }
      reminders.enabled = optBool(errors, 'reminders.enabled', rm.enabled, true);
      reminders.label = optString(errors, 'reminders.label', rm.label) ?? briefing.needsReplyLabel;
      reminders.hours = optNumber(errors, 'reminders.hours', rm.hours, 48, { min: 1, max: 24 * 60 });
    }
  }

  // ---- autoDrafts ----
  const autoDrafts: AutoDraftsConfig = { enabled: false, label: briefing.needsReplyLabel, from: '', senders: [], labels: [] };
  if (raw.autoDrafts !== undefined) {
    if (!isObj(raw.autoDrafts)) {
      errors.push('autoDrafts must be an object');
    } else {
      const ad = raw.autoDrafts;
      for (const k of Object.keys(ad)) {
        if (!['enabled', 'label', 'from', 'senders', 'labels'].includes(k)) warnings.push(`unknown key autoDrafts.${k} ignored`);
      }
      autoDrafts.enabled = optBool(errors, 'autoDrafts.enabled', ad.enabled, true);
      autoDrafts.label = optString(errors, 'autoDrafts.label', ad.label) ?? briefing.needsReplyLabel;
      if (ad.from !== undefined) {
        const from = expectString(errors, 'autoDrafts.from', ad.from);
        if (from !== undefined) {
          if (!/^[^\s@<>]+@[^\s@<>]+$/.test(from)) errors.push('autoDrafts.from must be an email address');
          else autoDrafts.from = from;
        }
      }
      const stringList = (where: string, v: unknown): string[] => {
        if (v === undefined) return [];
        if (!Array.isArray(v)) {
          errors.push(`${where} must be an array of strings`);
          return [];
        }
        const out: string[] = [];
        v.forEach((item, i) => {
          const s = expectString(errors, `${where}[${i}]`, item);
          if (s !== undefined) out.push(s.trim().toLowerCase());
        });
        return out;
      };
      autoDrafts.senders = stringList('autoDrafts.senders', ad.senders);
      for (const s of autoDrafts.senders) {
        if (!/^(?:[^\s@<>]+)?@[^\s@<>]+$/.test(s)) errors.push(`autoDrafts.senders entry "${s}" must be an address or "@domain"`);
      }
      autoDrafts.labels = stringList('autoDrafts.labels', ad.labels);
    }
  }

  // Cross-section checks: rule labels must exist (only when labels parsed cleanly).
  const labelIndex = buildLabelIndex(labelsCfg, apply.mailboxRoot, errors);
  const ruleIds = new Set(rules.map((r) => r.id));
  for (const rule of rules) {
    for (const lab of rule.labels) {
      if (!labelIndex.defs.has(lab)) {
        errors.push(`rules["${rule.id}"].labels references unknown label "${lab}"`);
      }
    }
  }
  for (const ar of autoArchive.rules) {
    for (const lab of ar.labels) {
      if (!labelIndex.defs.has(lab)) errors.push(`autoArchive.rules["${ar.id}"].labels references unknown label "${lab}"`);
    }
    for (const rid of ar.rules) {
      if (!ruleIds.has(rid)) errors.push(`autoArchive.rules["${ar.id}"].rules references unknown rule "${rid}"`);
    }
  }
  for (const fr of filing.rules) {
    for (const lab of fr.labels) {
      if (!labelIndex.defs.has(lab)) errors.push(`filing.rules["${fr.id}"].labels references unknown label "${lab}"`);
    }
    for (const rid of fr.rules) {
      if (!ruleIds.has(rid)) errors.push(`filing.rules["${fr.id}"].rules references unknown rule "${rid}"`);
    }
  }
  if (reminders.enabled && !labelIndex.defs.has(reminders.label)) {
    errors.push(`reminders.label "${reminders.label}" is not a configured label`);
  }
  if (autoDrafts.enabled && !labelIndex.defs.has(autoDrafts.label)) {
    errors.push(`autoDrafts.label "${autoDrafts.label}" is not a configured label`);
  }
  if (autoDrafts.enabled && !autoDrafts.from) {
    errors.push('autoDrafts.from is required: the address the reply drafts are written from');
  }
  for (const lab of autoDrafts.labels) {
    if (!labelIndex.defs.has(lab)) errors.push(`autoDrafts.labels references unknown label "${lab}"`);
  }

  // ---- bulwark ----
  const bulwark: BulwarkConfig = { enabled: false, url: '', serverUrl: '', username: '' };
  if (raw.bulwark !== undefined) {
    if (!isObj(raw.bulwark)) {
      errors.push('bulwark must be an object');
    } else {
      const b = raw.bulwark;
      for (const k of Object.keys(b)) {
        if (!['enabled', 'url', 'serverUrl', 'username'].includes(k)) warnings.push(`unknown key bulwark.${k} ignored`);
      }
      bulwark.enabled = optBool(errors, 'bulwark.enabled', b.enabled, true);
      const checkUrl = (where: string, v: unknown): string => {
        const u = expectString(errors, where, v);
        if (u === undefined) return '';
        const checked = checkBulwarkUrl(where, u);
        if (!checked.ok) {
          errors.push(checked.error);
          return '';
        }
        return checked.url;
      };
      if (bulwark.enabled) {
        bulwark.url = checkUrl('bulwark.url', b.url);
        bulwark.serverUrl = b.serverUrl === undefined ? (jmap?.baseUrl ?? '').replace(/\/+$/, '') : checkUrl('bulwark.serverUrl', b.serverUrl);
        if (!jmap || jmap.auth.type !== 'basic') errors.push('bulwark needs jmap basic auth: the same login signs in to Bulwark');
        if (b.username !== undefined) {
          const name = expectString(errors, 'bulwark.username', b.username);
          if (name !== undefined && !name.trim()) errors.push('bulwark.username must not be empty');
          else if (name !== undefined) bulwark.username = name.trim();
        }
      }
    }
  }

  // ---- agent / api / mcp ----
  const api = parseApiConfig(raw.api, errors);
  const mcp = parseMcpConfig(raw.mcp, errors);
  const dashboard = parseDashboardConfig(raw.dashboard, errors);
  const inbox = parseInboxConfig(raw.inbox, errors, warnings);
  const agentOpts = { needsReplyLabel: briefing.needsReplyLabel };
  let agent: AgentConfig;
  try {
    agent = parseAgentConfig(raw.agent, ai, agentOpts);
  } catch (err) {
    if (!(err instanceof AgentConfigError)) throw err;
    errors.push(...err.errors);
    // Placeholder only: errors is non-empty, so this config is never returned.
    agent = parseAgentConfig(undefined, { ...ai, provider: 'fake' }, agentOpts);
  }

  const config: AppConfig = {
    configPath,
    jmap,
    imap,
    ai,
    labels: labelsCfg,
    rules,
    apply,
    worker,
    backfill,
    corrections,
    timezone,
    priority,
    autoArchive,
    snooze,
    followUps,
    briefing,
    filing,
    summaries,
    reminders,
    autoDrafts,
    webhook,
    bulwark,
    agent,
    api,
    mcp,
    dashboard,
    inbox,
    labelIndex,
  };
  if (errors.length > 0) throw new ConfigError(errors);
  (config as AppConfig & { warnings?: string[] }).warnings = warnings;
  return opts.env === undefined ? config : withBulwarkEnv(config, opts.env);
}

function parseImap(errors: string[], warnings: string[], raw: unknown, baseDir: string): ImapConfig | null {
  if (!isObj(raw)) {
    errors.push('imap must be an object');
    return null;
  }
  for (const k of Object.keys(raw)) {
    if (!['host', 'port', 'security', 'auth', 'indexPath', 'pollIntervalMs'].includes(k)) warnings.push(`unknown key imap.${k} ignored`);
  }
  const host = expectString(errors, 'imap.host', raw.host) ?? '';
  const port = raw.port === undefined ? null : optNumber(errors, 'imap.port', raw.port, 993, { min: 1, max: 65535, integer: true });
  let security: ImapConfig['security'] = 'tls';
  if (raw.security !== undefined) {
    if (raw.security === 'tls' || raw.security === 'starttls' || raw.security === 'none') security = raw.security;
    else errors.push('imap.security must be "tls", "starttls" or "none"');
  }
  if (security === 'none' && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    errors.push('imap.security "none" is only allowed for a loopback host');
  }
  let auth: ImapAuthConfig = { type: 'basic', userEnv: 'UNBURDENED_IMAP_USER', passEnv: 'UNBURDENED_IMAP_PASS' };
  const a = raw.auth;
  if (!isObj(a) || (a.type !== 'basic' && a.type !== 'bearer')) {
    errors.push('imap.auth is required and imap.auth.type must be "basic" or "bearer"');
  } else {
    const userEnv = optEnvName(errors, 'imap.auth.userEnv', a.userEnv, 'UNBURDENED_IMAP_USER')!;
    auth =
      a.type === 'basic'
        ? { type: 'basic', userEnv, passEnv: optEnvName(errors, 'imap.auth.passEnv', a.passEnv, 'UNBURDENED_IMAP_PASS')! }
        : { type: 'bearer', userEnv, tokenEnv: optEnvName(errors, 'imap.auth.tokenEnv', a.tokenEnv, 'UNBURDENED_IMAP_TOKEN')! };
  }
  const indexPath = optString(errors, 'imap.indexPath', raw.indexPath) ?? 'unburdened-imap.db';
  const pollIntervalMs = optNumber(errors, 'imap.pollIntervalMs', raw.pollIntervalMs, 60000, { min: 50 });
  return { host, port, security, auth, indexPath: resolvePath(baseDir, indexPath), pollIntervalMs };
}

export function configWarnings(config: AppConfig): string[] {
  return (config as AppConfig & { warnings?: string[] }).warnings ?? [];
}

function buildLabelIndex(labelsCfg: AppConfig['labels'], mailboxRoot: string, errors: string[]): LabelIndex {
  const defs = new Map<string, LabelDef>();
  const order: string[] = [];
  const defaultConf = labelsCfg.defaultMinConfidence;
  const mailboxNameSeen = new Map<string, string>(); // `${parentPath}\u0000${lowerName}` -> label id

  const checkMailboxName = (path: string[], name: string, labelId: string): void => {
    if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || CONTROL_CHARS_RE.test(name) || name !== name.trim()) {
      errors.push(`label "${labelId}": display name "${name}" cannot be used as a mailbox name`);
      return;
    }
    const key = `${path.join('\u0000')}\u0000${name.toLowerCase()}`;
    const prev = mailboxNameSeen.get(key);
    if (prev !== undefined && prev !== labelId) {
      errors.push(`label "${labelId}": mailbox name "${[...path, name].join('/')}" collides with label "${prev}" (mailbox names must be unique per parent)`);
    } else {
      mailboxNameSeen.set(key, labelId);
    }
  };

  const addNode = (node: LabelNodeConfig, parentId: string | null, parentMailbox: string[], inheritedDescription: string | undefined): void => {
    const id = parentId === null ? node.id : `${parentId}/${node.id}`;
    const name = node.name ?? titleCaseSegment(node.id);
    const description = node.description ?? inheritedDescription ?? '';
    const mailboxPath = [...parentMailbox, name];
    checkMailboxName(parentMailbox, name, id);
    const keyword = labelsCfg.keywordPrefix + id;
    const kwErr = keywordAllowed(keyword);
    if (kwErr !== null) errors.push(`label "${id}": ${kwErr}`);
    const def: LabelDef = {
      id,
      name,
      description,
      keyword,
      minConfidence: node.minConfidence ?? defaultConf,
      kind: 'category',
      parent: parentId,
      mailboxPath,
    };
    if (defs.has(id)) errors.push(`duplicate label id "${id}"`);
    else {
      defs.set(id, def);
      order.push(id);
    }
    for (const child of node.children ?? []) {
      addNode(child, id, mailboxPath, description || undefined);
    }
  };

  const rootMailbox = [mailboxRoot];
  for (const top of labelsCfg.categories) {
    addNode(top, null, rootMailbox, undefined);
  }
  for (const cc of labelsCfg.crossCutting) {
    const name = cc.name ?? titleCaseSegment(cc.id);
    checkMailboxName(rootMailbox, name, cc.id);
    const keyword = labelsCfg.keywordPrefix + cc.id;
    const kwErr = keywordAllowed(keyword);
    if (kwErr !== null) errors.push(`label "${cc.id}": ${kwErr}`);
    if (defs.has(cc.id)) {
      errors.push(`duplicate label id "${cc.id}"`);
      continue;
    }
    defs.set(cc.id, {
      id: cc.id,
      name,
      description: cc.description,
      keyword,
      minConfidence: cc.minConfidence ?? defaultConf,
      kind: 'cross-cutting',
      parent: null,
      mailboxPath: [...rootMailbox, name],
    });
    order.push(cc.id);
  }
  return { defs, order };
}

/** Load, parse and validate a config file. Throws ConfigError. */
export function loadConfigFile(path: string, opts: ParseConfigOptions = {}): AppConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError([`cannot read config file ${path}: ${(err as Error).message}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError([`config file ${path} is not valid JSON: ${(err as Error).message}`]);
  }
  try {
    return parseConfig(raw, { ...opts, configPath: path });
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw err;
  }
}

/** Label id for one of our keywords (with prefix), or null if the keyword is not ours. */
export function labelIdFromKeyword(keyword: string, prefix: string): string | null {
  if (!keyword.startsWith(prefix)) return null;
  const id = keyword.slice(prefix.length);
  return id.length > 0 ? id : null;
}

/** Environment variables this config needs, with why. Never holds values. */
export function requiredEnvVars(config: AppConfig): { name: string; purpose: string; required: boolean }[] {
  const vars: { name: string; purpose: string; required: boolean }[] = [];
  if (config.imap) {
    const auth = config.imap.auth;
    vars.push({ name: auth.userEnv, purpose: 'IMAP username', required: true });
    vars.push(
      auth.type === 'basic'
        ? { name: auth.passEnv, purpose: 'IMAP password', required: true }
        : { name: auth.tokenEnv, purpose: 'IMAP access token', required: true },
    );
  } else if (config.jmap.auth.type === 'basic') {
    vars.push({ name: config.jmap.auth.userEnv, purpose: 'JMAP username', required: true });
    vars.push({ name: config.jmap.auth.passEnv, purpose: 'JMAP password', required: true });
  } else {
    vars.push({ name: config.jmap.auth.tokenEnv, purpose: 'JMAP bearer token', required: true });
  }
  const fake = config.ai.provider === 'fake';
  if (config.ai.apiKeyEnv !== null) {
    vars.push({ name: config.ai.apiKeyEnv, purpose: fake ? 'AI API key (not used by the fake provider)' : 'AI API key', required: !fake });
  }
  if (config.webhook.enabled) {
    vars.push({ name: config.webhook.secretEnv, purpose: 'Webhook HMAC signing secret', required: true });
  }
  return vars;
}

export function isEnvSet(env: EnvMap, name: string): boolean {
  const v = env[name];
  return typeof v === 'string' && v.length > 0;
}

/** Read a secret from the named env var. The value is never logged or stringified in errors. */
export function readSecret(env: EnvMap, name: string): string | null {
  const v = env[name];
  return typeof v === 'string' && v.length > 0 ? v : null;
}
