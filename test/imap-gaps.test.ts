// createEmail, the mailbox filter, returning snoozed mail and the backend selection for
// IMAP, all against the in-process fake server with made-up accounts.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../src/cli.ts';
import { parseConfig } from '../src/config.ts';
import { closeMailStore, createMailStore } from '../src/backends/index.ts';
import { ImapMailStore, ImapRemovalRefusedError } from '../src/backends/imap/store.ts';
import { FakeProvider } from '../src/classify/fake.ts';
import { Store } from '../src/store/store.ts';
import { createWorkerContext } from '../src/worker/context.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import type { FakeImapFeatures } from './helpers/fake-imap-server.ts';
import { setupImap } from './helpers/imap-env.ts';
import { baseRawConfig, fakeClock } from './helpers/worker-env.ts';

const NEW_EMAIL = {
  from: 'Briefing Bot <briefing@example.com>',
  to: ['owner@example.com'],
  subject: 'Daily briefing \u2014 test',
  textBody: 'First line\nSecond line',
  receivedAt: '2026-03-02T08:00:00.000Z',
  messageId: '<briefing-test@unburdened.invalid>',
  headers: { 'X-Unburdened-Briefing': '2026-03-02' },
};

const VARIANTS: [string, FakeImapFeatures][] = [
  ['plain', {}],
  ['without UIDPLUS', { uidplus: false }],
  ['without custom keywords', { customKeywords: false }],
  ['on Gmail', { gmail: true }],
];

for (const [name, features] of VARIANTS) {
  test(`createEmail ${name}: the new email is filed, readable and reported as created`, async (t) => {
    const { mail, server } = await setupImap(t, features);
    const before = await mail.getEmailState();
    const { id } = await mail.createEmail({ ...NEW_EMAIL, mailboxIds: ['INBOX'], keywords: ['$seen', '$label:fyi'] });

    const { emails } = await mail.getEmails([id], { headers: ['X-Unburdened-Briefing'] });
    assert.equal(emails.length, 1);
    const email = emails[0]!;
    assert.equal(email.subject, NEW_EMAIL.subject);
    assert.equal(email.textBody, NEW_EMAIL.textBody);
    assert.equal(email.receivedAt, NEW_EMAIL.receivedAt);
    assert.equal(email.headers['x-unburdened-briefing'], '2026-03-02');
    assert.deepEqual(email.from, [{ name: 'Briefing Bot', email: 'briefing@example.com' }]);
    assert.ok(email.mailboxIds.includes('INBOX'));
    assert.ok(email.keywords.includes('$seen') && email.keywords.includes('$label:fyi'));
    assert.deepEqual((await mail.getEmailChanges(before)).created, [id]);
    assert.deepEqual((await mail.queryEmails()).ids, [id]);
    assert.ok(!server.commands.includes('EXPUNGE') && !server.commands.includes('CLOSE'));
  });
}

test('createEmail files a copy in every further mailbox and rejects unknown or missing ones', async (t) => {
  const { mail, server } = await setupImap(t);
  const { id } = await mail.createEmail({ ...NEW_EMAIL, mailboxIds: ['INBOX', 'Archive'] });
  assert.deepEqual((await mail.getEmailMeta([id])).get(id)!.mailboxIds, ['Archive', 'INBOX']);
  assert.equal((await mail.queryEmails()).total, 1);
  await assert.rejects(mail.createEmail({ ...NEW_EMAIL, mailboxIds: [] }), /at least one mailbox/);
  await assert.rejects(mail.createEmail({ ...NEW_EMAIL, mailboxIds: ['INBOX', 'Nope'] }), /unknown mailbox Nope/);
  assert.equal(server.uids('INBOX').length, 1, 'nothing is stored when a mailbox is unknown');
});

test('queryEmails only returns mail in the requested mailbox, before paging', async (t) => {
  const { mail, server } = await setupImap(t);
  for (const n of [1, 2, 3]) server.addMessage('INBOX', { from: 'a@example.org', subject: `in ${n}` });
  server.addMessage('Archive', { from: 'a@example.org', subject: 'old' });

  const inbox = await mail.queryEmails({ mailboxId: 'INBOX', limit: 2 });
  assert.equal(inbox.total, 3);
  assert.equal(inbox.ids.length, 2);
  const rest = await mail.queryEmails({ mailboxId: 'INBOX', limit: 2, position: 2 });
  assert.equal(rest.ids.length, 1);
  assert.equal((await mail.queryEmails({ mailboxId: 'Archive' })).total, 1);
  assert.equal((await mail.queryEmails({ mailboxId: 'Trash' })).total, 0);
  assert.equal((await mail.queryEmails()).total, 4);
});

