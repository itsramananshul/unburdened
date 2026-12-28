// Test helper for the agent-layer tests: a fake JMAP server (own fake, see agent-fake-jmap.ts),
// a temp directory, a parsed AppConfig + AgentConfig, an AgentStore, a scripted FakeAgentProvider
// and an AgentRuntime with a controllable clock and no timers. Nothing here touches a real mail
// server, mailbox or AI endpoint.

import type { BulwarkTagSync } from '../../src/integrations/bulwark.ts';
import { join } from 'node:path';
import { parseConfig, type AppConfig, type EnvMap } from '../../src/config.ts';
import { parseAgentConfig, type AgentConfig } from '../../src/agent/config.ts';
import { FakeAgentProvider, type FakeResponder, type FakeTurnSpec } from '../../src/agent/fake-provider.ts';
import type { AgentMailStore } from '../../src/agent/mail-access.ts';
import { AgentRuntime } from '../../src/agent/runtime.ts';
import { AgentStore } from '../../src/agent/store.ts';
import { createJmapAgentMailStore } from '../../src/backends/jmap/agent-ext.ts';
import { AgentFakeJmapServer, type AgentFakeOptions } from './agent-fake-jmap.ts';
import { cleanupDir, makeTempDir, randomSecret } from './tmp.ts';

export const TEST_JMAP_USER_ENV = 'TEST_AGENT_JMAP_USER';
export const TEST_JMAP_PASS_ENV = 'TEST_AGENT_JMAP_PASS';

/** Minimal label config used by the agent tests (one nested category + one cross-cutting label). */
export const AGENT_TEST_LABELS: Record<string, unknown> = {
  keywordPrefix: '$label:',
  defaultMinConfidence: 0.7,
  maxLabelsPerEmail: 6,
  categories: [
    {
      id: 'career',
      name: 'Career',
      description: 'Jobs, internships and recruiting.',
      children: [{ id: 'interviews', name: 'Interviews', description: 'Interview invitations and scheduling.' }],
    },
    { id: 'newsletters', name: 'Newsletters', description: 'Newsletters and digests.' },
  ],
  crossCutting: [{ id: 'needs-reply', name: 'Needs Reply', description: 'The reader is expected to reply.' }],
};

export interface FakeClock {
  now(): number;
  advance(ms: number): void;
  /** Move the clock to a specific time (ms since epoch). */
  set(ms: number): void;
}

export function makeClock(start = 1_800_000_000_000): FakeClock {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    set(ms: number) {
      t = ms;
    },
  };
}

export function agentRawConfig(server: AgentFakeJmapServer, dir: string, agent?: Record<string, unknown>): Record<string, any> {
  return {
    jmap: {
      baseUrl: server.baseUrl,
      auth: { type: 'basic', userEnv: TEST_JMAP_USER_ENV, passEnv: TEST_JMAP_PASS_ENV },
      requestTimeoutMs: 10000,
      reconcileIntervalMs: 600000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
    },
    ai: {
      provider: 'fake',
      model: 'fake-model',
      promptVersion: 'test-1',
      maxBodyChars: 4000,
    },
    labels: structuredClone(AGENT_TEST_LABELS),
    rules: [],
    apply: { mirrorMailboxes: false, mailboxRoot: 'AI' },
    worker: { dbPath: join(dir, 'unburdened.db'), maxAttempts: 3, retryBaseMs: 10, retryMaxMs: 100 },
    backfill: { batchSize: 5, reportDir: join(dir, 'reports'), sampleSize: 3 },
    corrections: { fewShotLimit: 8 },
    agent: { provider: 'fake', model: 'fake-model', ...(agent ?? {}) },
  };
}

