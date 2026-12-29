// The config file as the dashboard edits it: raw JSON (exactly what is on disk), validated with
// parseConfig before every save, written atomically (temp file + rename) with the previous
// version kept as <config>.bak. The file holds only environment variable NAMES, never secrets.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { ConfigError, parseConfig, type AppConfig, type EnvMap } from '../config.ts';

export type RawConfig = Record<string, any>;

export interface RawConfigState {
  exists: boolean;
  raw: RawConfig | null;
  /** Set when the file exists but is not a JSON object. */
  readError: string | null;
}

export function readRawConfig(path: string): RawConfigState {
  if (!existsSync(path)) return { exists: false, raw: null, readError: null };
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return { exists: true, raw: null, readError: `cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? 'read failed'}` };
  }
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { exists: true, raw: null, readError: `${path} is not a JSON object` };
    return { exists: true, raw: raw as RawConfig, readError: null };
  } catch (err) {
    return { exists: true, raw: null, readError: `${path} is not valid JSON: ${(err as Error).message}` };
  }
}

export type Validation = { ok: true; config: AppConfig } | { ok: false; errors: string[] };

export function validateRawConfig(raw: RawConfig, configPath: string, env?: EnvMap): Validation {
  try {
    return { ok: true, config: parseConfig(structuredClone(raw), { configPath, ...(env ? { env } : {}) }) };
  } catch (err) {
    if (err instanceof ConfigError) return { ok: false, errors: err.errors };
    return { ok: false, errors: [(err as Error).message] };
  }
}

/** Write the config atomically; the previous file (if any) is copied to <path>.bak first. */
export function writeConfigAtomic(path: string, raw: RawConfig): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    if (existsSync(path)) copyFileSync(path, `${path}.bak`);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw new Error(`cannot write the config file: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
}

/**
 * Starting point for a new setup. The mail server and AI fields are empty until the owner
 * fills in the Connections page; the labels are a small useful set to edit.
 */
export function starterConfig(): RawConfig {
  return {
    jmap: {
      baseUrl: '',
      auth: { type: 'basic', userEnv: 'UNBURDENED_JMAP_USER', passEnv: 'UNBURDENED_JMAP_PASS' },
    },
    ai: {
      provider: 'openai-compatible',
      baseUrl: '',
      model: '',
      apiKeyEnv: 'UNBURDENED_API_KEY',
    },
    timezone: 'UTC',
    labels: {
      keywordPrefix: '$label:',
      defaultMinConfidence: 0.7,
      maxLabelsPerEmail: 4,
      categories: [
        { id: 'newsletters', name: 'Newsletters', description: 'Newsletters, digests and marketing email I subscribed to.' },
        { id: 'receipts', name: 'Receipts', description: 'Receipts, invoices, order and payment confirmations.' },
        { id: 'notifications', name: 'Notifications', description: 'Automatic notifications from apps and services, such as GitHub, calendars or shipping updates.' },
      ],
      crossCutting: [{ id: 'needs-reply', name: 'Needs Reply', description: 'A person is waiting for an answer from me.' }],
    },
    rules: [],
    worker: { enabled: false },
  };
}
