import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCli, USAGE, type CliIO } from '../src/cli.ts';
import type { FakeRuleConfig } from '../src/config.ts';
import { baseRawConfig, setupTestEnv } from './helpers/worker-env.ts';
import { cleanupDir, makeTempDir } from './helpers/tmp.ts';

const REPO_ROOT = resolve('.');
const CLI_ENTRY = resolve('src/cli.ts');

const RULES: FakeRuleConfig[] = [
  { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9, reason: 'mentions interview' }] },
  { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.88 }] },
];

interface Captured {
  io: CliIO;
  out: string;
  err: string;
}

function fakeIo(overrides: Partial<CliIO> = {}): Captured {
  const c: Captured = {
    out: '',
    err: '',
    io: {
      stdout: (s) => {
        c.out += s;
      },
      stderr: (s) => {
        c.err += s;
      },
      env: {},
      ...overrides,
    },
  };
  return c;
}

function openAiConfigRaw(
  overrides: {
    baseUrl?: string;
    model?: string;
    auth?: unknown;
    apiKeyEnv?: string | null;
    allowedBaseUrls?: string[] | null;
    allowedModelPrefixes?: string[] | null;
  } = {},
): Record<string, any> {
  const ai: Record<string, any> = {
    provider: 'openai-compatible',
    baseUrl: overrides.baseUrl ?? 'https://ai.example.com/v1',
    model: overrides.model ?? 'vendor/chat-1',
    apiKeyEnv: overrides.apiKeyEnv === undefined ? 'UNBURDENED_API_KEY' : overrides.apiKeyEnv,
    promptVersion: '1',
  };
  const allowedBaseUrls = overrides.allowedBaseUrls === undefined ? ['https://ai.example.com/v1'] : overrides.allowedBaseUrls;
  const allowedModelPrefixes = overrides.allowedModelPrefixes === undefined ? ['vendor/'] : overrides.allowedModelPrefixes;
  if (allowedBaseUrls !== null) ai.allowedBaseUrls = allowedBaseUrls;
  if (allowedModelPrefixes !== null) ai.allowedModelPrefixes = allowedModelPrefixes;
  return {
    jmap: {
      baseUrl: 'http://127.0.0.1:18080',
      auth: overrides.auth ?? { type: 'basic', userEnv: 'UNBURDENED_JMAP_USER', passEnv: 'UNBURDENED_JMAP_PASS' },
    },
    ai,
    labels: {
      categories: [
        {
          id: 'career',
          name: 'Career',
          description: 'Jobs.',
          children: [{ id: 'interviews', name: 'Interviews', description: 'Interview invites.' }],
        },
      ],
      crossCutting: [{ id: 'urgent', name: 'Urgent', description: 'Time sensitive.' }],
    },
  };
}

function fakeProviderConfigRaw(): Record<string, any> {
  return {
    jmap: {
      baseUrl: 'http://127.0.0.1:18080',
      auth: { type: 'basic', userEnv: 'UNBURDENED_JMAP_USER', passEnv: 'UNBURDENED_JMAP_PASS' },
    },
    ai: { provider: 'fake', model: 'fake-model', promptVersion: 'test-1', fake: { rules: [] } },
    labels: {
      categories: [{ id: 'career', name: 'Career', description: 'Jobs.', children: [{ id: 'interviews', name: 'Interviews', description: 'Interview invites.' }] }],
      crossCutting: [{ id: 'urgent', name: 'Urgent', description: 'Time sensitive.' }],
    },
  };
}

function writeJson(dir: string, name: string, data: unknown): string {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  return p;
}

test('cli: help and unknown commands', async () => {
  for (const argv of [[], ['help'], ['--help'], ['-h'], ['sync', '--help']]) {
    const c = fakeIo();
    const code = await runCli(argv, c.io);
    assert.equal(code, 0, `argv ${argv.join(' ')}`);
    assert.equal(c.out, USAGE + '\n');
    assert.equal(c.err, '');
  }

  const unknown = fakeIo();
  assert.equal(await runCli(['frobnicate'], unknown.io), 2);
  assert.match(unknown.err, /error: unknown command "frobnicate"/);
  assert.match(unknown.err, /Usage:/);
  assert.equal(unknown.out, '');

  const missingConfigValue = fakeIo();
  assert.equal(await runCli(['--config'], missingConfigValue.io), 1);
  assert.match(missingConfigValue.err, /--config requires a path/);
});

