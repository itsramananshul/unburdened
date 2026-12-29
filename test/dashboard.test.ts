// Tests for the web dashboard: sign-in, the Origin check, secret handling, config saves,
// preview, undo and setup mode. Everything runs on 127.0.0.1 against the in-process fake JMAP
// server and the fake model; every password and key is made up.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { closeMailStore } from '../src/backends/index.ts';
import { runCli } from '../src/cli.ts';
import { parseConfig, type EnvMap } from '../src/config.ts';
import { SecretStore, SecretStoreError, SECRETS_FILE_NAME } from '../src/dashboard/secrets.ts';
import { startDashboard, type DashboardHandle } from '../src/dashboard/server.ts';
import { Supervisor } from '../src/dashboard/supervisor.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { FakeJmapServer } from './helpers/fake-jmap-server.ts';
import { cleanupDir, makeTempDir, randomSecret } from './helpers/tmp.ts';
import { waitFor } from './helpers/util.ts';
import { baseRawConfig, makeContext, TEST_JMAP_PASS_ENV, TEST_JMAP_USER_ENV } from './helpers/worker-env.ts';

const ADMIN = 'test-admin-password';
const SECRET_KEY = 'test-secret-key-0123456789';
const TOKEN_ENV = 'TEST_AGENT_TOKEN';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

/** A browser stand-in: keeps the session cookie, sends a same-origin Origin header, records every body. */
class Client {
  readonly base: string;
  cookie = '';
  readonly bodies: string[] = [];
  constructor(base: string) {
    this.base = base;
  }
  async req(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; origin?: string | null } = {}): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (opts.origin !== null) headers.Origin = opts.origin ?? this.base;
    if (this.cookie) headers.Cookie = this.cookie;
    let body: string | undefined;
    if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    Object.assign(headers, opts.headers);
    const res = await fetch(this.base + path, { method, headers, redirect: 'manual', ...(body !== undefined ? { body } : {}) });
    const text = await res.text();
    this.bodies.push(text);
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
  async signIn(password = ADMIN): Promise<Reply> {
    return this.req('POST', '/api/login', { body: { password } });
  }
}

interface Fixture {
  dir: string;
  configPath: string;
  secretsPath: string;
  server: FakeJmapServer;
  creds: { username: string; password: string };
  sup: Supervisor;
  dash: DashboardHandle;
  client: Client;
  logs: string[];
  raw: Record<string, any>;
}

interface FixtureOptions {
  writeConfig?: boolean;
  mutate?: (raw: Record<string, any>) => void;
  fakeRules?: Parameters<typeof baseRawConfig>[2];
  /** Put the fake mailbox login in the container env (otherwise it must be saved on the Connections page). */
  envCreds?: boolean;
  seed?: (server: FakeJmapServer) => void;
  now?: () => number;
}

async function startFixture(t: TestContext, opts: FixtureOptions = {}): Promise<Fixture> {
  const dir = makeTempDir('dash');
  const creds = { username: 'owner@example.test', password: randomSecret() };
  const server = new FakeJmapServer(creds);
  await server.start();
  opts.seed?.(server);
  const configPath = join(dir, 'config.json');
  const raw = baseRawConfig(server, dir, opts.fakeRules ?? []);
  raw.api = { port: await freePort(), tokenEnv: TOKEN_ENV };
  raw.mcp = { port: 0, tokenEnv: TOKEN_ENV };
  opts.mutate?.(raw);
  if (opts.writeConfig !== false) writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
  const secretsPath = join(dir, SECRETS_FILE_NAME);
  const secrets = SecretStore.open(secretsPath, SECRET_KEY);
  const baseEnv: EnvMap = opts.envCreds ? { [TEST_JMAP_USER_ENV]: creds.username, [TEST_JMAP_PASS_ENV]: creds.password } : {};
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  const sup = new Supervisor({ configPath, baseEnv, secrets, log });
  const dash = await startDashboard({ supervisor: sup, adminPassword: ADMIN, host: '127.0.0.1', port: 0, log, ...(opts.now ? { now: opts.now } : {}) });
  t.after(async () => {
    await sup.stop();
    await dash.close();
    await server.stop();
    cleanupDir(dir);
  });
  await sup.start();
  return { dir, configPath, secretsPath, server, creds, sup, dash, client: new Client(dash.url), logs, raw };
}

