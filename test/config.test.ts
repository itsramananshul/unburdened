import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ConfigError,
  DEFAULT_API_KEY_ENV,
  labelIdFromKeyword,
  loadConfigFile,
  parseConfig,
  requiredEnvVars,
} from '../src/config.ts';

function baseRaw(): any {
  return {
    jmap: { baseUrl: 'http://127.0.0.1:18080', auth: { type: 'basic' } },
    ai: { baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' },
    labels: {
      categories: [
        {
          id: 'career',
          name: 'Career',
          children: [{ id: 'interviews', name: 'Interviews', description: 'Interview emails' }],
        },
        { id: 'finance', description: 'Money things' },
      ],
      crossCutting: [{ id: 'urgent', description: 'Time sensitive' }],
    },
  };
}

function expectConfigError(raw: unknown, pattern: RegExp): ConfigError {
  try {
    parseConfig(raw, { configPath: 'C:/x/unburdened.config.json' });
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${String(err)}`);
    assert.match(err.message, pattern);
    return err;
  }
  assert.fail('expected ConfigError');
}

test('example config file is valid and uses generic example values', () => {
  const cfg = loadConfigFile(resolve('config.example.json'));
  assert.equal(cfg.ai.provider, 'openai-compatible');
  assert.equal(cfg.ai.baseUrl, 'http://localhost:11434/v1');
  assert.equal(cfg.ai.model, 'llama3.2');
  assert.equal(cfg.ai.apiKeyEnv, null);
  assert.deepEqual(cfg.ai.allowedBaseUrls, ['http://localhost:11434/v1']);
  assert.deepEqual(cfg.ai.allowedModelPrefixes, ['llama']);
  assert.equal(cfg.apply.mirrorMailboxes, false);
  assert.equal(cfg.apply.mailboxRoot, 'AI');
  const l = cfg.labelIndex.defs.get('development/ci-failures')!;
  assert.equal(l.name, 'CI Failures');
  assert.deepEqual(l.mailboxPath, ['AI', 'Development', 'CI Failures']);
  assert.equal(l.keyword, '$label:development/ci-failures');
  const needsReply = cfg.labelIndex.defs.get('needs-reply')!;
  assert.deepEqual(needsReply.mailboxPath, ['AI', 'Needs Reply']);
  assert.equal(cfg.labelIndex.defs.get('career')!.description.length > 0, true);
  assert.equal(cfg.rules.length, 3);
});

test('AI settings: baseUrl and model are required for openai-compatible, apiKeyEnv defaults to UNBURDENED_API_KEY', () => {
  const cfg = parseConfig(baseRaw());
  assert.equal(cfg.ai.provider, 'openai-compatible');
  assert.equal(cfg.ai.baseUrl, 'http://localhost:11434/v1');
  assert.equal(cfg.ai.model, 'llama3.2');
  assert.equal(cfg.ai.apiKeyEnv, DEFAULT_API_KEY_ENV);
  assert.equal(cfg.ai.allowedBaseUrls, null);
  assert.equal(cfg.ai.allowedModelPrefixes, null);

  let raw = baseRaw();
  delete raw.ai;
  expectConfigError(raw, /ai is required and must be an object/);

  raw = baseRaw();
  raw.ai = { model: 'llama3.2' };
  expectConfigError(raw, /ai\.baseUrl is required/);

  raw = baseRaw();
  raw.ai = { baseUrl: 'http://localhost:11434/v1' };
  expectConfigError(raw, /ai\.model is required/);

  for (const url of ['not a url', 'ftp://example.com/v1', 'https://user:pw@example.com/v1']) {
    raw = baseRaw();
    raw.ai = { baseUrl: url, model: 'llama3.2' };
    expectConfigError(raw, /ai\.baseUrl must/);
  }
  raw = baseRaw();
  raw.ai = { baseUrl: 'http://localhost:11434/v1', model: 'bad model' };
  expectConfigError(raw, /ai\.model must not contain whitespace/);

  raw = baseRaw();
  raw.ai = { baseUrl: 'http://localhost:11434/v1/', model: 'llama3.2', apiKeyEnv: null };
  const noKey = parseConfig(raw);
  assert.equal(noKey.ai.baseUrl, 'http://localhost:11434/v1');
  assert.equal(noKey.ai.apiKeyEnv, null);
  assert.deepEqual(
    requiredEnvVars(noKey).map((v) => v.name),
    ['UNBURDENED_JMAP_USER', 'UNBURDENED_JMAP_PASS'],
  );

  raw = baseRaw();
  raw.ai = { provider: 'unknown-provider', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2' };
  expectConfigError(raw, /ai\.provider must be "openai-compatible" or "fake"/);

  raw = baseRaw();
  raw.ai = { baseUrl: 'http://localhost:11434/v1', model: 'llama3.2', apiKeyEnv: 'bad name' };
  expectConfigError(raw, /ai\.apiKeyEnv must be an environment variable name/);
});

test('AI allow-lists: allowedBaseUrls and allowedModelPrefixes refuse anything outside them', () => {
  const withLists = (baseUrl: string, model: string) => {
    const raw = baseRaw();
    raw.ai = {
      baseUrl,
      model,
      allowedBaseUrls: ['https://ai.example.com/v1/', 'http://localhost:11434/v1'],
      allowedModelPrefixes: ['vendor/', 'llama'],
    };
    return raw;
  };
  const ok = parseConfig(withLists('https://ai.example.com/v1', 'vendor/chat-1'));
  assert.equal(ok.ai.baseUrl, 'https://ai.example.com/v1');
  assert.deepEqual(ok.ai.allowedBaseUrls, ['https://ai.example.com/v1', 'http://localhost:11434/v1']);
  assert.deepEqual(ok.ai.allowedModelPrefixes, ['vendor/', 'llama']);
  assert.equal(parseConfig(withLists('http://localhost:11434/v1/', 'llama3.2')).ai.baseUrl, 'http://localhost:11434/v1');

  expectConfigError(withLists('https://other.example/v1', 'vendor/chat-1'), /ai\.baseUrl "https:\/\/other\.example\/v1" is not allowed by ai\.allowedBaseUrls/);
  expectConfigError(withLists('https://ai.example.com/v2', 'vendor/chat-1'), /not allowed by ai\.allowedBaseUrls/);
  for (const model of ['gpt-4o-mini', 'vendor/', 'llam', 'VENDOR/chat']) {
    expectConfigError(withLists('https://ai.example.com/v1', model), /ai\.model ".*" does not start with any prefix in ai\.allowedModelPrefixes/);
  }

  // Allow-lists are opt-in: without them any http(s) base URL and model are accepted.
  const raw = baseRaw();
  raw.ai = { baseUrl: 'https://arbitrary.example:8443/openai/v1', model: 'any-model' };
  assert.equal(parseConfig(raw).ai.model, 'any-model');

  for (const bad of [[], ['not a url'], ['ftp://example.com/v1'], ['https://u:p@example.com/v1'], 'https://ai.example.com/v1', [42]]) {
    const r = baseRaw();
    r.ai = { baseUrl: 'https://ai.example.com/v1', model: 'm', allowedBaseUrls: bad };
    expectConfigError(r, /ai\.allowedBaseUrls/);
  }
  for (const bad of [[], [''], 'vendor/', [42], ['bad prefix']]) {
    const r = baseRaw();
    r.ai = { baseUrl: 'https://ai.example.com/v1', model: 'm', allowedModelPrefixes: bad };
    expectConfigError(r, /ai\.allowedModelPrefixes/);
  }
});

test('fake provider needs no baseUrl, model, key or allow-lists', () => {
  const raw = baseRaw();
  raw.ai = { provider: 'fake', fake: { rules: [{ when: { subject: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }] } };
  const cfg = parseConfig(raw);
  assert.equal(cfg.ai.provider, 'fake');
  assert.equal(cfg.ai.model, 'fake-model');
  assert.equal(cfg.ai.fake!.rules.length, 1);

  const raw2 = baseRaw();
  raw2.ai = {
    provider: 'fake',
    model: 'not-a-real-model',
    baseUrl: 'https://whatever.example/v1',
    allowedBaseUrls: ['https://only.example/v1'],
    allowedModelPrefixes: ['only/'],
    apiKeyEnv: null,
  };
  const cfg2 = parseConfig(raw2);
  assert.equal(cfg2.ai.provider, 'fake');
  assert.equal(cfg2.ai.apiKeyEnv, null);
});

test('labels: hierarchical index, keywords, mailboxes and confidence', () => {
  const cfg = parseConfig(baseRaw());
  assert.deepEqual(cfg.labelIndex.order, ['career', 'career/interviews', 'finance', 'urgent']);
  const interviews = cfg.labelIndex.defs.get('career/interviews')!;
  assert.deepEqual(interviews.mailboxPath, ['AI', 'Career', 'Interviews']);
  assert.equal(interviews.keyword, '$label:career/interviews');
  assert.equal(interviews.parent, 'career');
  assert.equal(interviews.kind, 'category');
  const urgent = cfg.labelIndex.defs.get('urgent')!;
  assert.deepEqual(urgent.mailboxPath, ['AI', 'Urgent']);
  assert.equal(urgent.kind, 'cross-cutting');
  assert.equal(urgent.keyword, '$label:urgent');
  assert.equal(labelIdFromKeyword('$label:career/interviews', '$label:'), 'career/interviews');
  assert.equal(labelIdFromKeyword('$seen', '$label:'), null);
});

test('labels: invalid definitions are rejected', () => {
  let raw = baseRaw();
  raw.labels.categories[1].id = 'finance';
  raw.labels.categories.push({ id: 'Finance2', description: 'bad id' });
  expectConfigError(raw, /must be lowercase letters/);

  raw = baseRaw();
  raw.labels.crossCutting.push({ id: 'career', description: 'collides with a category' });
  expectConfigError(raw, /collides with a category id/);

  raw = baseRaw();
  raw.labels.categories[0].children.push({ id: 'interviews', description: 'dup' });
  expectConfigError(raw, /duplicate id "interviews"/);

  raw = baseRaw();
  delete raw.labels.categories[0].children[0].description;
  expectConfigError(raw, /description is required for a leaf label/);

  raw = baseRaw();
  raw.labels.categories.push({ id: 'a'.repeat(130), description: 'too long keyword' });
  expectConfigError(raw, /keyword is longer than 128 characters/);

  raw = baseRaw();
  raw.labels.categories[0].children[0].name = 'Bad/Name';
  expectConfigError(raw, /mailbox name/);

  raw = baseRaw();
  raw.labels.categories.push({ id: 'other', name: 'career', description: 'name collides with Career mailbox' });
  expectConfigError(raw, /mailbox name "AI\/career" collides/);
});

test('rules: validated against labels and matchers', () => {
  let raw = baseRaw();
  raw.rules = [{ id: 'r1', labels: ['career/missing'], match: { from: 'a@b.c' } }];
  expectConfigError(raw, /references unknown label "career\/missing"/);

  raw = baseRaw();
  raw.rules = [{ id: 'r1', labels: ['finance'], match: { subject: { regex: '(' } } }];
  expectConfigError(raw, /does not compile/);

  raw = baseRaw();
  raw.rules = [{ id: 'r1', labels: ['finance'], match: {} }];
  expectConfigError(raw, /at least one matcher/);

  raw = baseRaw();
  raw.rules = [{ id: 'r1', labels: ['finance'], match: { body: 'nope' } }];
  expectConfigError(raw, /not a supported matcher/);

  raw = baseRaw();
  raw.rules = [
    { id: 'r1', labels: ['finance'], match: { from: 'bank@example.test', subject: { contains: 'receipt' } } },
    { id: 'r2', labels: ['urgent'], match: { header: [{ name: 'List-Id', value: { regex: '<.+>' } }] } },
  ];
  const cfg = parseConfig(raw);
  assert.equal(cfg.rules.length, 2);
});

test('paths are resolved relative to the config file directory', () => {
  const cfg = parseConfig(baseRaw(), { configPath: 'C:/some/dir/unburdened.config.json' });
  assert.equal(cfg.worker.dbPath, resolve('C:/some/dir', 'unburdened.db'));
  assert.equal(cfg.backfill.reportDir, resolve('C:/some/dir', 'reports'));
});

test('loadConfigFile reports missing files and bad JSON as ConfigError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unburdened-cfg-'));
  try {
    assert.throws(() => loadConfigFile(join(dir, 'missing.json')), ConfigError);
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    assert.throws(() => loadConfigFile(join(dir, 'bad.json')), /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requiredEnvVars lists names only', () => {
  const cfg = parseConfig(baseRaw());
  const names = requiredEnvVars(cfg).map((v) => v.name);
  assert.deepEqual(names, ['UNBURDENED_JMAP_USER', 'UNBURDENED_JMAP_PASS', 'UNBURDENED_API_KEY']);
  const raw = baseRaw();
  raw.jmap.auth = { type: 'bearer', tokenEnv: 'MY_TOKEN' };
  raw.ai = { provider: 'fake', apiKeyEnv: 'FAKE_KEY' };
  assert.deepEqual(
    requiredEnvVars(parseConfig(raw)).map((v) => v.name),
    ['MY_TOKEN', 'FAKE_KEY'],
  );
  raw.ai = { provider: 'fake' };
  assert.deepEqual(
    requiredEnvVars(parseConfig(raw)).map((v) => v.name),
    ['MY_TOKEN', 'UNBURDENED_API_KEY'],
  );
});
