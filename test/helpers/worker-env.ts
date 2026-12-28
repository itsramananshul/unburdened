// Test helper: a worker context wired to the in-process fake JMAP server, a temp
// database and a deterministic FakeProvider. Everything runs on 127.0.0.1 with
// made-up accounts; no real mail server or AI endpoint is ever contacted.

import { join } from 'node:path';
import { parseConfig, type AppConfig, type EnvMap, type FakeRuleConfig } from '../../src/config.ts';
import { FakeProvider } from '../../src/classify/fake.ts';
import type { ClassifierProvider } from '../../src/classify/provider.ts';
import { JmapMailStore } from '../../src/backends/jmap/store.ts';
import { emailContentHash } from '../../src/mail/email.ts';
import { Store } from '../../src/store/store.ts';
import { createWorkerContext, ruleHeaderNames, type WorkerContext } from '../../src/worker/context.ts';
import { FakeJmapServer } from './fake-jmap-server.ts';
import { cleanupDir, makeTempDir, randomSecret } from './tmp.ts';

export const TEST_JMAP_USER_ENV = 'TEST_JMAP_USER';
export const TEST_JMAP_PASS_ENV = 'TEST_JMAP_PASS';

/** Small label hierarchy used by most worker tests (mirrors the example config's shape). */
export const BASE_LABELS: Record<string, unknown> = {
  keywordPrefix: '$label:',
  defaultMinConfidence: 0.7,
  maxLabelsPerEmail: 6,
  categories: [
    {
      id: 'career',
      name: 'Career',
      description: 'Jobs, internships and recruiting.',
      children: [
        { id: 'interviews', name: 'Interviews', description: 'Interview invitations and scheduling.' },
        { id: 'offers', name: 'Offers', description: 'Offer letters and negotiations.' },
      ],
    },
    {
      id: 'development',
      name: 'Development',
      description: 'Software development.',
      children: [{ id: 'ci-failures', name: 'CI Failures', description: 'Failed builds and pipelines.' }],
    },
    {
      id: 'finance',
      name: 'Finance',
      description: 'Money matters.',
      children: [{ id: 'receipts', name: 'Receipts', description: 'Purchase receipts.' }],
    },
    { id: 'newsletters', name: 'Newsletters', description: 'Newsletters and digests.' },
  ],
  crossCutting: [
    { id: 'urgent', name: 'Urgent', description: 'Needs attention very soon.', minConfidence: 0.8 },
    { id: 'needs-reply', name: 'Needs Reply', description: 'The reader is expected to reply.' },
    { id: 'waiting', name: 'Waiting', description: 'Waiting on someone else to act.' },
    { id: 'fyi', name: 'FYI', description: 'Informational only; no action needed.' },
  ],
};

export function baseRawConfig(server: FakeJmapServer, dir: string, fakeRules: FakeRuleConfig[] = []): Record<string, any> {
  return {
    jmap: {
      baseUrl: server.baseUrl,
      auth: { type: 'basic', userEnv: TEST_JMAP_USER_ENV, passEnv: TEST_JMAP_PASS_ENV },
      reconcileIntervalMs: 600000,
      reconnectMinMs: 20,
      reconnectMaxMs: 100,
    },
    ai: {
      provider: 'fake',
      model: 'fake-model',
      promptVersion: 'test-1',
      maxBodyChars: 4000,
      fake: { rules: fakeRules },
    },
    labels: structuredClone(BASE_LABELS),
    rules: [],
    apply: { mirrorMailboxes: true, mailboxRoot: 'AI' },
    worker: { dbPath: join(dir, 'unburdened.db'), maxAttempts: 3, retryBaseMs: 10, retryMaxMs: 100 },
    backfill: { batchSize: 5, reportDir: join(dir, 'reports'), sampleSize: 3 },
    corrections: { fewShotLimit: 8 },
  };
}

export interface Creds {
  username: string;
  password: string;
}

export interface ContextOptions {
  provider?: ClassifierProvider;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  env?: EnvMap;
  log?: (line: string) => void;
  fetch?: typeof fetch;
}

export function fakeProviderFor(config: AppConfig): FakeProvider {
  return new FakeProvider({
    rules: config.ai.fake?.rules ?? [],
    priorityRules: config.ai.fake?.priorityRules ?? [],
    followUpRules: config.ai.fake?.followUpRules ?? [],
    model: config.ai.model,
    ...(config.ai.fake?.briefing !== undefined ? { briefing: config.ai.fake.briefing } : {}),
  });
}

