// Tests for JmapMailStore: the JMAP adapter that implements the backend-neutral MailStore
// interface the worker uses. Runs against the in-process fake JMAP server on 127.0.0.1.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JmapMailStore } from '../src/backends/jmap/store.ts';
import { CannotCalculateChangesError } from '../src/backends/mail-store.ts';
import { FakeJmapServer } from './helpers/fake-jmap-server.ts';
import { waitFor } from './helpers/util.ts';

let server: FakeJmapServer;
let store: JmapMailStore;

before(async () => {
  server = new FakeJmapServer({ username: 'alice@example.test', password: 's3cret-pass' });
  await server.start();
  store = new JmapMailStore({ baseUrl: server.baseUrl, auth: { type: 'basic', username: 'alice@example.test', password: 's3cret-pass' } });
});

after(async () => {
  await server.stop();
});

test('mailstore: listMailboxes, createMailbox and getMailboxChanges', async () => {
  const before = await store.listMailboxes();
  const names = before.mailboxes.map((m) => m.name);
  assert.ok(names.includes('Inbox'));
  assert.ok(names.includes('Archive'));
  for (const m of before.mailboxes) {
    assert.equal(typeof m.id, 'string');
    assert.equal(typeof m.parentId === 'string' || m.parentId === null, true);
    assert.equal(typeof m.sortOrder === 'number' || m.sortOrder === null, true);
  }

  const root = await store.createMailbox({ name: 'AI-Store-Test', parentId: null });
  assert.equal(root.name, 'AI-Store-Test');
  assert.equal(root.parentId, null);
  const child = await store.createMailbox({ name: 'Career', parentId: root.id });
  assert.equal(child.parentId, root.id);

  const after = await store.listMailboxes();
  assert.ok(after.mailboxes.some((m) => m.id === root.id && m.name === 'AI-Store-Test' && m.parentId === null));
  assert.ok(after.mailboxes.some((m) => m.id === child.id && m.parentId === root.id));

  const changes = await store.getMailboxChanges(before.state);
  assert.equal(changes.created.includes(root.id), true);
  assert.equal(changes.newState, after.state);

  await assert.rejects(store.getMailboxChanges('not-a-state'), (err: unknown) => err instanceof CannotCalculateChangesError);
});

test('mailstore: queryEmails returns ids newest first with since, limit and position', async () => {
  const s = new FakeJmapServer({ username: 'alice@example.test', password: 's3cret-pass' });
  await s.start();
  try {
    const st = new JmapMailStore({ baseUrl: s.baseUrl, auth: { type: 'basic', username: 'alice@example.test', password: 's3cret-pass' } });
    const a = s.addEmail({ from: 'a@example.test', subject: 'A', text: 'one', receivedAt: '2026-01-01T00:00:00Z' });
    const b = s.addEmail({ from: 'b@example.test', subject: 'B', text: 'two', receivedAt: '2026-01-02T00:00:00Z' });
    const c = s.addEmail({ from: 'c@example.test', subject: 'C', text: 'three', receivedAt: '2026-01-03T00:00:00Z' });

    const all = await st.queryEmails({ limit: 10, position: 0 });
    assert.deepEqual(all.ids, [c, b, a]);

    const page = await st.queryEmails({ limit: 2, position: 0 });
    assert.deepEqual(page.ids, [c, b]);
    const next = await st.queryEmails({ limit: 2, position: 2 });
    assert.deepEqual(next.ids, [a]);

    // "since" keeps emails received strictly after the given time.
    const since = await st.queryEmails({ since: '2026-01-01T00:00:00Z', limit: 10, position: 0 });
    assert.deepEqual(since.ids, [c, b]);
    const sinceLater = await st.queryEmails({ since: '2026-01-02T00:00:00Z', limit: 10, position: 0 });
    assert.deepEqual(sinceLater.ids, [c]);
  } finally {
    await s.stop();
  }
});

test('mailstore: getEmailState and getEmailChanges map cannotCalculateChanges to the neutral error', async () => {
  const state = await store.getEmailState();
  assert.equal(typeof state, 'string');
  const changes = await store.getEmailChanges(server.emailState);
  assert.deepEqual(changes.created, []);
  assert.deepEqual(changes.updated, []);
  assert.deepEqual(changes.destroyed, []);
  await assert.rejects(store.getEmailChanges('999999'), (err: unknown) => err instanceof CannotCalculateChangesError);
});

