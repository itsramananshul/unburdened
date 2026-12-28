// The agent, api, mcp and imap config keys and the agent-api / agent-mcp commands.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { runCli, USAGE } from '../src/cli.ts';
import { ConfigError, configWarnings, parseConfig } from '../src/config.ts';
import { baseRawConfig } from './helpers/worker-env.ts';
import { cleanupDir, makeTempDir, randomSecret } from './helpers/tmp.ts';
import { waitFor } from './helpers/util.ts';

const rawConfig = (dir: string) => baseRawConfig({ baseUrl: 'http://127.0.0.1:9' } as any, dir);

function errorsOf(raw: unknown): string {
  try {
    parseConfig(raw);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.errors.join('\n');
  }
  return '';
}

test('config: agent, api and mcp have defaults and are not reported as unknown keys', () => {
  const plain = parseConfig(rawConfig('.'));
  assert.equal(plain.agent.provider, 'fake');
  assert.equal(plain.api.port, 8787);
  assert.equal(plain.mcp.path, '/mcp');
  assert.equal(plain.imap, null);

  const raw = rawConfig('.');
  raw.agent = { maxSteps: 3 };
  raw.api = { port: 9001, tokenEnv: 'TEST_API_TOKEN' };
  raw.mcp = { port: 0, path: '/tools' };
  raw.briefing = { enabled: false, needsReplyLabel: 'waiting' };
  const config = parseConfig(raw);
  assert.equal(config.agent.maxSteps, 3);
  assert.equal(config.agent.needsReplyLabel, 'waiting');
  assert.equal(config.api.tokenEnv, 'TEST_API_TOKEN');
  assert.equal(config.mcp.path, '/tools');
  assert.deepEqual(configWarnings(config), []);
});

test('config: agent, api and mcp errors are all collected', () => {
  const raw = rawConfig('.');
  raw.agent = { maxSteps: 0 };
  raw.api = { host: '0.0.0.0' };
  raw.mcp = { path: 'nope' };
  const errors = errorsOf(raw);
  assert.match(errors, /agent\.maxSteps/);
  assert.match(errors, /api\.host/);
  assert.match(errors, /mcp\.path/);

  const bad = rawConfig('.');
  bad.ai = { provider: 'openai-compatible' };
  assert.match(errorsOf(bad), /ai\.baseUrl is required[\s\S]*agent\.baseUrl is required/);
});

