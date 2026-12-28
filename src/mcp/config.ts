// MCP server configuration (the optional "mcp" section of the config file).
//
// Self-contained so the parent can wire it into src/config.ts:
//   const errors: string[] = [];
//   const mcp = parseMcpConfig(raw.mcp, errors);
//   ...
//   return { ..., mcp };

export interface McpConfig {
  /** Loopback bind address for the streamable HTTP transport. Only 127.0.0.1, ::1 or localhost. */
  host: string;
  /** Port for the streamable HTTP transport (0 picks a free port). */
  port: number;
  /** URL path the streamable HTTP transport is mounted on. */
  path: string;
  /** Name of the env var holding the bearer token (never the token itself). */
  tokenEnv: string;
  /** Maximum accepted JSON-RPC request body size in bytes. */
  maxBodyBytes: number;
}

export const MCP_DEFAULT_HOST = '127.0.0.1';
export const MCP_DEFAULT_PORT = 8788;
export const MCP_DEFAULT_PATH = '/mcp';
export const MCP_DEFAULT_TOKEN_ENV = 'UNBURDENED_AGENT_TOKEN';
export const MCP_DEFAULT_MAX_BODY_BYTES = 1048576;
export const MCP_MIN_TOKEN_LENGTH = 16;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PATH_RE = /^\/[A-Za-z0-9._~\-/]*$/;

export function defaultMcpConfig(): McpConfig {
  return {
    host: MCP_DEFAULT_HOST,
    port: MCP_DEFAULT_PORT,
    path: MCP_DEFAULT_PATH,
    tokenEnv: MCP_DEFAULT_TOKEN_ENV,
    maxBodyBytes: MCP_DEFAULT_MAX_BODY_BYTES,
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate the raw `mcp` section; pushes messages into `errors` and returns the resolved config. */
export function parseMcpConfig(raw: unknown, errors: string[]): McpConfig {
  const cfg = defaultMcpConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isObj(raw)) {
    errors.push('mcp must be an object');
    return cfg;
  }
  for (const key of Object.keys(raw)) {
    if (!['host', 'port', 'path', 'tokenEnv', 'maxBodyBytes'].includes(key)) errors.push(`unknown key mcp.${key}`);
  }
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || !LOOPBACK_HOSTS.has(raw.host.trim().toLowerCase())) {
      errors.push('mcp.host must be a loopback address (127.0.0.1, ::1 or localhost)');
    } else {
      cfg.host = raw.host.trim().toLowerCase();
    }
  }
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) {
      errors.push('mcp.port must be an integer between 0 and 65535');
    } else {
      cfg.port = raw.port;
    }
  }
  if (raw.path !== undefined) {
    if (typeof raw.path !== 'string' || !PATH_RE.test(raw.path) || raw.path.includes('//') || raw.path === '/') {
      errors.push('mcp.path must be a URL path such as /mcp');
    } else {
      cfg.path = raw.path;
    }
  }
  if (raw.tokenEnv !== undefined) {
    if (typeof raw.tokenEnv !== 'string' || !ENV_NAME_RE.test(raw.tokenEnv)) {
      errors.push('mcp.tokenEnv must be an environment variable name (letters, digits, underscore)');
    } else {
      cfg.tokenEnv = raw.tokenEnv;
    }
  }
  if (raw.maxBodyBytes !== undefined) {
    if (typeof raw.maxBodyBytes !== 'number' || !Number.isInteger(raw.maxBodyBytes) || raw.maxBodyBytes < 1024 || raw.maxBodyBytes > 1048576) {
      errors.push('mcp.maxBodyBytes must be an integer between 1024 and 1048576');
    } else {
      cfg.maxBodyBytes = raw.maxBodyBytes;
    }
  }
  return cfg;
}
