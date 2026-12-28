// HTTP API configuration (the optional "api" section of the config file).
//
// Self-contained so the parent can wire it into src/config.ts:
//   const errors: string[] = [];
//   const api = parseApiConfig(raw.api, errors);
//   ...
//   return { ..., api };

export interface ApiConfig {
  /** Loopback bind address. Only 127.0.0.1, ::1 or localhost are accepted. */
  host: string;
  port: number;
  /** Name of the env var holding the bearer token (never the token itself). */
  tokenEnv: string;
  /** Maximum accepted request body size in bytes. */
  maxBodyBytes: number;
}

export const API_DEFAULT_HOST = '127.0.0.1';
export const API_DEFAULT_PORT = 8787;
export const API_DEFAULT_TOKEN_ENV = 'UNBURDENED_AGENT_TOKEN';
export const API_DEFAULT_MAX_BODY_BYTES = 65536;
export const API_MIN_TOKEN_LENGTH = 16;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function defaultApiConfig(): ApiConfig {
  return {
    host: API_DEFAULT_HOST,
    port: API_DEFAULT_PORT,
    tokenEnv: API_DEFAULT_TOKEN_ENV,
    maxBodyBytes: API_DEFAULT_MAX_BODY_BYTES,
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate the raw `api` section; pushes messages into `errors` and returns the resolved config. */
export function parseApiConfig(raw: unknown, errors: string[]): ApiConfig {
  const cfg = defaultApiConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isObj(raw)) {
    errors.push('api must be an object');
    return cfg;
  }
  for (const key of Object.keys(raw)) {
    if (!['host', 'port', 'tokenEnv', 'maxBodyBytes'].includes(key)) errors.push(`unknown key api.${key}`);
  }
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || !LOOPBACK_HOSTS.has(raw.host.trim().toLowerCase())) {
      errors.push('api.host must be a loopback address (127.0.0.1, ::1 or localhost)');
    } else {
      cfg.host = raw.host.trim().toLowerCase();
    }
  }
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      errors.push('api.port must be an integer between 1 and 65535');
    } else {
      cfg.port = raw.port;
    }
  }
  if (raw.tokenEnv !== undefined) {
    if (typeof raw.tokenEnv !== 'string' || !ENV_NAME_RE.test(raw.tokenEnv)) {
      errors.push('api.tokenEnv must be an environment variable name (letters, digits, underscore)');
    } else {
      cfg.tokenEnv = raw.tokenEnv;
    }
  }
  if (raw.maxBodyBytes !== undefined) {
    if (typeof raw.maxBodyBytes !== 'number' || !Number.isInteger(raw.maxBodyBytes) || raw.maxBodyBytes < 1024 || raw.maxBodyBytes > 1048576) {
      errors.push('api.maxBodyBytes must be an integer between 1024 and 1048576');
    } else {
      cfg.maxBodyBytes = raw.maxBodyBytes;
    }
  }
  return cfg;
}
