// Web dashboard configuration (the optional "dashboard" section of the config file).
//
// The dashboard has its own sign-in, so unlike the agent API it may listen on any address
// (in Docker it listens on 0.0.0.0:8080). Environment variables override the file:
// UNBURDENED_DASHBOARD_HOST and UNBURDENED_DASHBOARD_PORT. The dashboard also reads this
// section from a config file that is otherwise invalid, so setup mode can use it.

import { isIP } from 'node:net';
import type { EnvMap } from '../config.ts';

export interface DashboardConfig {
  host: string;
  /** 0 picks a free port. */
  port: number;
  /** Always mark the session cookie Secure (also done per request when the proxy says https). */
  secureCookies: boolean;
  /** Trust X-Forwarded-For / X-Forwarded-Host from a reverse proxy in front of the dashboard. */
  trustProxy: boolean;
}

export const DASHBOARD_DEFAULT_HOST = '127.0.0.1';
export const DASHBOARD_DEFAULT_PORT = 8080;

const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

export function defaultDashboardConfig(): DashboardConfig {
  return { host: DASHBOARD_DEFAULT_HOST, port: DASHBOARD_DEFAULT_PORT, secureCookies: false, trustProxy: false };
}

/** True for an IP address or a plain host name a server can bind to. */
export function isBindHost(value: string): boolean {
  return isIP(value) !== 0 || HOSTNAME_RE.test(value);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate the raw `dashboard` section; pushes messages into `errors` and returns the resolved config. */
export function parseDashboardConfig(raw: unknown, errors: string[]): DashboardConfig {
  const cfg = defaultDashboardConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isObj(raw)) {
    errors.push('dashboard must be an object');
    return cfg;
  }
  for (const key of Object.keys(raw)) {
    if (!['host', 'port', 'secureCookies', 'trustProxy'].includes(key)) errors.push(`unknown key dashboard.${key}`);
  }
  if (raw.host !== undefined) {
    if (typeof raw.host !== 'string' || !isBindHost(raw.host.trim())) errors.push('dashboard.host must be an IP address or host name');
    else cfg.host = raw.host.trim();
  }
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 0 || raw.port > 65535) {
      errors.push('dashboard.port must be an integer between 0 and 65535');
    } else {
      cfg.port = raw.port;
    }
  }
  for (const key of ['secureCookies', 'trustProxy'] as const) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') errors.push(`dashboard.${key} must be a boolean`);
      else cfg[key] = raw[key];
    }
  }
  return cfg;
}

/** Apply UNBURDENED_DASHBOARD_HOST / UNBURDENED_DASHBOARD_PORT. Throws with a message naming the variable. */
export function applyDashboardEnv(cfg: DashboardConfig, env: EnvMap): DashboardConfig {
  const out = { ...cfg };
  const host = env.UNBURDENED_DASHBOARD_HOST;
  if (typeof host === 'string' && host.trim() !== '') {
    if (!isBindHost(host.trim())) throw new Error('UNBURDENED_DASHBOARD_HOST must be an IP address or host name');
    out.host = host.trim();
  }
  const port = env.UNBURDENED_DASHBOARD_PORT;
  if (typeof port === 'string' && port.trim() !== '') {
    const n = Number(port.trim());
    if (!/^\d+$/.test(port.trim()) || n > 65535) throw new Error('UNBURDENED_DASHBOARD_PORT must be a port number between 0 and 65535');
    out.port = n;
  }
  return out;
}
