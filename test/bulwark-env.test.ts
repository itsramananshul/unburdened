// Bulwark tag sync can be switched on and overridden with UNBURDENED_BULWARK_* environment
// variables, so a Docker deployment needs no config file edit. A set variable wins over the
// config file; an invalid URL is warned about and ignored.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BULWARK_SERVER_URL_ENV,
  BULWARK_URL_ENV,
  BULWARK_USERNAME_ENV,
  configWarnings,
  parseConfig,
} from '../src/config.ts';
import { bulwarkFromConfig } from '../src/agent/runtime.ts';
import { agentRawConfig, TEST_JMAP_PASS_ENV, TEST_JMAP_USER_ENV } from './helpers/agent-fakes.ts';
import { FakeBulwark } from './helpers/fake-bulwark.ts';

const USER = 'owner@example.test';
const PASS = 'not-a-real-password';
const JMAP = 'https://mail.example.test';

function baseRaw(extra: Record<string, unknown> = {}): Record<string, any> {
  return { ...agentRawConfig({ baseUrl: JMAP, username: USER } as any, '.'), ...extra };
}

function parseEnv(raw: Record<string, unknown>, env: Record<string, string>) {
  return parseConfig(raw, { configPath: 'x.json', baseDir: '.', env });
}

const ids = (s: Record<string, unknown> | null) => ((s?.emailKeywords as any[]) ?? []).map((t) => t.id);

test('bulwark env: UNBURDENED_BULWARK_URL enables the sync without a config section', async () => {
  const bw = new FakeBulwark({ username: USER, password: PASS, serverUrl: JMAP, settings: { emailKeywords: [] } });
  await bw.start();
  try {
    const env = { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS, [BULWARK_URL_ENV]: bw.url };
    const config = parseEnv(baseRaw(), env);
    assert.equal(config.bulwark.enabled, true);
    assert.equal(config.bulwark.url, bw.url);
    assert.equal(config.bulwark.serverUrl, JMAP);
    assert.equal(config.bulwark.username, '');

    const sync = bulwarkFromConfig(config, env);
    assert.ok(sync);
    assert.deepEqual(await sync.ensureTags(['receipts']), { status: 'added', tags: ['receipts'] });
    assert.deepEqual(ids(bw.settings), ['receipts']);

    // A config parsed without env vars still gets the override where the runtime is built.
    const bare = parseConfig(baseRaw(), { configPath: 'x.json', baseDir: '.' });
    assert.equal(bare.bulwark.enabled, false);
    const runtimeSync = bulwarkFromConfig(bare, env);
    assert.ok(runtimeSync);
    assert.deepEqual(await runtimeSync.ensureTags(['bills']), { status: 'added', tags: ['bills'] });
    assert.deepEqual(ids(bw.settings), ['receipts', 'bills']);
  } finally {
    await bw.stop();
  }
});

test('bulwark env: env url, username and serverUrl win over the config file', async () => {
  const oldBw = new FakeBulwark({ username: 'old@example.test', password: PASS, serverUrl: JMAP, settings: { emailKeywords: [] } });
  const newBw = new FakeBulwark({ username: 'Owner@example.test', password: PASS, serverUrl: JMAP, settings: { emailKeywords: [] } });
  await oldBw.start();
  await newBw.start();
  try {
    const raw = baseRaw({ bulwark: { url: oldBw.url, username: 'old@example.test' } });
    const env = {
      [TEST_JMAP_USER_ENV]: USER,
      [TEST_JMAP_PASS_ENV]: PASS,
      [BULWARK_URL_ENV]: `${newBw.url}/`,
      [BULWARK_USERNAME_ENV]: 'Owner@example.test',
      [BULWARK_SERVER_URL_ENV]: `${JMAP}/`,
    };
    const config = parseEnv(raw, env);
    assert.equal(config.bulwark.enabled, true);
    assert.equal(config.bulwark.url, newBw.url);
    assert.equal(config.bulwark.username, 'Owner@example.test');
    assert.equal(config.bulwark.serverUrl, JMAP);

    const sync = bulwarkFromConfig(config, env);
    assert.ok(sync);
    assert.deepEqual(await sync.ensureTags(['receipts']), { status: 'added', tags: ['receipts'] });
    assert.deepEqual(ids(newBw.settings), ['receipts']);
    assert.equal(oldBw.signIns, 0);
    assert.equal(oldBw.posts.length, 0);
    assert.deepEqual(ids(oldBw.settings), []);
  } finally {
    await oldBw.stop();
    await newBw.stop();
  }
});