test('mailstore: getEmails returns the neutral email with base and requested headers; getEmailMeta returns metadata only', async () => {
  const id = server.addEmail({
    from: { name: 'List Bot', email: 'bot@example.test' },
    subject: 'Weekly digest',
    text: 'Hello from the digest.',
    keywords: ['$seen'],
    headers: { 'List-Id': '<digest.example.org>', 'X-Rule-Header': 'yes', 'X-Not-Requested': 'hidden' },
    attachments: [{ name: 'notes.txt', type: 'text/plain', size: 123 }],
  });
  const res = await store.getEmails([id, 'M-does-not-exist'], { headers: ['X-Rule-Header'] });
  assert.deepEqual(res.notFound, ['M-does-not-exist']);
  assert.equal(res.emails.length, 1);
  const email = res.emails[0];
  assert.equal(email.id, id);
  assert.equal(email.subject, 'Weekly digest');
  assert.equal(email.textBody, 'Hello from the digest.');
  assert.deepEqual(email.from, [{ name: 'List Bot', email: 'bot@example.test' }]);
  assert.deepEqual(email.keywords, ['$seen']);
  assert.deepEqual(email.mailboxIds, [server.inboxId]);
  assert.equal(email.headers['list-id'], '<digest.example.org>');
  assert.equal(email.headers['x-rule-header'], 'yes');
  assert.equal(email.headers['x-not-requested'], undefined);
  assert.deepEqual(email.attachments, [{ name: 'notes.txt', type: 'text/plain', size: 123 }]);
  assert.ok(email.blobId && email.size !== null);

  const metas = await store.getEmailMeta([id, 'M-does-not-exist']);
  assert.equal(metas.size, 1);
  const meta = metas.get(id)!;
  assert.equal(meta.emailId, id);
  assert.equal(meta.blobId, email.blobId);
  assert.equal(meta.size, email.size);
  assert.equal(meta.subject, 'Weekly digest');
  assert.equal(meta.fromText, 'List Bot <bot@example.test>');
  assert.deepEqual(meta.keywords, ['$seen']);
  assert.deepEqual(meta.mailboxIds, [server.inboxId]);
  assert.equal(meta.receivedAt, email.receivedAt);
});

test('mailstore: setKeywords, addToMailboxes and removeFromMailboxes only touch the named items', async () => {
  const extra = server.addMailbox('AI-Store-Extra');
  const id = server.addEmail({ from: 'x@example.test', subject: 'Labels', text: 'Body', keywords: ['$flagged'], mailboxIds: [server.inboxId] });
  const blobBefore = server.snapshot(id);

  await store.setKeywords(id, { add: ['$ai/career/interviews', '$ai/urgent'] });
  assert.deepEqual(server.snapshot(id).keywords, ['$ai/career/interviews', '$ai/urgent', '$flagged']);

  await store.setKeywords(id, { remove: ['$ai/urgent'] });
  assert.deepEqual(server.snapshot(id).keywords, ['$ai/career/interviews', '$flagged']);

  await store.addToMailboxes(id, [extra]);
  const snap = server.snapshot(id);
  assert.deepEqual(snap.mailboxIds, [server.inboxId, extra].sort());
  assert.deepEqual(snap.keywords, ['$ai/career/interviews', '$flagged']);

  await store.removeFromMailboxes(id, [extra]);
  assert.deepEqual(server.snapshot(id).mailboxIds, [server.inboxId]);
  // The message itself was never touched: still present in the inbox with its other state.
  assert.equal(server.snapshot(id).subject, blobBefore.subject);
  assert.deepEqual(server.snapshot(id).keywords, ['$ai/career/interviews', '$flagged']);

  // Empty changes are no-ops and send no mutating calls.
  server.resetMutatingCalls();
  await store.setKeywords(id, {});
  await store.addToMailboxes(id, []);
  await store.removeFromMailboxes(id, []);
  assert.equal(server.mutatingCalls, 0);
});

test('mailstore: watchChanges reports change notifications until stopped', async (t) => {
  let events = 0;
  const watcher = store.watchChanges({ onChange: () => events++ });
  t.after(() => watcher.stop());
  watcher.start();
  await watcher.waitUntilConnected(3000);
  const id = server.addEmail({ from: 'watch@example.test', subject: 'Watch', text: 'Trigger a state change.' });
  await waitFor(() => events > 0, 3000, 'change notification from watchChanges');
  await watcher.stop();
  const seen = events;
  // After stop, further changes no longer reach the listener.
  server.addEmail({ from: 'watch@example.test', subject: 'Watch 2', text: 'No longer watched.' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(events, seen);
  assert.ok(id);
});
