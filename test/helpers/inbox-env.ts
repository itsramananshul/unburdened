// Test helper for the web inbox: the agent fake JMAP server, a temp config, a Supervisor with a
// controllable clock and no timers, and the dashboard on 127.0.0.1 with a signed-in client.
// Everything is made up and local; no real mail server or AI endpoint is contacted, and the
// worker stays off so nothing else touches the fake mailbox.

import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDashboard, type DashboardHandle } from '../../src/dashboard/server.ts';
import { Supervisor } from '../../src/dashboard/supervisor.ts';
import type { AgentRuntime } from '../../src/agent/runtime.ts';
import type { InboxService } from '../../src/inbox/service.ts';
import { AgentFakeJmapServer, type AgentFakeOptions } from './agent-fake-jmap.ts';
import { agentRawConfig, makeClock, TEST_JMAP_PASS_ENV, TEST_JMAP_USER_ENV, type FakeClock } from './agent-fakes.ts';
import { cleanupDir, makeTempDir, randomSecret } from './tmp.ts';

export const ADMIN = 'test-admin-password';

export interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

/** A browser stand-in: keeps the session cookie and sends a same-origin Origin header. */
export class Client {
  readonly base: string;
  cookie = '';
  constructor(base: string) {
    this.base = base;
  }
  async req(
    method: string,
    path: string,
    opts: { body?: unknown; raw?: string | Uint8Array; headers?: Record<string, string>; origin?: string | null; signal?: AbortSignal } = {},
  ): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.Origin = opts.origin ?? this.base;
    if (this.cookie) headers.Cookie = this.cookie;
    let body: string | Uint8Array | undefined;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    } else if (opts.raw !== undefined) {
      body = opts.raw;
    }
    Object.assign(headers, opts.headers);
    const res = await fetch(this.base + path, { method, headers, redirect: 'manual', ...(body !== undefined ? { body } : {}), ...(opts.signal ? { signal: opts.signal } : {}) });
    const text = await res.text();
    const set = res.headers.get('set-cookie');
    if (set) {
      const m = /unburdened_session=([^;]*)/.exec(set);
      this.cookie = m && m[1] ? `unburdened_session=${m[1]}` : '';
    }
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }
  get(path: string, opts: { headers?: Record<string, string> } = {}): Promise<Reply> {
    return this.req('GET', path, opts);
  }
  post(path: string, body: unknown = {}): Promise<Reply> {
    return this.req('POST', path, { body });
  }
  async signIn(): Promise<void> {
    const r = await this.req('POST', '/api/login', { body: { password: ADMIN } });
    if (r.status !== 200) throw new Error(`sign-in failed: ${r.status}`);
  }
}

export interface InboxFixture {
  dir: string;
  server: AgentFakeJmapServer;
  sup: Supervisor;
  dash: DashboardHandle;
  client: Client;
  clock: FakeClock;
  logs: string[];
  configPath: string;
  raw: Record<string, any>;
  inbox(): InboxService;
  runtime(): AgentRuntime;
}

export interface InboxFixtureOptions {
  fake?: AgentFakeOptions;
  seed?: (server: AgentFakeJmapServer) => void;
  mutate?: (raw: Record<string, any>) => void;
  signIn?: boolean;
}

export async function startInbox(t: TestContext, opts: InboxFixtureOptions = {}): Promise<InboxFixture> {
  const dir = makeTempDir('inbox');
  const clock = makeClock();
  const password = randomSecret();
  const server = new AgentFakeJmapServer({ username: 'owner@example.test', password, now: () => clock.now(), ...(opts.fake ?? {}) });
  await server.start();
  opts.seed?.(server);
  const raw = agentRawConfig(server, dir);
  raw.worker.enabled = false;
  opts.mutate?.(raw);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const sup = new Supervisor({
    configPath,
    baseEnv: { [TEST_JMAP_USER_ENV]: server.username, [TEST_JMAP_PASS_ENV]: password },
    secrets: null,
    log,
    runtimeOptions: { now: () => clock.now(), timers: false, allowPrivateUnsubscribeHosts: true },
    inboxWatch: false,
  });
  const dash = await startDashboard({ supervisor: sup, adminPassword: ADMIN, host: '127.0.0.1', port: 0, log });
  t.after(async () => {
    await sup.stop();
    await dash.close();
    await server.stop();
    cleanupDir(dir);
  });
  await sup.start();
  const client = new Client(dash.url);
  if (opts.signIn !== false) await client.signIn();
  const inbox = () => {
    const i = sup.inbox;
    if (!i) throw new Error(`inbox not running: ${sup.inboxReason}`);
    return i;
  };
  // The runtime the inbox shares with the agent (private to the supervisor; tests only).
  const runtime = () => (sup as unknown as { mail: { runtime: AgentRuntime } | null }).mail!.runtime;
  return { dir, server, sup, dash, client, clock, logs, configPath, raw, inbox, runtime };
}
