// Unit tests for the dashboard's encrypted secret store, env precedence, redaction, the atomic
// config writer and the dashboard config section. All values are made up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { readRawConfig, starterConfig, validateRawConfig, writeConfigAtomic } from '../src/dashboard/config-file.ts';
import { applyDashboardEnv, parseDashboardConfig } from '../src/dashboard/config.ts';
import { mergeSecretsIntoEnv, redact, SecretStore, SecretStoreError } from '../src/dashboard/secrets.ts';
import { cleanupDir, makeTempDir, randomSecret } from './helpers/tmp.ts';

const KEY = 'test-secret-key-0123456789';

test('secret store: values round-trip, the file is encrypted and a wrong key cannot open it', (t) => {
  const dir = makeTempDir('secrets');
  t.after(() => cleanupDir(dir));
  const path = join(dir, 'secrets.enc');
  const value = `test-${randomSecret()}`;

  const store = SecretStore.open(path, KEY);
  assert.equal(existsSync(path), false, 'nothing is written until something is saved');
  store.setMany({ TEST_MAIL_PASS: value, TEST_AI_KEY: 'test-ai-key-value' });
  const bytes = readFileSync(path);
  assert.ok(!bytes.includes(value) && !bytes.includes('test-ai-key-value') && !bytes.includes('TEST_MAIL_PASS'));
  const envelope = JSON.parse(bytes.toString('utf8'));
  assert.equal(envelope.format, 'unburdened-secrets');
  assert.equal(envelope.kdf, 'scrypt');
  assert.equal(String(store), '[object Object]');
  assert.ok(!JSON.stringify(store).includes(value), 'JSON of the store lists names only');

  const again = SecretStore.open(path, KEY);
  assert.equal(again.get('TEST_MAIL_PASS'), value);
  assert.deepEqual(again.names().sort(), ['TEST_AI_KEY', 'TEST_MAIL_PASS']);

  assert.throws(() => SecretStore.open(path, 'another-key-9876543210'), (err: unknown) => {
    assert.ok(err instanceof SecretStoreError);
    assert.ok(!(err as Error).message.includes(value));
    return true;
  });
  assert.throws(() => SecretStore.open(path, ''), SecretStoreError);

  // A fresh salt and IV on every write: saving the same values again changes the bytes.
  again.setMany({ TEST_MAIL_PASS: value });
  assert.ok(!readFileSync(path).equals(bytes));
  // Empty or null deletes.
  again.setMany({ TEST_AI_KEY: null });
  assert.deepEqual(SecretStore.open(path, KEY).names(), ['TEST_MAIL_PASS']);
  assert.throws(() => again.setMany({ 'not a name': 'x' }));

  // A damaged file is reported without its content.
  writeFileSync(path, '{"format":"unburdened-secrets","version":1,"kdf":"scrypt","N":16384,"r":8,"p":1,"salt":"AA","iv":"AA","tag":"AA","data":"AA"}');
  assert.throws(() => SecretStore.open(path, KEY), SecretStoreError);
  assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
});

test('secret store: the container environment wins over saved values; redaction hides every secret', (t) => {
  const dir = makeTempDir('secrets');
  t.after(() => cleanupDir(dir));
  const store = SecretStore.open(join(dir, 'secrets.enc'), KEY);
  store.setMany({ A_PASS: 'saved-value-a', B_PASS: 'saved-value-b' });
  const env = mergeSecretsIntoEnv({ A_PASS: 'from-env-a', B_PASS: '', OTHER: 'x' }, store);
  assert.equal(env.A_PASS, 'from-env-a', 'a set env value wins');
  assert.equal(env.B_PASS, 'saved-value-b', 'an empty env value does not');
  assert.equal(env.OTHER, 'x');
  assert.deepEqual(mergeSecretsIntoEnv({ C: '1' }, null), { C: '1' });

  assert.equal(redact('login with saved-value-a failed for saved-value-b', ['saved-value-a', 'saved-value-b']), 'login with [hidden] failed for [hidden]');
  assert.equal(redact('abc stays', ['abc']), 'abc stays', 'very short values are not redacted');
});

test('config file: atomic write keeps a .bak; validation uses the real config parser', (t) => {
  const dir = makeTempDir('config-file');
  t.after(() => cleanupDir(dir));
  const path = join(dir, 'config.json');
  assert.deepEqual(readRawConfig(path), { exists: false, raw: null, readError: null });

  const first = starterConfig();
  writeConfigAtomic(path, first);
  assert.equal(existsSync(`${path}.bak`), false);
  const second = { ...starterConfig(), timezone: 'Europe/Berlin' };
  writeConfigAtomic(path, second);
  assert.deepEqual(JSON.parse(readFileSync(`${path}.bak`, 'utf8')), first);
  assert.deepEqual(readRawConfig(path).raw, second);
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'config.json.bak']);

  // The starter config is incomplete on purpose (no mail server or AI yet).
  const v = validateRawConfig(starterConfig(), path);
  assert.equal(v.ok, false);
  const filled = starterConfig();
  filled.jmap.baseUrl = 'http://127.0.0.1:1';
  filled.ai.baseUrl = 'http://127.0.0.1:2/v1';
  filled.ai.model = 'test-model';
  const ok = validateRawConfig(filled, path);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.errors.join('\n'));
  assert.equal(ok.ok && ok.config.worker.enabled, false, 'the worker starts switched off');
  assert.ok(!JSON.stringify(filled).match(/password|apiKey"/i), 'the starter config names variables only');

  writeFileSync(path, '{ not json', 'utf8');
  const broken = readRawConfig(path);
  assert.equal(broken.exists, true);
  assert.equal(broken.raw, null);
  assert.match(broken.readError ?? '', /JSON/);
});

test('dashboard config: defaults, validation and env overrides', () => {
  const errors: string[] = [];
  assert.deepEqual(parseDashboardConfig(undefined, errors), { host: '127.0.0.1', port: 8080, secureCookies: false, trustProxy: false });
  parseDashboardConfig({ port: 70000, colour: 'blue' }, errors);
  assert.ok(errors.some((e) => /dashboard\.port/.test(e)));
  assert.ok(errors.some((e) => /colour/.test(e)));

  const cfg = applyDashboardEnv(parseDashboardConfig({ host: '127.0.0.1', port: 9000 }, []), { UNBURDENED_DASHBOARD_HOST: '0.0.0.0', UNBURDENED_DASHBOARD_PORT: '8080' });
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.port, 8080);
  assert.throws(() => applyDashboardEnv(cfg, { UNBURDENED_DASHBOARD_PORT: 'eighty' }), /UNBURDENED_DASHBOARD_PORT/);
  assert.throws(() => applyDashboardEnv(cfg, { UNBURDENED_DASHBOARD_HOST: 'bad host!' }), /UNBURDENED_DASHBOARD_HOST/);

  // The section is part of the main config and unknown keys there are errors.
  const raw = { ...starterConfig(), dashboard: { port: 8081 } };
  raw.jmap.baseUrl = 'http://127.0.0.1:1';
  raw.ai.baseUrl = 'http://127.0.0.1:2/v1';
  raw.ai.model = 'test-model';
  assert.equal(parseConfig(raw, { configPath: 'x.json', baseDir: '.' }).dashboard.port, 8081);
});
