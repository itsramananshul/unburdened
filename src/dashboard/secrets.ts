// Encrypted secret store for the values the dashboard saves (mail password, AI key, agent
// token). The file lives in the data dir and holds one AES-256-GCM encrypted JSON object
// mapping environment variable NAMES (the ones the config file names) to their values.
//
// - The key is derived from UNBURDENED_SECRET_KEY with scrypt and a random salt; every write
//   uses a fresh salt and IV. The variable names are inside the ciphertext too.
// - The file is written atomically (temp file + rename) with mode 0600.
// - Values are kept in a private field and are never logged, stringified or put in an error.
// - Variables set directly in the process environment win over saved values (mergeSecretsIntoEnv).

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EnvMap } from '../config.ts';

export const SECRETS_FILE_NAME = 'secrets.enc';
const FORMAT = 'unburdened-secrets';
const VERSION = 1;
const AAD = Buffer.from(`${FORMAT}-v${VERSION}`, 'utf8');
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class SecretStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretStoreError';
  }
}

interface Envelope {
  format: string;
  version: number;
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

function deriveKey(secretKey: string, salt: Buffer, params: { N: number; r: number; p: number }): Buffer {
  return scryptSync(secretKey, salt, 32, { N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024 });
}

export class SecretStore {
  readonly path: string;
  #secretKey: string;
  #values = new Map<string, string>();

  private constructor(path: string, secretKey: string) {
    this.path = path;
    this.#secretKey = secretKey;
  }

  /**
   * Open (or start) the store at `path`. Throws SecretStoreError when the file exists but
   * cannot be decrypted with this key; the message never contains a secret.
   */
  static open(path: string, secretKey: string): SecretStore {
    if (typeof secretKey !== 'string' || secretKey.length === 0) throw new SecretStoreError('UNBURDENED_SECRET_KEY is not set');
    const store = new SecretStore(path, secretKey);
    store.load();
    return store;
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    let env: Envelope;
    try {
      env = JSON.parse(readFileSync(this.path, 'utf8')) as Envelope;
    } catch {
      throw new SecretStoreError(`the secrets file ${this.path} is damaged (not JSON)`);
    }
    if (env?.format !== FORMAT || env.version !== VERSION || env.kdf !== 'scrypt') {
      throw new SecretStoreError(`the secrets file ${this.path} has an unknown format`);
    }
    let plain: string;
    try {
      const key = deriveKey(this.#secretKey, Buffer.from(env.salt, 'base64'), { N: env.N, r: env.r, p: env.p });
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
      decipher.setAAD(AAD);
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]).toString('utf8');
    } catch {
      throw new SecretStoreError(`cannot decrypt ${this.path}: wrong UNBURDENED_SECRET_KEY, or the file is damaged`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plain);
    } catch {
      throw new SecretStoreError(`the secrets file ${this.path} is damaged`);
    }
    const values = (parsed as { values?: unknown })?.values;
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      throw new SecretStoreError(`the secrets file ${this.path} is damaged`);
    }
    for (const [name, value] of Object.entries(values)) {
      if (ENV_NAME_RE.test(name) && typeof value === 'string' && value.length > 0) this.#values.set(name, value);
    }
  }

  /** Names of the saved secrets (never the values). */
  names(): string[] {
    return [...this.#values.keys()].sort();
  }

  has(name: string): boolean {
    return this.#values.has(name);
  }

  get(name: string): string | undefined {
    return this.#values.get(name);
  }

  /** Every saved value, for redaction of error text. */
  allValues(): string[] {
    return [...this.#values.values()];
  }

  /** Save several values at once (empty values delete). Writes the file before returning. */
  setMany(entries: Record<string, string | null>): void {
    const next = new Map(this.#values);
    for (const [name, value] of Object.entries(entries)) {
      if (!ENV_NAME_RE.test(name)) throw new SecretStoreError(`"${name}" is not an environment variable name`);
      if (value === null || value === '') next.delete(name);
      else next.set(name, value);
    }
    this.write(next);
    this.#values = next;
  }

  set(name: string, value: string): void {
    this.setMany({ [name]: value });
  }

  private write(values: Map<string, string>): void {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = deriveKey(this.#secretKey, salt, SCRYPT);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const plain = Buffer.from(JSON.stringify({ values: Object.fromEntries(values) }), 'utf8');
    const data = Buffer.concat([cipher.update(plain), cipher.final()]);
    plain.fill(0);
    const envelope: Envelope = {
      format: FORMAT,
      version: VERSION,
      kdf: 'scrypt',
      ...SCRYPT,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = join(dirname(this.path), `.${SECRETS_FILE_NAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify(envelope) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.path);
      try {
        chmodSync(this.path, 0o600);
      } catch {
        /* not supported on every file system */
      }
    } catch (err) {
      rmSync(tmp, { force: true });
      throw new SecretStoreError(`cannot write the secrets file: ${(err as NodeJS.ErrnoException).code ?? 'write failed'}`);
    }
  }

  toJSON(): Record<string, unknown> {
    return { path: this.path, names: this.names() };
  }
}

/**
 * The environment map the program runs with: saved secrets, with every variable that is set
 * (non-empty) in the real environment taking precedence. Never touches process.env.
 */
export function mergeSecretsIntoEnv(baseEnv: EnvMap, secrets: SecretStore | null): EnvMap {
  if (!secrets) return baseEnv;
  const merged: EnvMap = { ...baseEnv };
  for (const name of secrets.names()) {
    const own = baseEnv[name];
    if (typeof own === 'string' && own.length > 0) continue;
    merged[name] = secrets.get(name);
  }
  return merged;
}

/** True when the variable is set directly in the real environment (it then wins over a saved value). */
export function isSetInEnv(baseEnv: EnvMap, name: string): boolean {
  const v = baseEnv[name];
  return typeof v === 'string' && v.length > 0;
}

/** Replace every occurrence of a secret value in `text` with "[hidden]". */
export function redact(text: string, secrets: (string | undefined | null)[]): string {
  let out = text;
  const list = [...new Set(secrets.filter((s): s is string => typeof s === 'string' && s.length >= 4))].sort((a, b) => b.length - a.length);
  for (const s of list) out = out.split(s).join('[hidden]');
  return out;
}
