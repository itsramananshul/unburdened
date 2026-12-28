// Tags the agent uses are added to the Bulwark tag list (Bulwark's synced settings), only ever
// added, never removed, other settings kept; when Bulwark can't be updated the mail is still
// tagged and the result says why.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig } from '../src/config.ts';
import { createBulwarkTagSync, bulwarkTagLabel, BULWARK_DEFAULT_TAGS } from '../src/integrations/bulwark.ts';
import { bulwarkFromConfig } from '../src/agent/runtime.ts';
import { agentRawConfig, fencedJson, setupAgentEnv, TEST_JMAP_PASS_ENV, TEST_JMAP_USER_ENV, type AgentTestEnv } from './helpers/agent-fakes.ts';
import { FakeBulwark, mergeLikeBulwark } from './helpers/fake-bulwark.ts';

const USER = 'owner@example.test';
const PASS = 'not-a-real-password';
const JMAP = 'https://mail.example.test';

async function withBulwark(
  settings: Record<string, unknown> | null,
  fn: (env: AgentTestEnv, bw: FakeBulwark) => Promise<void>,
  opts: { syncEnabled?: boolean; password?: string } = {},
): Promise<void> {
  const bw = new FakeBulwark({ username: USER, password: PASS, serverUrl: JMAP, settings, ...(opts.syncEnabled !== undefined ? { syncEnabled: opts.syncEnabled } : {}) });
  await bw.start();
  const sync = createBulwarkTagSync({ url: bw.url, serverUrl: JMAP, username: USER, password: opts.password ?? PASS, now: () => 1_900_000_000_000 });
  const env = await setupAgentEnv({ bulwark: sync });
  try {
    await fn(env, bw);
  } finally {
    await env.dispose();
    await bw.stop();
  }
}

async function run(env: AgentTestEnv, name: string, args: Record<string, unknown>) {
  const res = await env.runtime.callTool(name, args, { approved: true, conversationId: null, userContext: { userMessages: [] } });
  assert.equal(res.isError, false, res.content);
  return fencedJson(res.content)!.result as Record<string, any>;
}

const ids = (s: Record<string, unknown> | null) => ((s?.emailKeywords as any[]) ?? []).map((t) => t.id);

test('bulwark tags: add_tag adds the tag once, keeps every other tag and setting, and stamps only emailKeywords', async () => {
  const stored = {
    theme: 'dark',
    emailKeywords: [...BULWARK_DEFAULT_TAGS, { id: 'work', label: 'Work', color: 'blue' }],
    settingsModifiedAt: { theme: 1_000, emailKeywords: 2_000 },
    explicitSettings: ['theme'],
  };
  await withBulwark(structuredClone(stored), async (env, bw) => {
    const m1 = env.server.addEmail({ from: 'shop@example.test', subject: 'Receipt 1', text: 'x' });
    const m2 = env.server.addEmail({ from: 'shop@example.test', subject: 'Receipt 2', text: 'x' });
    const r1 = await run(env, 'add_tag', { email_id: m1, tag: 'receipts' });
    assert.deepEqual(r1.bulwark, { status: 'added', tags: ['receipts'] });
    assert.ok(env.server.snapshot(m1).keywords.includes('$label:receipts'));
    assert.deepEqual(ids(bw.settings), [...BULWARK_DEFAULT_TAGS.map((t) => t.id), 'work', 'receipts']);
    assert.deepEqual((bw.settings!.emailKeywords as any[]).at(-1), { id: 'receipts', label: 'Receipts', color: 'gray' });
    assert.equal(bw.settings!.theme, 'dark');
    assert.deepEqual(bw.settings!.settingsModifiedAt, { theme: 1_000, emailKeywords: 1_900_000_000_000 });
    assert.deepEqual(bw.settings!.explicitSettings, ['theme', 'emailKeywords']);

    // Second email, same tag: nothing written.
    const r2 = await run(env, 'add_tag', { email_id: m2, tag: 'receipts' });
    assert.deepEqual(r2.bulwark, { status: 'already_there' });
    assert.equal(bw.posts.length, 1);

    // An open browser tab with the old list saves later: the newer stamp keeps the new tag.
    const staleTab = { ...stored, theme: 'light', settingsModifiedAt: { theme: 3_000, emailKeywords: 2_000 } };
    bw.settings = mergeLikeBulwark(bw.settings, staleTab);
    assert.ok(ids(bw.settings).includes('receipts'));
    assert.equal(bw.settings!.theme, 'light');
  });
});

test('bulwark tags: create_tag, add_label and bulk add_tag also add their tags; nested ids add the parent', async () => {
  await withBulwark({ emailKeywords: [] }, async (env, bw) => {
    const c = await run(env, 'create_tag', { tag: 'work/clients' });
    assert.deepEqual(c.bulwark, { status: 'added', tags: ['work', 'work/clients'] });
    assert.deepEqual((bw.settings!.emailKeywords as any[]).map((t) => t.label), ['Work', 'Clients']);

    const m1 = env.server.addEmail({ from: 'news@example.test', subject: 'Digest', text: 'x' });
    const l = await run(env, 'add_label', { email_id: m1, label: 'newsletters' });
    assert.equal(l.bulwark.status, 'added');

    for (let i = 0; i < 3; i++) env.server.addEmail({ from: 'bills@example.test', subject: `Bill ${i}`, text: 'x' });
    const b = await run(env, 'bulk_apply', { search: { from: 'bills@example.test' }, action: { type: 'add_tag', tag: 'bills' } });
    assert.deepEqual(b.bulwark, { status: 'added', tags: ['bills'] });
    assert.deepEqual(ids(bw.settings), ['work', 'work/clients', 'newsletters', 'bills']);
  });
});

