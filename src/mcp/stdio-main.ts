// Entry point for the stdio MCP server:
//   node src/mcp/stdio-main.ts [--config <path>]
//
// Config path defaults to $UNBURDENED_CONFIG or ./unburdened.config.json (same as the CLI).
// stdout carries the MCP protocol only; every diagnostic goes to stderr. Secret values are
// never printed: config holds env var names and the runtime reads values itself.

import { configWarnings, loadConfigFile } from '../config.ts';
import { createRuntimeFromConfig } from '../agent/runtime.ts';
import { startMcpStdio } from './stdio.ts';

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
  const runtime = createRuntimeFromConfig(config, { env: process.env });
  const handle = await startMcpStdio(runtime);
  process.stderr.write('unburdened-agent MCP server listening on stdio\n');

  let shuttingDown = false;
  const shutdown = (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void handle
      .close()
      .catch(() => {})
      .then(() => {
        try {
          runtime.close();
        } catch {
          /* ignore */
        }
        process.exit(code);
      });
  };
  process.stdin.on('end', () => shutdown(0));
  process.stdin.on('close', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : 'failed to start';
  process.stderr.write(`unburdened-agent MCP server failed to start: ${message}\n`);
  process.exit(1);
});
