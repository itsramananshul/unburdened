// ImapMailStore tested through the MailStore interface against the in-process fake server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CannotCalculateChangesError } from '../src/backends/mail-store.ts';
import { ImapMailStore, ImapRemovalRefusedError } from '../src/backends/imap/store.ts';
import { flagToKeyword, keywordToFlag } from '../src/backends/imap/names.ts';
import { setupImap } from './helpers/imap-env.ts';
import { waitFor } from './helpers/util.ts';

const NEVER_SENT = ['EXPUNGE', 'CLOSE'];

function assertSafe(commands: string[]): void {
  for (const c of NEVER_SENT) assert.ok(!commands.includes(c), `${c} must never be sent`);
}

async function onlyId(mail: ImapMailStore): Promise<string> {
  const { ids } = await mail.queryEmails();
  assert.equal(ids.length, 1);
  return ids[0]!;
}

async function meta(mail: ImapMailStore, id: string) {
  const m = (await mail.getEmailMeta([id])).get(id);
  assert.ok(m, `no meta for ${id}`);
  return m;
}

const seed = { from: 'Sam Sender <sam@example.org>', subject: 'Hello', text: 'plain body', messageId: '<a@example.org>' };

test('keyword names are encoded to valid atoms and back', () => {
  for (const kw of ['$ai/career/interviews', '$ai/a b', '$ai/(x)*%"\\]{', '$ai/r&d', '$ai/caf\u00e9']) {
    const flag = keywordToFlag(kw);
    assert.match(flag, /^[^\s(){}%*"\\\]\u0080-\uffff]+$/);
    assert.equal(flagToKeyword(flag), kw);
  }
  assert.equal(keywordToFlag('$seen'), '\\Seen');
  assert.equal(flagToKeyword('\\Flagged'), '$flagged');
  assert.equal(flagToKeyword('\\Deleted'), null);
});

test('plain IMAP is only allowed to a loopback host', () => {
  assert.throws(
    () => new ImapMailStore({ host: 'mail.example.com', security: 'none', auth: { user: 'u', pass: 'p' }, indexPath: ':memory:' }),
    /loopback/,
  );
});

test('mailboxes: list with roles, create nested, report changes', async (t) => {
  const { mail } = await setupImap(t);
  const first = await mail.listMailboxes();
  assert.deepEqual(
    first.mailboxes.map((m) => [m.id, m.name, m.role]).sort(),
    [['Archive', 'Archive', 'archive'], ['INBOX', 'Inbox', 'inbox'], ['Trash', 'Trash', 'trash']],
  );

  const ai = await mail.createMailbox({ name: 'AI' });
  const child = await mail.createMailbox({ name: 'CI Failures', parentId: ai.id });
  const slash = await mail.createMailbox({ name: 'CI/CD', parentId: ai.id });
  assert.equal(child.parentId, ai.id);
  assert.equal(slash.name, 'CI/CD');
  assert.equal(slash.parentId, ai.id);
  await assert.rejects(() => mail.createMailbox({ name: 'AI' }), /already exists/);

  const changes = await mail.getMailboxChanges(first.state);
  assert.deepEqual(changes.created.sort(), [ai.id, child.id, slash.id].sort());
  assert.deepEqual([changes.updated, changes.destroyed], [[], []]);
  assert.deepEqual((await mail.getMailboxChanges(changes.newState)).created, []);
  await assert.rejects(() => mail.getMailboxChanges('something else'), CannotCalculateChangesError);
});

test('query and get: newest first, paging, bodies, headers and attachments', async (t) => {
  const { mail, server } = await setupImap(t);
  server.addMessage('INBOX', { ...seed, date: '2026-01-01T10:00:00Z', headers: { 'List-Id': '<digest.example.org>', 'X-Team': 'blue' } });
  server.addMessage('INBOX', {
    from: 'j\u00fcrgen@example.org',
    subject: 'Gr\u00fc\u00dfe',
    html: '<p>Hello <b>there</b></p>',
    date: '2026-01-02T10:00:00Z',
    messageId: '<b@example.org>',
  });
  server.addMessage('Archive', {
    from: 'billing@example.org',
    subject: 'Invoice',
    text: 'see attached',
    attachments: [{ name: 'invoice.pdf', type: 'application/pdf', size: 512 }],
    date: '2026-01-03T10:00:00Z',
    messageId: '<c@example.org>',
    flags: ['\\Seen'],
  });
  const all = await mail.queryEmails();
  assert.equal(all.total, 3);
  const page = await mail.queryEmails({ position: 1, limit: 1 });
  assert.deepEqual(page.ids, [all.ids[1]]);
  assert.equal((await mail.queryEmails({ since: '2026-01-02T00:00:00Z' })).ids.length, 2);

  const res = await mail.getEmails([...all.ids, 'nope'], { headers: ['X-Team'] });
  assert.deepEqual(res.notFound, ['nope']);
  const [invoice, html, plain] = res.emails as [any, any, any];
  assert.equal(invoice.subject, 'Invoice');
  assert.deepEqual(invoice.attachments, [{ name: 'invoice.pdf', type: 'application/pdf', size: 512 }]);
  assert.equal(invoice.textBody, 'see attached');
  assert.deepEqual(invoice.keywords, ['$seen']);
  assert.deepEqual(invoice.mailboxIds, ['Archive']);
  assert.equal(html.subject, 'Gr\u00fc\u00dfe');
  assert.equal(html.textBody, 'Hello there');
  assert.equal(plain.textBody, 'plain body');
  assert.deepEqual(plain.messageId, ['a@example.org']);
  assert.deepEqual(plain.from, [{ name: 'Sam Sender', email: 'sam@example.org' }]);
  assert.deepEqual(plain.headers, { 'list-id': '<digest.example.org>', 'x-team': 'blue' });
  assert.equal(plain.receivedAt, '2026-01-01T10:00:00.000Z');
  assert.equal(plain.blobId, (await meta(mail, plain.id)).blobId);
  // Reading does not mark mail as read.
  assert.deepEqual(server.flags('INBOX', 1), []);
});

test('keywords: add, remove, and changes made by another client', async (t) => {
  const { mail, server } = await setupImap(t);
  server.addMessage('INBOX', { ...seed, flags: ['\\Flagged'] });
  const id = await onlyId(mail);
  const state = await mail.getEmailState();

  await mail.setKeywords(id, { add: ['$ai/urgent', '$seen'] });
  assert.deepEqual(server.flags('INBOX', 1), ['$ai/urgent', '\\Flagged', '\\Seen']);
  assert.deepEqual((await meta(mail, id)).keywords, ['$ai/urgent', '$flagged', '$seen']);
  await mail.setKeywords(id, { remove: ['$ai/urgent'] });
  assert.deepEqual((await meta(mail, id)).keywords, ['$flagged', '$seen']);

  const changes = await mail.getEmailChanges(state);
  assert.deepEqual([changes.created, changes.updated, changes.destroyed], [[], [id], []]);
  server.setFlags('INBOX', 1, ['$ai/fyi']);
  assert.deepEqual((await mail.getEmailChanges(changes.newState)).updated, [id]);
  assert.deepEqual((await meta(mail, id)).keywords, ['$ai/fyi']);
  await assert.rejects(() => mail.setKeywords('nope', { add: ['x'] }), /not found/);
});

test('membership: copies are added and removed; originals are never touched', async (t) => {
  const { mail, server } = await setupImap(t);
  server.addMessage('INBOX', seed);
  const id = await onlyId(mail);
  const label = await mail.createMailbox({ name: 'Label' });
  const other = await mail.createMailbox({ name: 'Other' });
  await mail.setKeywords(id, { add: ['$ai/urgent'] });

  await mail.addToMailboxes(id, [label.id, other.id]);
  await mail.addToMailboxes(id, [label.id]); // already there
  assert.deepEqual(server.copies('<a@example.org>'), { INBOX: ['$ai/urgent'], Label: ['$ai/urgent'], Other: ['$ai/urgent'] });
  assert.deepEqual((await meta(mail, id)).mailboxIds, ['INBOX', 'Label', 'Other']);
  assert.equal((await mail.queryEmails()).total, 1, 'copies are the same email');

  // Keywords stay consistent across copies, and a change on any one copy counts.
  server.setFlags('Label', 1, []);
  assert.deepEqual((await meta(mail, id)).keywords, []);
  await mail.setKeywords(id, { add: ['$ai/fyi'] });
  assert.ok(Object.values(server.copies('<a@example.org>')).every((f) => f.includes('$ai/fyi')));

  // Somebody else's message with \Deleted set must survive our removals.
  server.addMessage('Label', { from: 'x@example.org', subject: 'other', messageId: '<other@example.org>', flags: ['\\Deleted'] });
  await mail.removeFromMailboxes(id, [label.id]);
  assert.deepEqual(Object.keys(server.copies('<a@example.org>')).sort(), ['INBOX', 'Other']);
  assert.ok(server.copies('<other@example.org>')['Label'], 'unrelated deleted message was expunged');
  assert.deepEqual(server.uids('INBOX'), [1]);

  await assert.rejects(() => mail.removeFromMailboxes(id, ['INBOX']), ImapRemovalRefusedError);
  await mail.removeFromMailboxes(id, [other.id]);
  await assert.rejects(() => mail.removeFromMailboxes(id, ['INBOX']), /only copy/);
  assert.deepEqual(server.uids('INBOX'), [1]);
  assertSafe(server.commands);
});

for (const move of [true, false]) {
  test(`archiving (add Archive, remove Inbox) and back, ${move ? 'with' : 'without'} MOVE`, async (t) => {
    const { mail, server } = await setupImap(t, { move });
    server.addMessage('INBOX', seed);
    const id = await onlyId(mail);
    const state = await mail.getEmailState();
    await mail.addToMailboxes(id, ['Archive']);
    await mail.removeFromMailboxes(id, ['INBOX']);
    assert.deepEqual(Object.keys(server.copies('<a@example.org>')), ['Archive']);
    assert.equal(server.commands.includes('UID MOVE'), move);
    assert.deepEqual((await meta(mail, id)).mailboxIds, ['Archive']);
    const changes = await mail.getEmailChanges(state);
    assert.deepEqual([changes.created, changes.updated, changes.destroyed], [[], [id], []]);

    await mail.addToMailboxes(id, ['INBOX']);
    await mail.removeFromMailboxes(id, ['Archive']);
    assert.deepEqual(Object.keys(server.copies('<a@example.org>')), ['INBOX']);
    assert.equal(await onlyId(mail), id);
    assertSafe(server.commands);
  });
}

test('changes: new, moved by the user, deleted; ids survive a restart', async (t) => {
  const env = await setupImap(t);
  const { mail, server } = env;
  server.addMessage('INBOX', seed);
  const id = await onlyId(mail);
  let state = await mail.getEmailState();

  server.addMessage('INBOX', { ...seed, subject: 'Second', messageId: '<b@example.org>' });
  let changes = await mail.getEmailChanges(state);
  assert.equal(changes.created.length, 1);
  const second = changes.created[0]!;

  server.move('INBOX', 1, 'Archive');
  changes = await mail.getEmailChanges(changes.newState);
  assert.deepEqual([changes.created, changes.updated, changes.destroyed], [[], [id], []]);
  state = changes.newState;
  await mail.close();

  const restarted = env.open();
  server.remove('INBOX', 2);
  changes = await restarted.getEmailChanges(state);
  assert.deepEqual([changes.created, changes.updated, changes.destroyed], [[], [], [second]]);
  assert.deepEqual((await meta(restarted, id)).mailboxIds, ['Archive']);
  await assert.rejects(() => restarted.getEmailChanges('nonsense'), CannotCalculateChangesError);

  const memory = env.open({ indexPath: ':memory:' });
  await assert.rejects(() => memory.getEmailChanges(changes.newState), CannotCalculateChangesError);
});

test('a UIDVALIDITY change forces a full resync and keeps ids and copies', async (t) => {
  const { mail, server } = await setupImap(t);
  server.addMessage('INBOX', seed);
  const id = await onlyId(mail);
  const label = await mail.createMailbox({ name: 'Label' });
  await mail.addToMailboxes(id, [label.id]);
  const state = await mail.getEmailState();

  server.renumber('INBOX');
  server.renumber('Label');
  await assert.rejects(() => mail.getEmailChanges(state), CannotCalculateChangesError);
  assert.equal(await onlyId(mail), id);
  const fresh = await mail.getEmailState();
  assert.deepEqual((await mail.getEmailChanges(fresh)).updated, []);
  // The copy is still known to be ours after the resync.
  await mail.removeFromMailboxes(id, [label.id]);
  assert.deepEqual(Object.keys(server.copies('<a@example.org>')), ['INBOX']);
  assertSafe(server.commands);
});

test('without UIDPLUS removal is refused and nothing is expunged', async (t) => {
  const { mail, server, warnings } = await setupImap(t, { uidplus: false });
  server.addMessage('INBOX', seed);
  const id = await onlyId(mail);
  const label = await mail.createMailbox({ name: 'Label' });
  await mail.addToMailboxes(id, [label.id]);
  assert.deepEqual((await meta(mail, id)).mailboxIds, ['INBOX', 'Label']);
  await assert.rejects(() => mail.removeFromMailboxes(id, [label.id]), ImapRemovalRefusedError);
  assert.deepEqual(Object.keys(server.copies('<a@example.org>')).sort(), ['INBOX', 'Label']);
  assert.ok(warnings.some((w) => w.includes('UIDPLUS')));
  assert.ok(!server.commands.includes('UID EXPUNGE') && !server.commands.includes('UID MOVE'));
  assertSafe(server.commands);
});

test('without CONDSTORE changes come from a UID and flags diff', async (t) => {
  const { mail, server } = await setupImap(t, { condstore: false });
  server.addMessage('INBOX', seed);
  server.addMessage('INBOX', { ...seed, subject: 'Second', messageId: '<b@example.org>' });
  const ids = (await mail.queryEmails()).ids;
  const [second, first] = ids as [string, string];
  const state = await mail.getEmailState();
  server.setFlags('INBOX', 1, ['\\Seen']);
  server.remove('INBOX', 2);
  server.addMessage('INBOX', { ...seed, subject: 'Third', messageId: '<c@example.org>' });
  const changes = await mail.getEmailChanges(state);
  assert.equal(changes.created.length, 1);
  assert.deepEqual([changes.updated, changes.destroyed], [[first], [second]]);
});

test('no custom keywords: labels are stored as mailboxes and recorded', async (t) => {
  const { mail, server, warnings } = await setupImap(
    t,
    { customKeywords: false },
    { keywordFolder: (kw) => (kw === '$ai/urgent' ? ['AI', 'Urgent'] : null) },
  );
  server.addMessage('INBOX', seed);
  const id = await onlyId(mail);
  const ai = await mail.createMailbox({ name: 'AI' });
  const urgent = await mail.createMailbox({ name: 'Urgent', parentId: ai.id });

  await mail.setKeywords(id, { add: ['$ai/urgent', '$ai/unmapped', '$seen'] });
  assert.deepEqual(server.flags('INBOX', 1), ['\\Seen']);
  assert.deepEqual((await meta(mail, id)).keywords, ['$ai/unmapped', '$seen']);
  await mail.addToMailboxes(id, [urgent.id]);
  assert.deepEqual((await meta(mail, id)).keywords, ['$ai/unmapped', '$ai/urgent', '$seen']);
  assert.ok(warnings.length > 0);

  const state = await mail.getEmailState();
  server.remove(urgent.id, 1); // the user takes the label off
  assert.deepEqual((await mail.getEmailChanges(state)).updated, [id]);
  assert.deepEqual((await meta(mail, id)).keywords, ['$ai/unmapped', '$seen']);
  await mail.setKeywords(id, { remove: ['$ai/unmapped'] });
  assert.deepEqual((await meta(mail, id)).keywords, ['$seen']);
});

test('Gmail: labels are X-GM-LABELS, no copies are made', async (t) => {
  const { mail, server } = await setupImap(t, { gmail: true });
  server.addMessage('[Gmail]/All Mail', { ...seed, labels: ['\\Inbox'] });
  const id = await onlyId(mail);
  assert.deepEqual((await meta(mail, id)).mailboxIds, ['INBOX', '[Gmail]/All Mail']);
  const ai = await mail.createMailbox({ name: 'AI' });
  const ci = await mail.createMailbox({ name: 'CI Failures', parentId: ai.id });
  const state = await mail.getEmailState();

  await mail.addToMailboxes(id, [ci.id]);
  assert.deepEqual(server.labels('[Gmail]/All Mail', 1), ['AI/CI Failures', '\\Inbox']);
  assert.deepEqual((await meta(mail, id)).mailboxIds, ['AI/CI Failures', 'INBOX', '[Gmail]/All Mail']);
  assert.deepEqual((await mail.getEmailChanges(state)).updated, [id]);

  await mail.removeFromMailboxes(id, [ci.id, 'INBOX']);
  assert.deepEqual(server.labels('[Gmail]/All Mail', 1), []);
  await assert.rejects(() => mail.removeFromMailboxes(id, ['[Gmail]/All Mail']), ImapRemovalRefusedError);
  await assert.rejects(() => mail.addToMailboxes(id, ['[Gmail]/Trash']), ImapRemovalRefusedError);
  assert.ok(!server.commands.some((c) => ['UID COPY', 'UID MOVE', 'UID EXPUNGE'].includes(c)));
  assertSafe(server.commands);
});

for (const [name, features] of [
  ['IDLE on the inbox', {}],
  ['polling without IDLE or CONDSTORE', { idle: false, condstore: false }],
] as const) {
  test(`watch: ${name}`, async (t) => {
    const { mail, server } = await setupImap(t, features, { pollIntervalMs: name.startsWith('IDLE') ? 600000 : 30 });
    let calls = 0;
    const watcher = mail.watchChanges({ onChange: () => calls++ });
    watcher.start();
    try {
      await watcher.waitUntilConnected(3000);
      if (name.startsWith('IDLE')) await waitFor(() => server.commands.includes('IDLE'), 3000, 'IDLE');
      server.addMessage('INBOX', seed);
      await waitFor(() => calls > 0, 3000, 'a change notification');
    } finally {
      await watcher.stop();
    }
  });
}

test('watch: polling notices another mailbox changing', async (t) => {
  const { mail, server } = await setupImap(t, {}, { pollIntervalMs: 30 });
  server.addMessage('Archive', seed);
  let calls = 0;
  const watcher = mail.watchChanges({ onChange: () => calls++ });
  watcher.start();
  try {
    await watcher.waitUntilConnected(3000);
    await waitFor(() => server.commands.filter((c) => c === 'STATUS').length >= 4, 3000, 'two polls');
    assert.equal(calls, 0, 'nothing changed yet');
    server.setFlags('Archive', 1, ['\\Seen']);
    await waitFor(() => calls > 0, 3000, 'a change notification');
  } finally {
    await watcher.stop();
  }
});
