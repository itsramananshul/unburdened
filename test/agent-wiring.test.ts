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

test('cli: agent commands name the missing token variable and are listed in the usage', async (t) => {
  const dir = makeTempDir('agent-cli');
  t.after(() => cleanupDir(dir));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(rawConfig(dir)), 'utf8');
  for (const command of ['agent-api', 'agent-mcp']) {
    let err = '';
    const code = await runCli([command, '--config', path], { env: {}, stdout: () => {}, stderr: (s) => void (err += s) });
    assert.equal(code, 1);
    assert.match(err, /UNBURDENED_AGENT_TOKEN is not set/);
    assert.ok(USAGE.includes(`unburdened ${command}`));
  }
});