function assertSecurityHeaders(r: Reply): void {
  const csp = r.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'/);
  assert.ok(!csp.includes('unsafe-inline'), 'no inline script or style allowed');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
}

// ---------- sign-in ----------

test('dashboard: without a session only /healthz, the sign-in page and its assets answer', async (t) => {
  const { client } = await startFixture(t);

  const health = await client.req('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.text, 'ok', 'the health check reveals nothing');
  assertSecurityHeaders(health);

  const login = await client.req('GET', '/login');
  assert.equal(login.status, 200);
  assert.match(login.headers.get('content-type') ?? '', /text\/html/);
  assert.match(login.text, /Less email\. More human\./);
  assert.ok(!/<script>|<script[^>]*>[^<]/.test(login.text), 'no inline script');
  assertSecurityHeaders(login);
  for (const asset of ['app.css', 'login.js', 'favicon.svg']) {
    assert.equal((await client.req('GET', `/assets/${asset}`)).status, 200, asset);
  }
  const font = await client.req('GET', '/assets/fonts/inter-variable.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  assert.equal((await client.req('GET', '/assets/fonts/nope.woff2')).status, 404);
  assert.equal((await client.req('GET', '/assets/app.html')).status, 404, 'pages are not served as assets');
  const traversal = await client.req('GET', '/assets/../server.ts');
  assert.ok(traversal.status === 401 || traversal.status === 404, `path traversal refused (${traversal.status})`);
  assert.ok(!traversal.text.includes('startDashboard'));

  const root = await client.req('GET', '/');
  assert.equal(root.status, 303);
  assert.equal(root.headers.get('location'), '/login');
  assert.ok(!root.text.includes('<html'), 'the app page is not sent before sign-in');

  for (const [method, path] of [
    ['GET', '/api/status'],
    ['GET', '/api/session'],
    ['GET', '/api/connections'],
    ['GET', '/api/settings'],
    ['GET', '/api/activity'],
    ['POST', '/api/settings'],
    ['POST', '/api/connections'],
    ['POST', '/api/connections/test-mail'],
    ['POST', '/api/preview'],
    ['POST', '/api/agent-token'],
    ['POST', '/api/runs/1/undo'],
  ] as const) {
    const r = await client.req(method, path, method === 'POST' ? { body: {} } : {});
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.equal(r.json?.error, 'Sign in first.');
  }
  // A made-up cookie is not a session.
  client.cookie = 'unburdened_session=made-up-session-id';
  assert.equal((await client.req('GET', '/api/status')).status, 401);
});

test('dashboard: a wrong password is refused and rate-limited; the right one signs in and sign-out ends it', async (t) => {
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const f = await startFixture(t, { now: () => clock });
  const { client } = f;

  for (let i = 0; i < 5; i++) {
    const r = await client.signIn('not-the-password');
    assert.equal(r.status, 401, `attempt ${i + 1}`);
    assert.equal(client.cookie, '');
  }
  const limited = await client.signIn('not-the-password');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await client.signIn()).status, 429, 'even the right password waits while limited');
  assert.equal(client.cookie, '');
  assert.ok(f.logs.some((l) => l.includes('failed sign-in from 127.0.0.1')));
  assert.ok(!f.logs.join('').includes('not-the-password'), 'tried passwords are never logged');
  assert.equal((await client.req('POST', '/api/login', { body: { password: 123 } })).status, 429);

  clock += 16 * 60 * 1000;
  const ok = await client.signIn();
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^unburdened_session=[A-Za-z0-9_-]{40,};/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\//);
  assert.ok(!/Secure/.test(cookie), 'plain http on 127.0.0.1 gets no Secure flag');

  const status = await client.req('GET', '/api/status');
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assertSecurityHeaders(status);
  const page = await client.req('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /Unburdened/);
  assert.equal((await client.req('GET', '/login')).status, 303, 'signed-in users skip the sign-in page');

  // Sessions expire when idle.
  clock += 13 * 60 * 60 * 1000;
  assert.equal((await client.req('GET', '/api/status')).status, 401, 'idle session expired');
  assert.equal((await client.signIn()).status, 200);

  const out = await client.req('POST', '/api/logout');
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);
  const stale = client.cookie;
  assert.equal(stale, '');
  assert.equal((await client.req('GET', '/api/status')).status, 401);

  // With secureCookies (or behind HTTPS) the cookie is Secure.
  const secureDash = await startDashboard({ supervisor: f.sup, adminPassword: ADMIN, host: '127.0.0.1', port: 0, secureCookies: true });
  t.after(() => secureDash.close());
  const secure = await new Client(secureDash.url).signIn();
  assert.equal(secure.status, 200);
  assert.match(secure.headers.get('set-cookie') ?? '', /; Secure/);
});