test('cli: check-config with a valid AI config reports env vars as set and never prints secret values', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const cfgPath = writeJson(dir, 'config.json', openAiConfigRaw());
  const c = fakeIo({
    env: {
      UNBURDENED_JMAP_USER: 'dummy-user-VALUE-111',
      UNBURDENED_JMAP_PASS: 'dummy-pass-SECRET-222',
      UNBURDENED_API_KEY: 'sk-dummy-SECRET-333',
    },
  });
  const code = await runCli(['check-config', '--config', cfgPath], c.io);
  assert.equal(code, 0, c.err);
  assert.match(c.out, new RegExp(`^Config: ${cfgPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(c.out, /^ {2}JMAP: http:\/\/127\.0\.0\.1:18080 \(basic auth, env UNBURDENED_JMAP_USER \+ UNBURDENED_JMAP_PASS\)$/m);
  assert.match(c.out, /^ {2}AI: openai-compatible at https:\/\/ai\.example\.com\/v1, model vendor\/chat-1, prompt version 1, key env UNBURDENED_API_KEY$/m);
  assert.match(c.out, /^ {2}Labels: 3 \(2 category, 1 cross-cutting\), rules: 0$/m);
  assert.match(c.out, /^ {2}Mailboxes: mirroring disabled; keywords "\$label:<label>" only$/m);
  assert.match(c.out, /^ {2}Priority: disabled$/m);
  assert.match(c.out, /^ {2}Auto-archive: disabled, rules: 0 \(no rule will act\)$/m);
  assert.match(c.out, /^ {2}Snooze: disabled$/m);
  assert.match(c.out, /^ {2}Follow-ups: disabled$/m);
  assert.match(c.out, /^ {2}Briefing: disabled$/m);
  assert.match(c.out, /^ {2}Webhook: disabled$/m);
  assert.match(c.out, /^ {2}Env UNBURDENED_JMAP_USER \(JMAP username\): set$/m);
  assert.match(c.out, /^ {2}Env UNBURDENED_JMAP_PASS \(JMAP password\): set$/m);
  assert.match(c.out, /^ {2}Env UNBURDENED_API_KEY \(AI API key\): set$/m);
  assert.match(c.out, /^Config OK$/m);
  assert.doesNotMatch(c.err, /Config check failed/);
  const everything = c.out + c.err;
  for (const secret of ['dummy-user-VALUE-111', 'dummy-pass-SECRET-222', 'sk-dummy-SECRET-333']) {
    assert.ok(!everything.includes(secret), 'secret value must never appear in output');
  }
});

test('cli: check-config without an API key env (apiKeyEnv null) needs no AI key', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const cfgPath = writeJson(dir, 'config.json', openAiConfigRaw({ apiKeyEnv: null }));
  const c = fakeIo({ env: { UNBURDENED_JMAP_USER: 'u', UNBURDENED_JMAP_PASS: 'p' } });
  const code = await runCli(['check-config', '--config', cfgPath], c.io);
  assert.equal(code, 0, c.err);
  assert.match(c.out, /^ {2}AI: openai-compatible at https:\/\/ai\.example\.com\/v1, model vendor\/chat-1, prompt version 1, no API key$/m);
  assert.doesNotMatch(c.out, /Env UNBURDENED_API_KEY/);
  assert.match(c.out, /^Config OK$/m);
});

test('cli: check-config reports missing env vars and fails', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const cfgPath = writeJson(dir, 'config.json', openAiConfigRaw());
  const c = fakeIo({ env: { UNBURDENED_JMAP_USER: 'someone' } });
  const code = await runCli(['check-config', '--config', cfgPath], c.io);
  assert.equal(code, 1);
  assert.match(c.out, /Env UNBURDENED_JMAP_USER \(JMAP username\): set/);
  assert.match(c.out, /Env UNBURDENED_JMAP_PASS \(JMAP password\): MISSING/);
  assert.match(c.out, /Env UNBURDENED_API_KEY \(AI API key\): MISSING/);
  assert.match(c.err, /Config check failed: fix the problems above\./);
  assert.doesNotMatch(c.out, /Config OK/);
});

test('cli: check-config with the fake test provider needs no AI key', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const cfgPath = writeJson(dir, 'config.json', fakeProviderConfigRaw());
  const c = fakeIo({ env: { UNBURDENED_JMAP_USER: 'u', UNBURDENED_JMAP_PASS: 'p' } });
  const code = await runCli(['check-config', '--config', cfgPath], c.io);
  assert.equal(code, 0, c.err);
  assert.match(c.out, /^ {2}AI: fake test provider \(model fake-model\); no network calls, tests only$/m);
  assert.match(c.out, /^ {2}Env UNBURDENED_API_KEY \(AI API key \(not used by the fake provider\)\): not set$/m);
  assert.match(c.out, /^Config OK$/m);
});

test('cli: check-config enforces ai.allowedBaseUrls and ai.allowedModelPrefixes when set', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const env = { UNBURDENED_JMAP_USER: 'u', UNBURDENED_JMAP_PASS: 'p', UNBURDENED_API_KEY: 'k' };

  const wrongUrlPath = writeJson(dir, 'wrong-url.json', openAiConfigRaw({ baseUrl: 'https://api.example.org/v1' }));
  const c1 = fakeIo({ env });
  assert.equal(await runCli(['check-config', '--config', wrongUrlPath], c1.io), 1);
  assert.match(c1.err, /ai\.baseUrl "https:\/\/api\.example\.org\/v1" is not allowed by ai\.allowedBaseUrls/);
  assert.doesNotMatch(c1.out, /Config OK/);

  const wrongModelPath = writeJson(dir, 'wrong-model.json', openAiConfigRaw({ model: 'gpt-4o-mini' }));
  const c2 = fakeIo({ env });
  assert.equal(await runCli(['check-config', '--config', wrongModelPath], c2.io), 1);
  assert.match(c2.err, /ai\.model "gpt-4o-mini" does not start with any prefix in ai\.allowedModelPrefixes/);
  assert.doesNotMatch(c2.out, /Config OK/);

  const emptyPrefixModelPath = writeJson(dir, 'empty-prefix-model.json', openAiConfigRaw({ model: 'vendor/' }));
  const c3 = fakeIo({ env });
  assert.deepEqual(await runCli(['check-config', '--config', emptyPrefixModelPath], c3.io), 1);
  assert.match(c3.err, /does not start with any prefix in ai\.allowedModelPrefixes/);

  const missingModelPath = writeJson(dir, 'missing-model.json', openAiConfigRaw({ model: '' }));
  const c3b = fakeIo({ env });
  assert.equal(await runCli(['check-config', '--config', missingModelPath], c3b.io), 1);
  assert.match(c3b.err, /ai\.model must be a non-empty string/);

  // Allow-lists are optional: without them any http(s) endpoint and model is accepted.
  const openPath = writeJson(dir, 'open.json', openAiConfigRaw({ baseUrl: 'https://api.example.org/v1', model: 'gpt-4o-mini', allowedBaseUrls: null, allowedModelPrefixes: null }));
  const cOpen = fakeIo({ env });
  assert.equal(await runCli(['check-config', '--config', openPath], cOpen.io), 0, cOpen.err);
  assert.match(cOpen.out, /^ {2}AI: openai-compatible at https:\/\/api\.example\.org\/v1, model gpt-4o-mini, prompt version 1, key env UNBURDENED_API_KEY$/m);
  assert.match(cOpen.out, /^Config OK$/m);

  // A config that is not valid JSON or missing is a clean error with exit code 1.
  const c4 = fakeIo({ env });
  assert.equal(await runCli(['check-config', '--config', join(dir, 'missing.json')], c4.io), 1);
  assert.match(c4.err, /cannot read config file/);
});

test('cli: --config, UNBURDENED_CONFIG and the default unburdened.config.json in cwd', async (t) => {
  const dir = makeTempDir('cli');
  t.after(() => cleanupDir(dir));
  const env = { UNBURDENED_JMAP_USER: 'u', UNBURDENED_JMAP_PASS: 'p', UNBURDENED_API_KEY: 'k' };

  // Default path: unburdened.config.json in the working directory.
  const defaultPath = writeJson(dir, 'unburdened.config.json', openAiConfigRaw());
  const c1 = fakeIo({ env, cwd: dir });
  assert.equal(await runCli(['check-config'], c1.io), 0, c1.err);
  assert.ok(c1.out.includes(`Config: ${defaultPath}\n`));

  // --config=<path> form.
  const otherPath = writeJson(dir, 'other.json', openAiConfigRaw());
  const c2 = fakeIo({ env, cwd: dir });
  assert.equal(await runCli(['check-config', `--config=${otherPath}`], c2.io), 0, c2.err);
  assert.ok(c2.out.includes(`Config: ${otherPath}\n`));

  // UNBURDENED_CONFIG is used when --config is absent; --config still wins.
  const c3 = fakeIo({ env: { ...env, UNBURDENED_CONFIG: otherPath }, cwd: dir });
  assert.equal(await runCli(['check-config'], c3.io), 0, c3.err);
  assert.ok(c3.out.includes(`Config: ${otherPath}\n`));
  const c4 = fakeIo({ env: { ...env, UNBURDENED_CONFIG: otherPath }, cwd: dir });
  assert.equal(await runCli(['check-config', '--config', defaultPath], c4.io), 0, c4.err);
  assert.ok(c4.out.includes(`Config: ${defaultPath}\n`));

  // No config anywhere: exit 1 with a clear error.
  const emptyDir = makeTempDir('cli-empty');
  t.after(() => cleanupDir(emptyDir));
  const c5 = fakeIo({ env, cwd: emptyDir });
  assert.equal(await runCli(['check-config'], c5.io), 1);
  assert.match(c5.err, /cannot read config file/);
});

test('cli: sync --once runs a baseline cycle, then classifies a new email', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, dir } = env;
  const cfgPath = writeJson(dir, 'cli-sync.json', baseRawConfig(server, dir, RULES));

  const e1 = server.addEmail({ from: 'friend@personal.test', subject: 'Hello', text: 'Just saying hi.' });

  const c1 = fakeIo({ env: env.env });
  assert.equal(await runCli(['sync', '--once', '--config', cfgPath], c1.io), 0, c1.err);
  assert.match(c1.out, /^sync run 1 \[done\] \(initial baseline: existing mail mirrored, not labeled\)$/m);
  assert.match(c1.out, /^ {2}emails: 0 seen, 0 new, 0 updated, 0 destroyed; corrections 0; content changes 0; enqueued 0$/m);
  assert.match(c1.out, /^ {2}jobs: 0 processed, 0 applied, 0 unchanged, 0 failed, 0 dead$/m);
  assert.equal(c1.err, '');
  assert.deepEqual(server.snapshot(e1).keywords, []);
  assert.equal(server.mutatingCalls, 0);

  const e2 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: 'We would like to schedule an interview. Please reply.' });
  const c2 = fakeIo({ env: env.env });
  assert.equal(await runCli(['sync', '--once', '--config', cfgPath], c2.io), 0, c2.err);
  assert.match(c2.out, /^sync run 2 \[done\]$/m);
  assert.match(c2.out, /^ {2}emails: 1 seen, 1 new, 0 updated, 0 destroyed; corrections 0; content changes 1; enqueued 1$/m);
  assert.match(c2.out, /^ {2}jobs: 1 processed, 1 applied, 0 unchanged, 0 failed, 0 dead$/m);
  assert.deepEqual(server.snapshot(e2).keywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']));

  // Flag and environment errors.
  const bad = fakeIo({ env: env.env });
  assert.equal(await runCli(['sync', '--once', '--bogus', '--config', cfgPath], bad.io), 2);
  assert.match(bad.err, /error: unknown option --bogus/);
  const extra = fakeIo({ env: env.env });
  assert.equal(await runCli(['sync', 'extra', '--config', cfgPath], extra.io), 2);
  assert.match(extra.err, /error: unexpected argument "extra"/);
  const noEnv = fakeIo({ env: {} });
  assert.equal(await runCli(['sync', '--once', '--config', cfgPath], noEnv.io), 1);
  assert.match(noEnv.err, /error: Environment variable TEST_JMAP_USER is not set \(JMAP username\)/);
  assert.ok(!noEnv.err.includes(env.creds.password));
});

test('cli: backfill --dry-run prints the report summary, then a real backfill, runs, explain and undo', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, dir } = env;
  const cfgPath = writeJson(dir, 'cli-backfill.json', baseRawConfig(server, dir, RULES));

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: 'We would like to schedule an interview. Please reply.' });
  const e2 = server.addEmail({ from: 'friend@personal.test', subject: 'Hello', text: 'Just saying hi.' });

  // Dry run.
  const d = fakeIo({ env: env.env });
  assert.equal(await runCli(['backfill', '--dry-run', '--config', cfgPath], d.io), 0, d.err);
  assert.match(d.out, /^Backfill run 1 \(dry run; nothing was changed on the server\)$/m);
  assert.match(d.out, /^ {2}matched 2 emails, scanned 2, already classified 0, pending jobs 0$/m);
  assert.match(d.out, /^ {2}would change 1 emails; already labeled 0; no labels 1; errors 0$/m);
  assert.match(d.out, /^ {2}Labels \(emails that would get each label\):$/m);
  assert.match(d.out, /^ {4}career\/interviews +1$/m);
  assert.match(d.out, /^ {4}needs-reply +1$/m);
  assert.match(d.out, /^ {2}Samples:$/m);
  assert.match(d.out, new RegExp(`^ {6}- \\[${e1}\\] "Interview invitation" from talent@acme\\.test -> career/interviews \\(model 0\\.9\\), needs-reply \\(model 0\\.88\\)$`, 'm'));
  const reportMatch = /^ {2}Report: (.+)$/m.exec(d.out);
  assert.ok(reportMatch, 'report path printed');
  assert.ok(existsSync(reportMatch[1]));
  assert.equal(server.mutatingCalls, 0);
  assert.deepEqual(server.snapshot(e1).keywords, []);

  // Dry-run flag errors.
  const badSince = fakeIo({ env: env.env });
  assert.equal(await runCli(['backfill', '--dry-run', '--since', 'nope', '--config', cfgPath], badSince.io), 1);
  assert.match(badSince.err, /error: --since is not a valid date/);
  const badLimit = fakeIo({ env: env.env });
  assert.equal(await runCli(['backfill', '--limit', '0', '--config', cfgPath], badLimit.io), 2);
  assert.match(badLimit.err, /error: --limit must be a positive integer/);
  const badFlag = fakeIo({ env: env.env });
  assert.equal(await runCli(['backfill', '--wat', '--config', cfgPath], badFlag.io), 2);
  assert.match(badFlag.err, /error: unknown option --wat/);

  // Real backfill.
  const r = fakeIo({ env: env.env });
  assert.equal(await runCli(['backfill', '--config', cfgPath], r.io), 0, r.err);
  assert.match(r.out, /^Backfill run 2 \[done\]$/m);
  assert.match(r.out, /^ {2}matched 2 emails, scanned 2, already classified 0, enqueued 2$/m);
  assert.match(r.out, /^ {2}applied 1 change\(s\) to 1 email\(s\); failed changes 0; dead jobs 0; still queued 0$/m);
  assert.match(r.out, /^ {2}Labels applied:$/m);
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(server.snapshot(e2).keywords, []);

  // runs: newest first, with report path and summary.
  const runsOut = fakeIo({ env: env.env });
  assert.equal(await runCli(['runs', '--config', cfgPath], runsOut.io), 0, runsOut.err);
  const lines = runsOut.out.trimEnd().split('\n');
  assert.match(lines[0], /^#2 backfill \[done\] started \S+ finished \S+$/);
  assert.match(lines[1], /^ {4}summary: \{.*"applied":1.*\}$/);
  assert.match(lines[2], /^#1 backfill dry-run \[done\] started \S+ finished \S+$/);
  assert.match(lines[3], /^ {4}report: .*backfill-dryrun-1\.json$/);
  assert.match(lines[4], /^ {4}summary: \{.*"wouldChange":1.*\}$/);
  const limited = fakeIo({ env: env.env });
  assert.equal(await runCli(['runs', '--limit', '1', '--config', cfgPath], limited.io), 0, limited.err);
  assert.equal(limited.out.trimEnd().split('\n').length, 2);
  const badRunsLimit = fakeIo({ env: env.env });
  assert.equal(await runCli(['runs', '--limit', 'x', '--config', cfgPath], badRunsLimit.io), 2);
  assert.match(badRunsLimit.err, /--limit must be a positive integer/);

  // explain: reasons, model output, audit trail.
  const ex = fakeIo({ env: env.env });
  assert.equal(await runCli(['explain', e1, '--config', cfgPath], ex.io), 0, ex.err);
  assert.match(ex.out, new RegExp(`^Email ${e1}$`, 'm'));
  assert.match(ex.out, /^ {2}Subject: Interview invitation$/m);
  assert.match(ex.out, /^ {2}From: talent@acme\.test$/m);
  assert.match(ex.out, /^ {2}Accepted labels:$/m);
  assert.match(ex.out, /^ {4}- career\/interviews source=model confidence=0\.9 reason="mentions interview"$/m);
  assert.match(ex.out, /^ {4}- needs-reply source=model confidence=0\.88$/m);
  assert.match(ex.out, /^ {2}Model call: provider=fake model=fake-model promptVersion=test-1$/m);
  assert.match(ex.out, /^ {2}Apply: status=applied added=career\/interviews, needs-reply mailboxes=AI\/Career\/Interviews, AI\/Needs Reply$/m);
  assert.match(ex.out, /^Model outputs recorded:$/m);
  assert.match(ex.out, new RegExp(`^Audited changes:$`, 'm'));
  assert.match(ex.out, /^ {2}change #\d+ run=2 op=label status=applied at=\S+$/m);
  assert.match(ex.out, /^ {4}reason: source=model \{career\/interviews model confidence=0\.9 "mentions interview"\} \{needs-reply model confidence=0\.88\} model=fake\/fake-model promptVersion=test-1$/m);
  const exUnknown = fakeIo({ env: env.env });
  assert.equal(await runCli(['explain', 'M-does-not-exist', '--config', cfgPath], exUnknown.io), 0, exUnknown.err);
  assert.match(exUnknown.out, /^No local information about email M-does-not-exist\./m);
  const exUsage = fakeIo({ env: env.env });
  assert.equal(await runCli(['explain', '--config', cfgPath], exUsage.io), 2);
  assert.match(exUsage.err, /usage: unburdened explain <email-id>/);

  // undo.
  const u = fakeIo({ env: env.env });
  assert.equal(await runCli(['undo', '2', '--config', cfgPath], u.io), 0, u.err);
  assert.match(u.out, /^Undo run 3 of run 2 \[done\]$/m);
  assert.match(u.out, /^ {2}restored 1 email\(s\)$/m);
  assert.deepEqual(server.snapshot(e1).keywords, []);
  assert.deepEqual(server.snapshot(e1).mailboxIds, [server.inboxId]);
  assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']), 'mailbox kept after undo');

  const u2 = fakeIo({ env: env.env });
  assert.equal(await runCli(['undo', '2', '--config', cfgPath], u2.io), 1);
  assert.match(u2.err, /error: run 2 has already been undone/);
  const u3 = fakeIo({ env: env.env });
  assert.equal(await runCli(['undo', '3', '--config', cfgPath], u3.io), 1);
  assert.match(u3.err, /error: run 3 is an undo run and cannot be undone/);
  const u4 = fakeIo({ env: env.env });
  assert.equal(await runCli(['undo', '999', '--config', cfgPath], u4.io), 1);
  assert.match(u4.err, /error: run 999 not found/);
  for (const argv of [['undo'], ['undo', 'abc'], ['undo', '1', '2']]) {
    const ux = fakeIo({ env: env.env });
    assert.equal(await runCli([...argv, '--config', cfgPath], ux.io), 2);
    assert.match(ux.err, /usage: unburdened undo <run-id>/);
  }

  // explain after undo shows the undone label change and the undo row.
  const ex2 = fakeIo({ env: env.env });
  assert.equal(await runCli(['explain', e1, '--config', cfgPath], ex2.io), 0, ex2.err);
  assert.match(ex2.out, /op=label status=undone at=\S+ undoneByRun=3/);
  assert.match(ex2.out, /^ {2}change #\d+ run=3 op=undo status=applied at=\S+$/m);
  assert.match(ex2.out, /^ {4}undo of: source=undo undoOf=run 2 reverts=change #\d+$/m);
  assert.match(ex2.out, /^Suppressed labels \(never re-added to this email\): career\/interviews, needs-reply$/m);
});

test('cli: runs on an empty database says no runs yet', async (t) => {
  const env = await setupTestEnv();
  t.after(() => env.dispose());
  const cfgPath = writeJson(env.dir, 'cli-empty-runs.json', baseRawConfig(env.server, env.dir, []));
  const c = fakeIo({ env: env.env });
  assert.equal(await runCli(['runs', '--config', cfgPath], c.io), 0, c.err);
  assert.equal(c.out, 'No runs recorded yet.\n');
});

test('cli: the real entrypoint runs as a subprocess (help, check-config, exit codes)', async (t) => {
  const dir = makeTempDir('cli-proc');
  t.after(() => cleanupDir(dir));
  const spawnOpts = { cwd: REPO_ROOT, encoding: 'utf8' as const, windowsHide: true, stdio: 'pipe' as const };

  const help = spawnSync(process.execPath, [CLI_ENTRY, '--help'], spawnOpts);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes('Usage:'));
  assert.ok(help.stdout.includes('unburdened backfill [--dry-run]'));
  assert.equal(help.stderr, '');

  const unknown = spawnSync(process.execPath, [CLI_ENTRY, 'nope'], spawnOpts);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command "nope"/);

  const cfgPath = writeJson(dir, 'config.json', openAiConfigRaw());
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['UNBURDENED_JMAP_USER', 'UNBURDENED_JMAP_PASS', 'UNBURDENED_API_KEY', 'UNBURDENED_CONFIG']) delete baseEnv[k];

  const missing = spawnSync(process.execPath, [CLI_ENTRY, 'check-config', '--config', cfgPath], { ...spawnOpts, env: baseEnv });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stdout, /MISSING/);
  assert.match(missing.stderr, /Config check failed/);

  const secrets = { UNBURDENED_JMAP_USER: 'proc-user-SECRET-a', UNBURDENED_JMAP_PASS: 'proc-pass-SECRET-b', UNBURDENED_API_KEY: 'proc-key-SECRET-c' };
  const ok = spawnSync(process.execPath, [CLI_ENTRY, 'check-config', '--config', cfgPath], { ...spawnOpts, env: { ...baseEnv, ...secrets } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Config OK/);
  assert.match(ok.stdout, /Env UNBURDENED_API_KEY \(AI API key\): set/);
  for (const v of Object.values(secrets)) {
    assert.ok(!ok.stdout.includes(v) && !ok.stderr.includes(v), 'secret value must not be printed');
  }
});
