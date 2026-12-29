// Entry point for the streamable-HTTP MCP server:
//   node src/mcp/http-main.ts [--config <path>]
//
// Binds 127.0.0.1 (mcp.host / mcp.port / mcp.path) and requires the bearer token from the
// env var named in mcp.tokenEnv (default UNBURDENED_AGENT_TOKEN). The token value is never
// printed.

import { configWarnings, loadConfigFile } from '../config.ts';
import { resolveApiToken } from '../api/auth.ts';
import { createRuntimeFromConfig } from '../agent/runtime.ts';
import { MCP_DEFAULT_HOST, MCP_DEFAULT_MAX_BODY_BYTES, MCP_DEFAULT_PATH, MCP_DEFAULT_PORT, MCP_DEFAULT_TOKEN_ENV, MCP_MIN_TOKEN_LENGTH } from './config.ts';
import { startMcpHttpServer } from './http.ts';

function configPathFromArgs(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--config') {
      const next = argv[i + 1];
      if (typeof next !== 'string' || next.length === 0) throw new Error('--config requires a path');
      return next;
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (value.length === 0) throw new Error('--config requires a path');
      return value;
    }
  }
  const fromEnv = process.env.UNBURDENED_CONFIG;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : './unburdened.config.json';
}

async function main(): Promise<void> {
  const configPath = configPathFromArgs(process.argv.slice(2));
  const config = loadConfigFile(configPath, { env: process.env });
  for (const w of configWarnings(config)) process.stderr.write(`warning: ${w}\n`);
  const mcpRaw = (config as unknown as { mcp?: Record<string, unknown> }).mcp;
  const host = typeof mcpRaw?.host === 'string' ? mcpRaw.host : MCP_DEFAULT_HOST;
  const port = typeof mcpRaw?.port === 'number' ? mcpRaw.port : MCP_DEFAULT_PORT;
  const path = typeof mcpRaw?.path === 'string' ? mcpRaw.path : MCP_DEFAULT_PATH;
  const tokenEnv = typeof mcpRaw?.tokenEnv === 'string' ? mcpRaw.tokenEnv : MCP_DEFAULT_TOKEN_ENV;
  const maxBodyBytes = typeof mcpRaw?.maxBodyBytes === 'number' ? mcpRaw.maxBodyBytes : MCP_DEFAULT_MAX_BODY_BYTES;
  const token = resolveApiToken(tokenEnv, process.env);
  if (token.length < MCP_MIN_TOKEN_LENGTH) throw new Error(`Bearer token from ${tokenEnv} is too short`);
  const runtime = createRuntimeFromConfig(config, { env: process.env });
  const server = await startMcpHttpServer({ runtime, token, host, port, path, maxBodyBytes });
  process.stderr.write(`unburdened-agent MCP server listening on ${server.url}\n`);
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void server
      .close()
      .catch(() => {})
      .then(() => {
        try {
          runtime.close();
        } catch {
          /* ignore */
        }
        process.exit(0);
      });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'failed to start';
  process.stderr.write(`unburdened-agent MCP HTTP server failed to start: ${message}\n`);
  process.exit(1);
});