test('dashboard: state-changing requests from another origin are refused', async (t) => {
  const f = await startFixture(t);
  const { client } = f;
  assert.equal((await client.signIn()).status, 200);
  const before = readFileSync(f.configPath, 'utf8');
  const change = { sections: { worker: { enabled: true } } };

  assert.equal((await client.req('POST', '/api/settings', { body: change, origin: 'http://evil.example' })).status, 403);
  assert.equal((await client.req('POST', '/api/settings', { body: change, origin: 'null' })).status, 403);
  assert.equal((await client.req('POST', '/api/settings', { body: change, origin: null })).status, 403, 'no Origin and no Referer');
  assert.equal(
    (await client.req('POST', '/api/settings', { body: change, origin: null, headers: { Referer: 'http://evil.example/page' } })).status,
    403,
  );
  assert.equal((await client.req('POST', '/api/logout', { origin: 'http://evil.example' })).status, 403);
  assert.equal((await client.req('POST', '/api/agent-token', { body: {}, origin: 'http://evil.example' })).status, 403);
  // Not JSON (what a cross-site form would send) is refused too.
  const form = await fetch(`${client.base}/api/settings`, {
    method: 'POST',
    headers: { Origin: client.base, Cookie: client.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'sections=1',
  });
  assert.equal(form.status, 415);
  await form.arrayBuffer();
  assert.equal(readFileSync(f.configPath, 'utf8'), before, 'nothing was saved');
  assert.equal((await client.req('GET', '/api/status')).status, 200, 'still signed in');
  // The same request from the dashboard's own origin works.
  assert.equal((await client.req('POST', '/api/settings', { body: change })).status, 200);
});

// ---------- secrets ----------

test('dashboard: saved secrets never come back in any response, the config file or the log', async (t) => {
  const f = await startFixture(t);
  const { client, creds } = f;
  const aiKey = `sk-test-${randomSecret()}`;
  const wrongPassword = `wrong-${randomSecret()}`;
  assert.equal((await client.signIn()).status, 200);

  const form = { mailUrl: f.server.baseUrl, username: creds.username, password: creds.password, aiApiKey: aiKey, ownerEmail: 'owner@example.test', timezone: 'UTC' };
  const configBefore = readFileSync(f.configPath, 'utf8');
  const bad = await client.req('POST', '/api/connections', { body: { ...form, ownerEmail: 'not-an-email' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.json.fieldErrors.ownerEmail);
  assert.equal(readFileSync(f.configPath, 'utf8'), configBefore, 'a refused save writes nothing');
  assert.equal(SecretStore.open(f.secretsPath, SECRET_KEY).names().length, 0, 'and saves no secret');

  const saved = await client.req('POST', '/api/connections', { body: form });
  assert.equal(saved.status, 200, saved.text);
  const conn = await client.req('GET', '/api/connections');
  assert.equal(conn.json.password.saved, true);
  assert.equal(conn.json.aiKey.saved, true);
  assert.equal(conn.json.password.fromEnv, false);

  const mail = await client.req('POST', '/api/connections/test-mail', { body: {} });
  assert.equal(mail.json.ok, true, mail.text);
  const refused = await client.req('POST', '/api/connections/test-mail', { body: { password: wrongPassword } });
  assert.equal(refused.json.ok, false);
  assert.equal((await client.req('POST', '/api/connections/test-ai', { body: {} })).json.ok, true);

  // The agent token is shown once, when it is created; creating another replaces it.
  const first = await client.req('POST', '/api/agent-token', { body: {} });
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.json.names, [TOKEN_ENV]);
  const status = await client.req('GET', '/api/status');
  assert.equal(status.json.agent.state, 'running', status.text);
  assert.equal(status.json.agent.token.saved, true);
  const second = await client.req('POST', '/api/agent-token', { body: {} });
  assert.notEqual(second.json.token, first.json.token);
  const tokenBodies = new Set([first.text, second.text]);

  for (const path of ['/api/status', '/api/connections', '/api/settings', '/api/activity', '/api/session']) {
    assert.equal((await client.req('GET', path)).status, 200, path);
  }
  await client.req('POST', '/api/preview', { body: { limit: 5 } });

  const hidden = { mailPassword: creds.password, aiKey, wrongPassword, admin: ADMIN, secretKey: SECRET_KEY, token1: first.json.token, token2: second.json.token };
  for (const body of client.bodies) {
    for (const [what, value] of Object.entries(hidden)) {
      if (tokenBodies.has(body) && (what === 'token1' || what === 'token2')) continue;
      assert.ok(!body.includes(value), `a response contains the ${what}: ${body.slice(0, 200)}`);
    }
  }
  const config = readFileSync(f.configPath, 'utf8');
  const log = f.logs.join('');
  const rawSecrets = readFileSync(f.secretsPath);
  for (const [what, value] of Object.entries(hidden)) {
    assert.ok(!config.includes(value), `config.json contains the ${what}`);
    assert.ok(!log.includes(value), `the log contains the ${what}`);
    assert.ok(!rawSecrets.includes(value), `the secrets file contains the ${what} in plain text`);
  }
  assert.ok(config.includes(TEST_JMAP_PASS_ENV), 'the config keeps only the variable name');
  assert.ok(!rawSecrets.includes(TEST_JMAP_PASS_ENV), 'even the names are encrypted');

  assert.throws(() => SecretStore.open(f.secretsPath, 'a-different-secret-key'), SecretStoreError);
  const reopened = SecretStore.open(f.secretsPath, SECRET_KEY);
  assert.equal(reopened.get(TEST_JMAP_PASS_ENV), creds.password);
  assert.equal(reopened.get('UNBURDENED_API_KEY'), aiKey);
  assert.equal(reopened.get(TOKEN_ENV), second.json.token);
  assert.equal(JSON.stringify(reopened).includes(creds.password), false);
  if (process.platform !== 'win32') assert.equal(statSync(f.secretsPath).mode & 0o777, 0o600);
});

// ---------- sorting / settings ----------

test('dashboard: settings are validated before saving; a good save is atomic and keeps a .bak', async (t) => {
  const f = await startFixture(t);
  const { client } = f;
  assert.equal((await client.signIn()).status, 200);
  const original = readFileSync(f.configPath, 'utf8');

  const empty = await client.req('POST', '/api/settings', { body: { sections: { labels: { categories: [] } } } });
  assert.equal(empty.status, 400);
  assert.ok(Array.isArray(empty.json.errors) && empty.json.errors.length > 0, empty.text);
  const badRule = await client.req('POST', '/api/settings', { body: { sections: { rules: [{ id: 'x', labels: ['no-such-label'], match: { from: 'a@example.test' } }] } } });
  assert.equal(badRule.status, 400);
  assert.ok(badRule.json.errors.some((e: string) => /no-such-label/.test(e)), badRule.text);
  assert.equal((await client.req('POST', '/api/settings', { body: { sections: { jmap: { baseUrl: 'http://evil.example' } } } })).status, 400);
  assert.equal((await client.req('POST', '/api/settings', { body: { sections: { rules: 'all' } } })).status, 400);
  assert.equal(readFileSync(f.configPath, 'utf8'), original, 'refused saves write nothing');
  assert.equal(existsSync(`${f.configPath}.bak`), false);

  // Only `enabled` is taken from the worker section; its paths cannot be changed from the browser.
  const workerSave = await client.req('POST', '/api/settings', { body: { sections: { worker: { enabled: false, dbPath: '/etc/x' } } } });
  assert.equal(workerSave.status, 200, workerSave.text);
  assert.ok(!readFileSync(f.configPath, 'utf8').includes('/etc/x'));
  assert.equal(readFileSync(`${f.configPath}.bak`, 'utf8'), original);

  const before = readFileSync(f.configPath, 'utf8');
  const rule = { id: 'news-sender', labels: ['newsletters'], match: { from: 'news@example.test' } };
  const filing = { rules: [{ id: 'receipts', folder: 'Receipts', labels: ['finance/receipts'], action: 'move', approved: false }] };
  const good = await client.req('POST', '/api/settings', { body: { sections: { rules: [rule], filing } } });
  assert.equal(good.status, 200, good.text);

  const after = readFileSync(f.configPath, 'utf8');
  assert.ok(after.includes('news-sender'));
  assert.equal(readFileSync(`${f.configPath}.bak`, 'utf8'), before, 'the previous file is kept as .bak');
  assert.deepEqual(readdirSync(f.dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
  const parsed = parseConfig(JSON.parse(after), { configPath: f.configPath, baseDir: f.dir });
  assert.equal(parsed.filing.rules[0]!.approved, false);
  const settings = await client.req('GET', '/api/settings');
  assert.equal(settings.json.valid, true);
  assert.equal(settings.json.sections.rules[0].id, 'news-sender');
  assert.deepEqual(Object.keys(settings.json.sections.worker), ['enabled'], 'paths in the worker section stay private');
});

test('dashboard: a refused save leaves the config file and .bak untouched', async (t) => {
  const f = await startFixture(t);
  const { client } = f;
  assert.equal((await client.signIn()).status, 200);
  const original = readFileSync(f.configPath);
  const r = await client.req('POST', '/api/settings', { body: { sections: { autoDrafts: { enabled: true } } } });
  assert.equal(r.status, 400, r.text);
  assert.ok(r.json.errors.some((e: string) => /autoDrafts\.from/.test(e)), r.text);
  assert.ok(readFileSync(f.configPath).equals(original));
  assert.equal(existsSync(`${f.configPath}.bak`), false);
  assert.deepEqual(readdirSync(f.dir).filter((n) => n.endsWith('.tmp')), []);
});

// ---------- preview ----------

const SORTING_RULES = [
  { when: { subject: 'receipt' }, labels: [{ label: 'finance/receipts', confidence: 0.95 }] },
  { when: { from: 'news@example.com' }, labels: [{ label: 'newsletters', confidence: 0.95 }] },
];

function withFilingAndArchive(raw: Record<string, any>): void {
  raw.apply = { mirrorMailboxes: false, mailboxRoot: 'AI' };
  raw.filing = { rules: [{ id: 'receipts', folder: 'Receipts', labels: ['finance/receipts'], action: 'move', approved: true }] };
  raw.autoArchive = { rules: [{ id: 'news', approved: true, labels: ['newsletters'] }] };
}

test('dashboard: preview shows labels, folders and archiving without changing anything', async (t) => {
  const ids: string[] = [];
  const f = await startFixture(t, {
    envCreds: true,
    fakeRules: SORTING_RULES,
    mutate: withFilingAndArchive,
    seed: (server) => {
      ids.push(server.addEmail({ from: 'shop@example.com', subject: 'Your receipt', text: 'Paid 12 EUR.' }));
      ids.push(server.addEmail({ from: 'news@example.com', subject: 'Weekly digest', text: 'News.' }));
      ids.push(server.addEmail({ from: 'friend@example.com', subject: 'Lunch?', text: 'Free on Friday?' }));
    },
  });
  const { client, server } = f;
  assert.equal((await client.signIn()).status, 200);
  const snapshots = JSON.stringify(ids.map((id) => server.snapshot(id)));
  server.resetMutatingCalls();

  assert.equal((await client.req('POST', '/api/preview', { body: { limit: 0 } })).status, 400);
  assert.equal((await client.req('POST', '/api/preview', { body: { limit: 51 } })).status, 400);
  const r = await client.req('POST', '/api/preview', { body: { limit: 10 } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.nothingChanged, true);
  assert.equal(r.json.items.length, 3);

  const receipt = r.json.items.find((i: any) => i.subject === 'Your receipt');
  assert.ok(receipt.labels.some((l: any) => l.id === 'finance/receipts'), r.text);
  assert.deepEqual(receipt.folders.map((x: any) => [x.folder, x.willAct]), [['Receipts', true]]);
  assert.equal(receipt.archive, null);
  const news = r.json.items.find((i: any) => i.subject === 'Weekly digest');
  assert.equal(news.archive?.willAct, true, r.text);
  const lunch = r.json.items.find((i: any) => i.subject === 'Lunch?');
  assert.deepEqual(lunch.folders, []);
  assert.match(lunch.from, /friend@example\.com/);

  assert.equal(server.mutatingCalls, 0, 'no JMAP set call was made');
  assert.equal(JSON.stringify(ids.map((id) => server.snapshot(id))), snapshots);
  assert.equal(server.findMailboxByPath(['Receipts']) ?? null, null, 'no folder was created');
  const store = f.sup.openStore()!;
  try {
    assert.equal(store.listRuns(50).length, 0, 'no run was recorded');
  } finally {
    store.close();
  }
});

// ---------- activity / undo ----------

test('dashboard: Activity lists what the worker did and its Undo button restores the email', async (t) => {
  const f = await startFixture(t, { envCreds: true, fakeRules: SORTING_RULES, mutate: withFilingAndArchive });
  const { client, server, creds } = f;

  // Let the worker code file one email, as the running worker would.
  const config = parseConfig(structuredClone(f.raw), { configPath: f.configPath, baseDir: f.dir });
  const ctx = makeContext(config, creds, { env: { [TEST_JMAP_USER_ENV]: creds.username, [TEST_JMAP_PASS_ENV]: creds.password } });
  let id = '';
  try {
    assert.equal((await new SyncEngine(ctx).runCycle()).status, 'done');
    id = server.addEmail({ from: 'shop@example.com', subject: 'Your receipt', text: 'Paid 12 EUR.' });
    assert.equal((await new SyncEngine(ctx).runCycle()).status, 'done');
  } finally {
    await closeMailStore(ctx.mail);
    ctx.store.close();
  }
  const folder = server.findMailboxByPath(['Receipts'])!;
  assert.deepEqual(server.snapshot(id).mailboxIds, [folder.id]);

  assert.equal((await client.signIn()).status, 200);
  const activity = await client.req('GET', '/api/activity');
  assert.equal(activity.status, 200, activity.text);
  const email = activity.json.emails.find((e: any) => e.emailId === id);
  assert.ok(email, activity.text);
  assert.equal(email.subject, 'Your receipt');
  assert.ok(email.actions.some((a: any) => a.kind === 'filed' && /Receipts/.test(a.text)), activity.text);
  const run = activity.json.runs.find((r: any) => r.kind === 'file');
  assert.ok(run?.undoable, activity.text);

  const undone = await client.req('POST', `/api/runs/${run.id}/undo`, { body: {} });
  assert.equal(undone.status, 200, undone.text);
  assert.equal(undone.json.ok, true);
  assert.equal(undone.json.restored, 1);
  assert.deepEqual(server.snapshot(id).mailboxIds, [server.inboxId], 'back in the Inbox');

  const again = await client.req('GET', '/api/activity');
  const after = again.json.runs.find((r: any) => r.id === run.id);
  assert.equal(after.undone, true);
  assert.equal(after.undoable, false);
  assert.equal((await client.req('POST', '/api/runs/999999/undo', { body: {} })).status, 409);
});

// ---------- serve: setup mode and no dashboard ----------

test('serve: with no config the dashboard runs in setup mode and the agent and worker wait', async (t) => {
  const dir = makeTempDir('dash-setup');
  const creds = { username: 'owner@example.test', password: randomSecret() };
  const server = new FakeJmapServer(creds);
  await server.start();
  const env: EnvMap = { UNBURDENED_ADMIN_PASSWORD: ADMIN, UNBURDENED_SECRET_KEY: SECRET_KEY, UNBURDENED_DATA_DIR: dir, UNBURDENED_DASHBOARD_PORT: '0' };
  let out = '';
  let err = '';
  const stop = new AbortController();
  const done = runCli(['serve'], { env, stdout: (s) => void (out += s), stderr: (s) => void (err += s), stopSignal: stop.signal });
  t.after(async () => {
    stop.abort();
    await done;
    await server.stop();
    cleanupDir(dir);
  });
  await waitFor(() => out.includes('\n') && err.includes('setup mode'), 5000, 'dashboard url');
  const url = out.split('\n')[0]!;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(err, /dashboard: listening on http:\/\/127\.0\.0\.1:\d+/);
  const configPath = join(dir, 'config.json');
  assert.equal(existsSync(configPath), false);

  const client = new Client(url);
  assert.equal((await client.signIn()).status, 200);
  const status = await client.req('GET', '/api/status');
  assert.equal(status.json.setupMode, true);
  assert.equal(status.json.configExists, false);
  assert.equal(status.json.agent.state, 'waiting');
  assert.equal(status.json.worker.state, 'waiting');

  const early = await client.req('POST', '/api/settings', { body: { sections: { worker: { enabled: true } } } });
  assert.equal(early.status, 400);
  assert.match(early.json.error, /Connections page first/);
  assert.equal(existsSync(configPath), false, 'nothing is written before the connections are set');

  const aiKey = `sk-test-${randomSecret()}`;
  const saved = await client.req('POST', '/api/connections', {
    body: {
      mailUrl: server.baseUrl,
      username: creds.username,
      password: creds.password,
      aiBaseUrl: 'http://127.0.0.1:9/v1',
      aiModel: 'test-model',
      aiApiKey: aiKey,
      ownerEmail: 'owner@example.test',
      timezone: 'Europe/Berlin',
    },
  });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(existsSync(configPath));
  assert.ok(existsSync(join(dir, SECRETS_FILE_NAME)));
  const ready = await client.req('GET', '/api/status');
  assert.equal(ready.json.setupMode, false, ready.text);
  assert.equal(ready.json.worker.state, 'off', 'the worker stays off until it is switched on');
  assert.equal(ready.json.agent.state, 'waiting', 'the agent waits for a token');
  assert.equal((await client.req('POST', '/api/connections/test-mail', { body: {} })).json.ok, true);

  stop.abort();
  assert.equal(await done, 0, err);
  for (const value of [creds.password, aiKey, ADMIN, SECRET_KEY]) {
    assert.ok(!out.includes(value) && !err.includes(value));
    assert.ok(!readFileSync(configPath, 'utf8').includes(value));
    assert.ok(!client.bodies.some((b) => b.includes(value)));
  }
});

test('serve: without an admin password (or secret key) the agent runs but the dashboard does not', async (t) => {
  const dir = makeTempDir('dash-off');
  t.after(() => cleanupDir(dir));
  const creds = { username: 'owner@example.test', password: randomSecret() };
  const server = new FakeJmapServer(creds);
  await server.start();
  t.after(() => server.stop());
  const raw = baseRawConfig(server, dir);
  raw.api = { port: await freePort(), tokenEnv: TOKEN_ENV };
  raw.mcp = { port: 0, tokenEnv: TOKEN_ENV };
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(raw), 'utf8');
  const dashPort = await freePort();
  const base: EnvMap = {
    [TEST_JMAP_USER_ENV]: creds.username,
    [TEST_JMAP_PASS_ENV]: creds.password,
    [TOKEN_ENV]: randomSecret(),
    UNBURDENED_DASHBOARD_PORT: String(dashPort),
  };
  const cases: [EnvMap, string][] = [
    [{ ...base, UNBURDENED_SECRET_KEY: SECRET_KEY }, 'UNBURDENED_ADMIN_PASSWORD is not set'],
    [{ ...base, UNBURDENED_ADMIN_PASSWORD: ADMIN }, 'UNBURDENED_SECRET_KEY is not set'],
  ];
  for (const [env, why] of cases) {
    let out = '';
    let err = '';
    const stop = new AbortController();
    const done = runCli(['serve', '--config', configPath], { env, stdout: (s) => void (out += s), stderr: (s) => void (err += s), stopSignal: stop.signal });
    try {
      await waitFor(() => out.split('\n').length === 3 || /error/.test(err), 5000, 'agent urls');
      assert.equal(err, `dashboard: not started: ${why}\n`);
      const [api, mcp] = out.split('\n') as [string, string];
      assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.match(mcp, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const agent = await fetch(`${api}/v1/actions`, { headers: { Authorization: `Bearer ${env[TOKEN_ENV]}` } });
      assert.equal(agent.status, 200, 'the agent API answers');
      await agent.arrayBuffer();
      await assert.rejects(fetch(`http://127.0.0.1:${dashPort}/healthz`), 'no dashboard is listening');
    } finally {
      stop.abort();
      assert.equal(await done, 0, err);
    }
  }
});