test('bulwark env: an invalid UNBURDENED_BULWARK_URL is ignored with a warning', () => {
  const safeEnv = { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS };

  for (const [value, expected] of [
    ['ftp://webmail.example.test', /must use https or http/],
    ['https://user:pass@webmail.example.test', /must not contain credentials/],
    ['not a url', /must be a valid URL/],
  ] as const) {
    const config = parseEnv(baseRaw(), { ...safeEnv, [BULWARK_URL_ENV]: value });
    assert.equal(config.bulwark.enabled, false);
    assert.equal(config.bulwark.url, '');
    const warnings = configWarnings(config);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], expected);
    assert.match(warnings[0], new RegExp(`${BULWARK_URL_ENV}.*ignoring the environment override`));
    assert.equal(bulwarkFromConfig(config, { ...safeEnv, [BULWARK_URL_ENV]: value }), null);
  }

  // An invalid env URL does not break a working config-file section either.
  const configured = parseEnv(
    baseRaw({ bulwark: { url: 'https://webmail.example.test', username: 'Owner@example.test' } }),
    { ...safeEnv, [BULWARK_URL_ENV]: 'ftp://webmail.example.test' },
  );
  assert.equal(configured.bulwark.enabled, true);
  assert.equal(configured.bulwark.url, 'https://webmail.example.test');
  assert.equal(configured.bulwark.username, 'Owner@example.test');
  assert.match(configWarnings(configured)[0], /ignoring the environment override/);

  // An invalid server URL is ignored too; the default JMAP address is kept.
  const badServer = parseEnv(baseRaw(), {
    ...safeEnv,
    [BULWARK_URL_ENV]: 'https://webmail.example.test',
    [BULWARK_SERVER_URL_ENV]: 'https://user:pass@mail.example.test',
  });
  assert.equal(badServer.bulwark.enabled, true);
  assert.equal(badServer.bulwark.serverUrl, JMAP);
  assert.ok(configWarnings(badServer).some((w) => w.includes(BULWARK_SERVER_URL_ENV) && /ignoring the environment override/.test(w)));
});

test('bulwark env: with no Bulwark env vars behaviour is unchanged', () => {
  const base = baseRaw();
  const bare = parseConfig(base, { configPath: 'x.json', baseDir: '.' });
  assert.equal(bare.bulwark.enabled, false);
  assert.equal(bare.bulwark.url, '');
  assert.equal(bare.bulwark.serverUrl, '');
  assert.equal(bare.bulwark.username, '');
  assert.deepEqual(configWarnings(bare), []);
  assert.equal(bulwarkFromConfig(bare, { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS }), null);

  // Blank values count as unset.
  const blank = parseEnv(base, { [BULWARK_URL_ENV]: '  ', [BULWARK_USERNAME_ENV]: '', [BULWARK_SERVER_URL_ENV]: ' ' });
  assert.deepEqual(blank.bulwark, bare.bulwark);
  assert.deepEqual(configWarnings(blank), []);

  // A config-file bulwark section is used as before when no Bulwark env var is set.
  const raw = baseRaw({ bulwark: { url: 'https://webmail.example.test', username: 'Owner@example.test', serverUrl: 'https://mail.example.test' } });
  const plain = parseConfig(raw, { configPath: 'x.json', baseDir: '.' });
  const withJmapEnv = parseEnv(raw, { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS });
  assert.deepEqual(withJmapEnv.bulwark, plain.bulwark);
  assert.equal(plain.bulwark.enabled, true);
  assert.equal(plain.bulwark.url, 'https://webmail.example.test');
  assert.equal(plain.bulwark.username, 'Owner@example.test');
  assert.equal(plain.bulwark.serverUrl, 'https://mail.example.test');
  assert.ok(bulwarkFromConfig(plain, { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS }));
});