test('bulwark tags: stored settings without a tag list start from Bulwark\'s built-in tags', async () => {
  await withBulwark({ theme: 'dark' }, async (env, bw) => {
    const r = await run(env, 'create_tag', { tag: 'receipts' });
    assert.equal(r.bulwark.status, 'added');
    assert.deepEqual(ids(bw.settings), [...BULWARK_DEFAULT_TAGS.map((t) => t.id), 'receipts']);
    assert.equal(bw.settings!.theme, 'dark');
  });
});

test('bulwark tags: no stored settings, sync off or a wrong login change nothing in Bulwark and still tag the mail', async () => {
  await withBulwark(null, async (env, bw) => {
    const m1 = env.server.addEmail({ from: 'a@example.test', subject: 'S', text: 'x' });
    const r = await run(env, 'add_tag', { email_id: m1, tag: 'receipts' });
    assert.equal(r.bulwark.status, 'skipped');
    assert.match(r.bulwark.reason, /no saved settings/);
    assert.equal(bw.posts.length, 0);
    assert.equal(bw.settings, null);
    assert.ok(env.server.snapshot(m1).keywords.includes('$label:receipts'));
  });
  await withBulwark({ emailKeywords: [] }, async (env, bw) => {
    const r = await run(env, 'create_tag', { tag: 'receipts' });
    assert.match(r.bulwark.reason, /settings sync is off/);
    assert.equal(bw.posts.length, 0);
  }, { syncEnabled: false });
  await withBulwark({ emailKeywords: [] }, async (env, bw) => {
    const r = await run(env, 'create_tag', { tag: 'receipts' });
    assert.match(r.bulwark.reason, /sign-in failed/);
    assert.ok(!JSON.stringify(r).includes('wrong-password'));
    assert.equal(bw.posts.length, 0);
  }, { password: 'wrong-password' });
});

test('bulwark tags: without a bulwark section nothing is added to tool results', async () => {
  const env = await setupAgentEnv();
  try {
    const r = await run(env, 'create_tag', { tag: 'receipts' });
    assert.equal(r.bulwark, undefined);
  } finally {
    await env.dispose();
  }
});

test('bulwark tags: labels from ids, and config parsing', () => {
  assert.equal(bulwarkTagLabel('receipts'), 'Receipts');
  assert.equal(bulwarkTagLabel('work/needs-reply'), 'Needs reply');

  const base = agentRawConfig({ baseUrl: 'http://127.0.0.1:1', username: USER } as any, '.');
  const ok = parseConfig({ ...base, bulwark: { url: 'https://webmail.example.test/' } }, { configPath: 'x.json', baseDir: '.' });
  assert.equal(ok.bulwark.enabled, true);
  assert.equal(ok.bulwark.url, 'https://webmail.example.test');
  assert.equal(ok.bulwark.serverUrl, ok.jmap.baseUrl.replace(/\/+$/, ''));
  assert.equal(ok.bulwark.username, '');
  const named = parseConfig({ ...base, bulwark: { url: 'https://webmail.example.test', username: ' Me@Example.test ' } }, { configPath: 'x.json', baseDir: '.' });
  assert.equal(named.bulwark.username, 'Me@Example.test');
  assert.throws(() => parseConfig({ ...base, bulwark: { url: 'https://webmail.example.test', username: ' ' } }, { configPath: 'x.json', baseDir: '.' }), /bulwark\.username/);
  assert.equal(parseConfig(base, { configPath: 'x.json', baseDir: '.' }).bulwark.enabled, false);
  assert.throws(() => parseConfig({ ...base, bulwark: { url: 'https://u:p@webmail.example.test' } }, { configPath: 'x.json', baseDir: '.' }), /must not contain credentials/);
  assert.throws(() => parseConfig({ ...base, bulwark: {} }, { configPath: 'x.json', baseDir: '.' }), /bulwark\.url/);
});

test('bulwark tags: bulwark.username signs in with the spelling Bulwark keeps the settings under', async () => {
  // Bulwark files settings under the login as typed; here the browser typed capitals.
  const bw = new FakeBulwark({ username: 'Owner@example.test', password: PASS, serverUrl: JMAP, settings: { emailKeywords: [] } });
  await bw.start();
  try {
    const base = agentRawConfig({ baseUrl: JMAP, username: USER } as any, '.');
    const env = { [TEST_JMAP_USER_ENV]: USER, [TEST_JMAP_PASS_ENV]: PASS };
    const plain = bulwarkFromConfig(parseConfig({ ...base, bulwark: { url: bw.url } }, { configPath: 'x.json', baseDir: '.' }), env)!;
    assert.equal((await plain.ensureTags(['receipts'])).status, 'skipped');
    const named = bulwarkFromConfig(parseConfig({ ...base, bulwark: { url: bw.url, username: 'Owner@example.test' } }, { configPath: 'x.json', baseDir: '.' }), env)!;
    assert.deepEqual(await named.ensureTags(['receipts']), { status: 'added', tags: ['receipts'] });
    assert.deepEqual(ids(bw.settings), ['receipts']);
  } finally {
    await bw.stop();
  }
});