for (const move of [true, false]) {
  test(`an original leaves a returnable folder for Inbox (MOVE ${move ? 'on' : 'off'})`, async (t) => {
    const { mail, server, warnings } = await setupImap(t, { move }, { returnableFolders: [['Snoozed', 'Tomorrow']] });
    server.addMailbox('Snoozed');
    server.addMailbox('Snoozed/Tomorrow');
    server.addMailbox('Keep');
    server.addMessage('Snoozed/Tomorrow', { from: 'a@example.org', subject: 'later', messageId: '<later@example.org>' });
    server.addMessage('Keep', { from: 'a@example.org', subject: 'kept', messageId: '<kept@example.org>' });
    const { ids } = await mail.queryEmails();
    const byFolder = new Map([...(await mail.getEmailMeta(ids))].map(([id, m]) => [m.mailboxIds[0]!, id]));
    const snoozed = byFolder.get('Snoozed/Tomorrow')!;

    // Never without the Inbox copy, and never from a folder that is not returnable.
    await assert.rejects(mail.removeFromMailboxes(snoozed, ['Snoozed/Tomorrow']), ImapRemovalRefusedError);
    const kept = byFolder.get('Keep')!;
    await mail.addToMailboxes(kept, ['INBOX']);
    await assert.rejects(mail.removeFromMailboxes(kept, ['Keep']), ImapRemovalRefusedError);

    await mail.addToMailboxes(snoozed, ['INBOX']);
    await mail.removeFromMailboxes(snoozed, ['Snoozed/Tomorrow']);
    assert.deepEqual(Object.keys(server.copies('<later@example.org>')), ['INBOX']);
    assert.deepEqual((await mail.getEmailMeta([snoozed])).get(snoozed)!.mailboxIds, ['INBOX']);
    assert.equal(warnings.length, 2);
  });
}

function imapRaw(port: number, dir: string): Record<string, any> {
  const raw = baseRawConfig({ baseUrl: 'unused' } as any, dir);
  delete raw.jmap;
  raw.imap = {
    host: '127.0.0.1',
    port,
    security: 'none',
    auth: { type: 'basic', userEnv: 'TEST_IMAP_USER', passEnv: 'TEST_IMAP_PASS' },
    indexPath: 'index/imap.db',
  };
  raw.apply = { mirrorMailboxes: false, mailboxRoot: 'AI' };
  raw.snooze = { enabled: true, options: [{ id: 'tomorrow', name: 'Tomorrow', kind: 'tomorrow', time: '09:00' }] };
  return raw;
}

async function fakeAccount(t: TestContext) {
  const env = await setupImap(t);
  const username = 'worker@example.test';
  // The helper keeps its password to itself; read it from the store it built.
  const password = (env.mail as any).opts.auth.pass as string;
  return { ...env, env: { TEST_IMAP_USER: username, TEST_IMAP_PASS: password } };
}

test('the configured IMAP backend returns a snoozed email to Inbox when it is due', async (t) => {
  const account = await fakeAccount(t);
  const { server, dir } = account;
  const config = parseConfig(imapRaw(server.port, dir), { configPath: join(dir, 'config.json') });
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0));
  const mail = createMailStore(config, account.env);
  assert.ok(mail instanceof ImapMailStore);
  const store = new Store(config.worker.dbPath);
  account.defer(() => store.close());
  const ctx = createWorkerContext({ config, mail, store, provider: new FakeProvider({ rules: [], model: 'fake-model' }), now: clock.now });
  const engine = new SyncEngine(ctx);
  const cycle = async () => {
    const r = await engine.runCycle();
    assert.equal(r.status, 'done', r.error);
    return r;
  };

  server.addMessage('INBOX', { from: 'a@example.org', subject: 'later', messageId: '<later@example.org>', flags: ['\\Seen'] });
  await cycle();
  server.move('INBOX', server.uids('INBOX')[0]!, 'Snoozed/Tomorrow');
  await cycle();
  clock.advance(2 * 24 * 60 * 60 * 1000);
  const fired = await cycle();
  assert.equal(fired.scheduler?.snoozesReturned, 1);
  assert.deepEqual(server.copies('<later@example.org>'), { INBOX: ['$label:snoozed'] });
  await closeMailStore(mail);
});

test('cli: sync --once works with an imap config and closes the backend', async (t) => {
  const account = await fakeAccount(t);
  const { server, dir } = account;
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(imapRaw(server.port, dir)), 'utf8');
  server.addMessage('INBOX', { from: 'a@example.org', subject: 'hi' });

  let out = '';
  let err = '';
  const io = { env: account.env, stdout: (s: string) => void (out += s), stderr: (s: string) => void (err += s) };
  assert.equal(await runCli(['check-config', '--config', path], io), 0, err);
  assert.match(out, /^ {2}IMAP: 127\.0\.0\.1:\d+ \(none, basic auth, env TEST_IMAP_USER \+ TEST_IMAP_PASS\), index /m);
  assert.match(out, /^ {2}Env TEST_IMAP_PASS \(IMAP password\): set$/m);
  assert.equal(await runCli(['sync', '--once', '--config', path], io), 0, err);
  assert.match(out, /sync run 1 \[done\]/);
  // close() logs out at once rather than after the idle timeout.
  assert.ok(server.commands.includes('LOGOUT'));
  assert.ok(!(out + err).includes(account.env.TEST_IMAP_PASS));

  assert.equal(await runCli(['agent-api', '--config', path], io), 1);
  assert.match(err, /agent servers need a JMAP backend/);
});
