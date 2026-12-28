// `serve` with the web dashboard: the dashboard starts first (also in setup mode, when there is
// no valid config yet), then the supervisor starts the agent API, MCP server and worker as soon
// as the config allows. Ctrl+C / SIGTERM stops everything.

import type { EnvMap } from '../config.ts';
import { readRawConfig } from './config-file.ts';
import { applyDashboardEnv, parseDashboardConfig } from './config.ts';
import type { SecretStore } from './secrets.ts';
import { startDashboard } from './server.ts';
import { Supervisor } from './supervisor.ts';

export interface ServeDashboardInput {
  configPath: string;
  env: EnvMap;
  secrets: SecretStore;
  adminPassword: string;
  agentHost: string | null;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  fetchImpl?: typeof fetch;
  stopSignal?: AbortSignal;
}

export const MIN_ADMIN_PASSWORD_LENGTH = 12;

export async function serveWithDashboard(input: ServeDashboardInput): Promise<number> {
  const { stdout, stderr } = input;
  const state = readRawConfig(input.configPath);
  const dashErrors: string[] = [];
  let dash = parseDashboardConfig(state.raw?.dashboard, dashErrors);
  for (const e of dashErrors) stderr(`warning: ${e}; using the default\n`);
  try {
    dash = applyDashboardEnv(dash, input.env);
  } catch (err) {
    stderr(`error: ${(err as Error).message}\n`);
    return 1;
  }
  if (input.adminPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    stderr(`warning: UNBURDENED_ADMIN_PASSWORD is shorter than ${MIN_ADMIN_PASSWORD_LENGTH} characters; use a longer one\n`);
  }

  const sup = new Supervisor({
    configPath: input.configPath,
    baseEnv: input.env,
    secrets: input.secrets,
    log: stderr,
    announce: (url) => stdout(`${url}\n`),
    agentHost: input.agentHost,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  });
  const server = await startDashboard({
    supervisor: sup,
    adminPassword: input.adminPassword,
    host: dash.host,
    port: dash.port,
    secureCookies: dash.secureCookies,
    trustProxy: dash.trustProxy,
    log: stderr,
  });
  try {
    stdout(`${server.url}\n`);
    stderr(`dashboard: listening on ${server.url}\n`);
    let onStop = (): void => {};
    const stopped = new Promise<void>((resolve) => {
      onStop = () => resolve();
    });
    process.once('SIGINT', onStop);
    process.once('SIGTERM', onStop);
    input.stopSignal?.addEventListener('abort', onStop, { once: true });
    if (input.stopSignal?.aborted) onStop();
    await sup.start();
    await stopped;
    process.removeListener('SIGINT', onStop);
    process.removeListener('SIGTERM', onStop);
    input.stopSignal?.removeEventListener('abort', onStop);
    return 0;
  } finally {
    await sup.stop();
    await server.close();
  }
}