export interface SetupAgentOptions {
  /** Extra keys merged into the raw `agent` config section. */
  agent?: Record<string, unknown>;
  /** Replace the parsed AgentConfig entirely (takes precedence over `agent`). */
  agentConfig?: Partial<AgentConfig>;
  /** Scripted model turns. */
  turns?: FakeTurnSpec[];
  respond?: FakeResponder;
  /** Capabilities and identities of the fake JMAP server. */
  fakeOptions?: AgentFakeOptions;
  seed?: (server: AgentFakeJmapServer) => void;
  env?: EnvMap;
  now?: () => number;
  clockStart?: number;
  fetchImpl?: typeof fetch;
  timers?: boolean;
  allowPrivateUnsubscribeHosts?: boolean;
  /** Bulwark tag sync for the runtime (default: off). */
  bulwark?: BulwarkTagSync | null;
  /** Reuse an existing temp directory (it will not be removed on dispose). */
  dir?: string;
}

export interface AgentTestEnv {
  dir: string;
  server: AgentFakeJmapServer;
  config: AppConfig;
  agentConfig: AgentConfig;
  rawConfig: Record<string, any>;
  store: AgentStore;
  mail: AgentMailStore;
  provider: FakeAgentProvider;
  runtime: AgentRuntime;
  clock: FakeClock;
  env: EnvMap;
  /** Env vars a child process (MCP stdio/http entry points) needs to talk to the same fake server. */
  childEnv: Record<string, string>;
  dispose(): Promise<void>;
}

export async function setupAgentEnv(opts: SetupAgentOptions = {}): Promise<AgentTestEnv> {
  const ownDir = opts.dir === undefined;
  const dir = opts.dir ?? makeTempDir('agent');
  const password = randomSecret();
  const server = new AgentFakeJmapServer({ username: 'owner@example.test', password, ...(opts.fakeOptions ?? {}) });
  let store: AgentStore | null = null;
  let runtime: AgentRuntime | null = null;
  try {
    await server.start();
    opts.seed?.(server);
    const rawConfig = agentRawConfig(server, dir, opts.agent);
    const config = parseConfig(rawConfig, { configPath: join(dir, 'config.json'), baseDir: dir });
    const parsedAgent = parseAgentConfig(rawConfig.agent, config.ai, { needsReplyLabel: config.briefing.needsReplyLabel });
    const agentConfig: AgentConfig = { ...parsedAgent, ...(opts.agentConfig ?? {}) };
    const env: EnvMap = {
      ...(opts.env ?? {}),
      [TEST_JMAP_USER_ENV]: server.username,
      [TEST_JMAP_PASS_ENV]: password,
    };
    const mail = createJmapAgentMailStore(config, env, opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {});
    store = new AgentStore(join(dir, 'agent.db'));
    const provider = new FakeAgentProvider({ model: 'fake-model', turns: opts.turns ?? [], ...(opts.respond ? { respond: opts.respond } : {}) });
    const clock: FakeClock = opts.now ? { now: opts.now, advance: () => undefined, set: () => undefined } : makeClock(opts.clockStart);
    runtime = new AgentRuntime({
      config,
      agent: agentConfig,
      mail,
      store,
      provider,
      now: () => clock.now(),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      allowPrivateUnsubscribeHosts: opts.allowPrivateUnsubscribeHosts ?? true,
      timers: opts.timers ?? false,
      bulwark: opts.bulwark ?? null,
    });
    const childEnv: Record<string, string> = {
      [TEST_JMAP_USER_ENV]: server.username,
      [TEST_JMAP_PASS_ENV]: password,
    };
    const result: AgentTestEnv = {
      dir,
      server,
      config,
      agentConfig,
      rawConfig,
      store,
      mail,
      provider,
      runtime,
      clock,
      env,
      childEnv,
      async dispose() {
        try {
          runtime?.close();
        } catch {
          /* ignore */
        }
        try {
          store?.close();
        } catch {
          /* ignore */
        }
        await server.stop();
        if (ownDir) cleanupDir(dir);
      },
    };
    return result;
  } catch (err) {
    try {
      runtime?.close();
    } catch {
      /* ignore */
    }
    try {
      store?.close();
    } catch {
      /* ignore */
    }
    await server.stop().catch(() => undefined);
    if (ownDir) cleanupDir(dir);
    throw err;
  }
}

/** Parse a tool result's fenced JSON payload (the `{...}` between the fence markers), or null. */
export function fencedJson(content: string): Record<string, any> | null {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1)) as Record<string, any>;
  } catch {
    return null;
  }
}