export function makeContext(config: AppConfig, creds: Creds, opts: ContextOptions = {}): WorkerContext {
  const mail = new JmapMailStore({
    baseUrl: config.jmap.baseUrl,
    auth: { type: 'basic', username: creds.username, password: creds.password },
    reconnectMinMs: config.jmap.reconnectMinMs,
    reconnectMaxMs: config.jmap.reconnectMaxMs,
  });
  const store = new Store(config.worker.dbPath);
  const provider = opts.provider ?? fakeProviderFor(config);
  return createWorkerContext({
    config,
    mail,
    store,
    provider,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
}

export interface TestEnv {
  dir: string;
  server: FakeJmapServer;
  config: AppConfig;
  provider: FakeProvider;
  ctx: WorkerContext;
  creds: Creds;
  env: EnvMap;
  /** Open another context on the same database (e.g. after closing the first one, or with a different provider). */
  newContext(opts?: ContextOptions): WorkerContext;
  dispose(): Promise<void>;
}

export interface SetupEnvOptions {
  fakeRules?: FakeRuleConfig[];
  rules?: unknown[];
  mutate?: (raw: Record<string, any>, dir: string, server: FakeJmapServer) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Fetch implementation for the notification webhook (the fake provider makes no network calls). */
  fetch?: typeof fetch;
  /** Extra environment variables (secrets for tests only; fake values). */
  env?: EnvMap;
  /** Capture worker log lines. */
  log?: (line: string) => void;
  /** Seed emails before the context is returned. */
  seed?: (server: FakeJmapServer) => void;
}

export async function setupTestEnv(opts: SetupEnvOptions = {}): Promise<TestEnv> {
  const dir = makeTempDir('worker');
  const creds: Creds = { username: 'worker@example.test', password: randomSecret() };
  const server = new FakeJmapServer(creds);
  await server.start();
  try {
    opts.seed?.(server);
    const raw = baseRawConfig(server, dir, opts.fakeRules ?? []);
    if (opts.rules) raw.rules = opts.rules;
    opts.mutate?.(raw, dir, server);
    const config = parseConfig(raw, { configPath: join(dir, 'config.json'), baseDir: dir });
    const provider = fakeProviderFor(config);
    const envMap: EnvMap = { ...opts.env, [TEST_JMAP_USER_ENV]: creds.username, [TEST_JMAP_PASS_ENV]: creds.password };
    const fetchOpt = opts.fetch ? { fetch: opts.fetch } : {};
    const ctx = makeContext(config, creds, {
      provider,
      env: envMap,
      ...fetchOpt,
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
    const env: TestEnv = {
      dir,
      server,
      config,
      provider,
      ctx,
      creds,
      env: envMap,
      newContext(o: ContextOptions = {}) {
        return makeContext(config, creds, { env: envMap, ...fetchOpt, ...o });
      },
      async dispose() {
        ctx.store.close();
        await server.stop();
        cleanupDir(dir);
      },
    };
    return env;
  } catch (err) {
    await server.stop();
    cleanupDir(dir);
    throw err;
  }
}

/** Content hash of an email as the worker computes it (same headers as processJob). */
export async function emailHashOf(ctx: WorkerContext, emailId: string): Promise<string> {
  const res = await ctx.mail.getEmails([emailId], { headers: ruleHeaderNames(ctx.config) });
  const email = res.emails[0];
  if (!email) throw new Error(`email ${emailId} not found on the fake server`);
  return emailContentHash(email);
}

/** Enqueue one classification job for an email that exists on the server. */
export async function enqueueEmailJob(ctx: WorkerContext, runId: number, emailId: string): Promise<{ id: number; hash: string; created: boolean; revived: boolean; adopted: boolean }> {
  const hash = await emailHashOf(ctx, emailId);
  const res = ctx.store.enqueueJob({ emailId, contentHash: hash, runId, maxAttempts: ctx.config.worker.maxAttempts, now: ctx.now() });
  return { ...res, hash };
}

/** Build a fake clock + sleep pair whose sleep advances the clock (for retry/backoff tests). */
export function fakeClock(start = 1_000_000_000_000): { now: () => number; sleep: (ms: number) => Promise<void>; advance: (ms: number) => void; sleeps: number[] } {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}