test('config: imap replaces jmap and is validated', () => {
  const raw = rawConfig('.');
  delete raw.jmap;
  raw.imap = { host: 'imap.example.test', auth: { type: 'bearer' } };
  const config = parseConfig(raw);
  assert.equal(config.imap!.security, 'tls');
  assert.equal(config.imap!.port, null);
  assert.deepEqual(config.imap!.auth, { type: 'bearer', userEnv: 'UNBURDENED_IMAP_USER', tokenEnv: 'UNBURDENED_IMAP_TOKEN' });
  assert.match(config.imap!.indexPath, /unburdened-imap\.db$/);

  raw.imap = { host: 'imap.example.test', security: 'none' };
  assert.match(errorsOf(raw), /loopback[\s\S]*imap\.auth/);
  const both = rawConfig('.');
  both.imap = { host: '127.0.0.1', auth: { type: 'basic' } };
  assert.match(errorsOf(both), /either jmap or imap/);
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

for (const command of ['agent-api', 'agent-mcp'] as const) {
  test(`cli: ${command} prints only its URL, serves with the token and stops cleanly`, async (t) => {
    const dir = makeTempDir('agent-cli');
    t.after(() => cleanupDir(dir));
    const port = await freePort();
    const raw = rawConfig(dir);
    raw.api = { port, tokenEnv: 'TEST_API_TOKEN' };
    raw.mcp = { port: 0, tokenEnv: 'TEST_MCP_TOKEN' };
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify(raw), 'utf8');
    const token = randomSecret();
    const tokenEnv = command === 'agent-api' ? 'TEST_API_TOKEN' : 'TEST_MCP_TOKEN';

    let out = '';
    let err = '';
    const stop = new AbortController();
    const io = {
      env: { TEST_JMAP_USER: 'u', TEST_JMAP_PASS: 'p', [tokenEnv]: token } as Record<string, string>,
      stdout: (s: string) => void (out += s),
      stderr: (s: string) => void (err += s),
      stopSignal: stop.signal,
    };
    const done = runCli([command, '--config', path], io);
    t.after(async () => {
      stop.abort();
      await done;
    });
    await waitFor(() => out.endsWith('\n') || err !== '');
    assert.equal(err, '');
    const url = out.trimEnd();
    assert.match(url, command === 'agent-api' ? new RegExp(`^http://127\\.0\\.0\\.1:${port}$`) : /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    const target = command === 'agent-api' ? `${url}/v1/health` : url;
    assert.equal((await fetch(target)).status, 401);
    const authed = await fetch(target, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(authed.status, command === 'agent-api' ? 200 : 405);
    await authed.arrayBuffer();

    stop.abort();
    assert.equal(await done, 0, err);
    await assert.rejects(fetch(target));
    assert.equal(out, `${url}\n`);
    assert.ok(!(out + err).includes(token));
  });
}

async function serveSetup(dir: string) {
  const raw = rawConfig(dir);
  const port = await freePort();
  raw.api = { port, tokenEnv: 'TEST_API_TOKEN' };
  raw.mcp = { port: 0, tokenEnv: 'TEST_MCP_TOKEN' };
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(raw), 'utf8');
  const env = { TEST_JMAP_USER: 'u', TEST_JMAP_PASS: 'p', TEST_API_TOKEN: randomSecret(), TEST_MCP_TOKEN: randomSecret() };
  return { raw, port, path, env };
}

test('cli: serve starts the API and MCP on one runtime with a shared approval queue', async (t) => {
  const dir = makeTempDir('serve-cli');
  t.after(() => cleanupDir(dir));
  const { path, env } = await serveSetup(dir);
  let out = '';
  let err = '';
  const stop = new AbortController();
  const done = runCli(['serve', '--config', path], {
    env,
    stdout: (s) => void (out += s),
    stderr: (s) => void (err += s),
    stopSignal: stop.signal,
  });
  t.after(async () => {
    stop.abort();
    await done;
  });
  await waitFor(() => out.split('\n').length === 3 || err !== '');
  // Without UNBURDENED_ADMIN_PASSWORD the agent runs and the dashboard says why it did not start.
  assert.equal(err, 'dashboard: not started: UNBURDENED_ADMIN_PASSWORD is not set\n');
  const [api, mcp] = out.split('\n') as [string, string];
  assert.match(api, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(mcp, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

  const called = await fetch(mcp, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TEST_MCP_TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'empty_trash', arguments: {} } }),
  });
  assert.equal(called.status, 200);
  assert.match(await called.text(), /pending_approval/);

  const headers = { Authorization: `Bearer ${env.TEST_API_TOKEN}` };
  const listed = await (await fetch(`${api}/v1/actions`, { headers })).text();
  assert.match(listed, /empty_trash/);
  const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(listed)![0];
  const rejected = await fetch(`${api}/v1/actions/${id}/reject`, { method: 'POST', headers });
  assert.equal(rejected.status, 200);
  await rejected.arrayBuffer();

  stop.abort();
  assert.equal(await done, 0, err);
  await assert.rejects(fetch(api));
  await assert.rejects(fetch(mcp));
  assert.equal(out, `${api}\n${mcp}\n`);
  assert.ok(!out.includes(env.TEST_API_TOKEN) && !out.includes(env.TEST_MCP_TOKEN));
});

test('cli: serve closes the API again when the MCP server cannot start', async (t) => {
  const dir = makeTempDir('serve-cli');
  t.after(() => cleanupDir(dir));
  const { raw, port, path, env } = await serveSetup(dir);
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
  t.after(() => void taken.close());
  raw.mcp.port = (taken.address() as AddressInfo).port;
  writeFileSync(path, JSON.stringify(raw), 'utf8');

  let out = '';
  let err = '';
  const code = await runCli(['serve', '--config', path], { env, stdout: (s) => void (out += s), stderr: (s) => void (err += s) });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /EADDRINUSE/);
  await assert.rejects(fetch(`http://127.0.0.1:${port}`));
});

test('cli: agent commands name the missing token variable and are listed in the usage', async (t) => {
  const dir = makeTempDir('agent-cli');
  t.after(() => cleanupDir(dir));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(rawConfig(dir)), 'utf8');
  for (const command of ['serve', 'agent-api', 'agent-mcp']) {
    let err = '';
    const code = await runCli([command, '--config', path], { env: {}, stdout: () => {}, stderr: (s) => void (err += s) });
    assert.equal(code, 1);
    assert.match(err, /UNBURDENED_AGENT_TOKEN is not set/);
    assert.ok(USAGE.includes(`unburdened ${command}`));
  }
});
