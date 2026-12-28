import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  JmapClient,
  JmapHttpError,
  JmapMethodError,
  escapePointerToken,
  isCannotCalculateChanges,
  keywordPatch,
  mailboxPatch,
} from '../src/backends/jmap/client.ts';
import { PushListener, readSseEvents, type PushStateChange } from '../src/backends/jmap/push.ts';
import { FakeJmapServer } from './helpers/fake-jmap-server.ts';
import { sleep, waitFor } from './helpers/util.ts';

let server: FakeJmapServer;
let client: JmapClient;

before(async () => {
  server = new FakeJmapServer({ username: 'alice@example.test', password: 's3cret-pass' });
  await server.start();
  client = new JmapClient({ baseUrl: server.baseUrl, auth: { type: 'basic', username: 'alice@example.test', password: 's3cret-pass' } });
});

after(async () => {
  await server.stop();
});

test('patch helpers escape pointer tokens', () => {
  assert.equal(escapePointerToken('$ai/career/interviews'), '$ai~1career~1interviews');
  assert.equal(escapePointerToken('a~b/c'), 'a~0b~1c');
  assert.deepEqual(keywordPatch('$ai/career/interviews', true), ['keywords/$ai~1career~1interviews', true]);
  assert.deepEqual(keywordPatch('$ai/urgent', false), ['keywords/$ai~1urgent', null]);
  assert.deepEqual(mailboxPatch('mb9', true), ['mailboxIds/mb9', true]);
});

test('session discovery, account id and basic auth', async () => {
  const session = await client.getSession();
  assert.match(session.apiUrl, /\/jmap\/api$/);
  assert.match(session.eventSourceUrl ?? '', /\{types\}/);
  assert.equal(await client.accountId(), server.accountId);
  const last = server.requests[server.requests.length - 1];
  assert.equal(last.auth, 'basic');
});

test('wrong credentials fail with 401 and do not leak the password', async () => {
  const bad = new JmapClient({ baseUrl: server.baseUrl, auth: { type: 'basic', username: 'alice@example.test', password: 'wrong-password-xyz' } });
  await assert.rejects(bad.getSession(), (err: unknown) => {
    assert.ok(err instanceof JmapHttpError);
    assert.equal(err.status, 401);
    assert.ok(!err.message.includes('wrong-password-xyz'));
    assert.ok(!err.message.includes('s3cret-pass'));
    return true;
  });
  const noAuth = await fetch(`${server.baseUrl}/jmap/api`, { method: 'POST', body: '{}' });
  assert.equal(noAuth.status, 401);
});

test('bearer token auth is supported', async () => {
  const tokServer = new FakeJmapServer({ token: 'tok-abc-123' });
  await tokServer.start();
  try {
    const c = new JmapClient({ baseUrl: tokServer.baseUrl, auth: { type: 'bearer', token: 'tok-abc-123' } });
    const session = await c.getSession();
    assert.ok(session.apiUrl.startsWith(tokServer.baseUrl));
    const boxes = await c.getMailboxes();
    assert.equal(boxes.mailboxes.length, 3);
    assert.ok(tokServer.requests.length > 0 && tokServer.requests.every((r) => r.auth === 'bearer'));
    const badToken = new JmapClient({ baseUrl: tokServer.baseUrl, auth: { type: 'bearer', token: 'nope' } });
    await assert.rejects(badToken.getSession(), (err: unknown) => err instanceof JmapHttpError && err.status === 401);
  } finally {
    await tokServer.stop();
  }
});

test('Mailbox/get, Mailbox/changes and Mailbox/set create', async () => {
  const { mailboxes, state } = await client.getMailboxes();
  const names = mailboxes.map((m) => m.name);
  assert.deepEqual(names, ['Inbox', 'Archive', 'Trash']);
  assert.equal(mailboxes[0].role, 'inbox');
  assert.equal(typeof state, 'string');

  const created = await client.createMailbox({ name: 'AI', parentId: null });
  assert.match(created.id, /^mb\d+$/);
  const child = await client.createMailbox({ name: 'Career', parentId: created.id });
  assert.equal(child.parentId, created.id);
  const mb = await client.getMailboxes();
  assert.ok(mb.mailboxes.some((m) => m.id === child.id && m.name === 'Career'));

  // Duplicate sibling names are rejected by the server as a SetError.
  await assert.rejects(client.createMailbox({ name: 'AI', parentId: null }), (err: unknown) => {
    assert.ok(err instanceof JmapMethodError);
    assert.equal(err.type, 'invalidProperties');
    return true;
  });

  const changes = await client.getMailboxChanges(state);
  assert.deepEqual(changes.created.sort(), [created.id, child.id].sort());
  assert.equal(changes.newState, (await client.getMailboxes()).state);
});

test('Email/query: sorting, limit, pagination and the after filter', async () => {
  const qs = new FakeJmapServer({ maxQueryLimit: 3 });
  await qs.start();
  try {
    const c = new JmapClient({ baseUrl: qs.baseUrl, auth: { type: 'basic', username: qs.username, password: qs.password } });
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      ids.push(qs.addEmail({ from: `sender${i}@example.test`, subject: `Mail ${i}`, text: `body ${i}`, receivedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
    }
    const first = await c.queryEmails({ sort: [{ property: 'receivedAt', isAscending: false }], limit: 10, calculateTotal: true });
    assert.equal(first.ids.length, 3);
    assert.equal(first.limit, 3);
    assert.equal(first.total, 7);
    assert.deepEqual(first.ids, [ids[6], ids[5], ids[4]]);
    const second = await c.queryEmails({ sort: [{ property: 'receivedAt', isAscending: false }], limit: 10, position: 3 });
    assert.deepEqual(second.ids, [ids[3], ids[2], ids[1]]);
    const third = await c.queryEmails({ sort: [{ property: 'receivedAt', isAscending: false }], limit: 10, position: 6 });
    assert.deepEqual(third.ids, [ids[0]]);
    const asc = await c.queryEmails({ sort: [{ property: 'receivedAt', isAscending: true }], limit: 2 });
    assert.deepEqual(asc.ids, [ids[0], ids[1]]);
    const after = await c.queryEmails({ filter: { after: new Date(Date.UTC(2026, 0, 5)).toISOString() } });
    assert.deepEqual(after.ids, [ids[6], ids[5]]);
  } finally {
    await qs.stop();
  }
});

test('Email/get returns requested properties, body values and header fields', async () => {
  const id = server.addEmail({
    from: { name: 'GitHub', email: 'notifications@github.com' },
    to: ['alice@example.test'],
    subject: 'CI run failed',
    text: 'Build #42 failed on main.',
    headers: { 'List-Id': 'repo.lists.example.test', 'X-Custom': 'hello' },
    keywords: ['$seen'],
  });
  const res = await client.getEmails(
    [id, 'M-missing'],
    ['id', 'blobId', 'mailboxIds', 'keywords', 'subject', 'from', 'to', 'bodyValues', 'headers', 'header:List-Id:asText', 'header:Absent:asText'],
  );
  assert.deepEqual(res.notFound, ['M-missing']);
  assert.equal(res.list.length, 1);
  const e = res.list[0];
  assert.equal(e.subject, 'CI run failed');
  assert.deepEqual(e.from, [{ name: 'GitHub', email: 'notifications@github.com' }]);
  assert.equal(e.bodyValues!['1'].value, 'Build #42 failed on main.');
  assert.deepEqual(e.keywords, { $seen: true });
  assert.ok(Array.isArray(e.headers) && e.headers.includes('List-Id'));
  assert.equal(e['header:List-Id:asText'], 'repo.lists.example.test');
  assert.equal('header:Absent:asText' in e, false);

  await assert.rejects(client.getEmails([id], ['id', 'bogusProperty']), (err: unknown) => err instanceof JmapMethodError && err.type === 'invalidArguments');
});

test('Email/get: body values come back only when asked for (RFC 8621 4.2), and getEmails asks', async () => {
  const id = server.addEmail({ from: 'carol@example.test', to: ['alice@example.test'], subject: 'Body check', text: 'The body text the worker needs.' });
  const accountId = await client.accountId();
  const props = ['id', 'textBody', 'bodyValues'];
  // A spec-following server leaves bodyValues empty without a fetch flag.
  const plain = await client.call('Email/get', { accountId, ids: [id], properties: props });
  assert.deepEqual(plain.list[0].bodyValues, {});
  const asked = await client.call('Email/get', { accountId, ids: [id], properties: props, fetchTextBodyValues: true });
  assert.equal(asked.list[0].bodyValues['1'].value, 'The body text the worker needs.');
  const cut = await client.call('Email/get', { accountId, ids: [id], properties: props, fetchAllBodyValues: true, maxBodyValueBytes: 8 });
  assert.equal(cut.list[0].bodyValues['1'].value, 'The body');
  assert.equal(cut.list[0].bodyValues['1'].isTruncated, true);
  // The client sets the flag itself whenever bodyValues is requested.
  const res = await client.getEmails([id], props);
  assert.equal(res.list[0].bodyValues!['1'].value, 'The body text the worker needs.');
});

test('Email/changes tracks created/updated/destroyed with pagination and cannotCalculateChanges', async () => {
  const s = new FakeJmapServer();
  await s.start();
  try {
    const c = new JmapClient({ baseUrl: s.baseUrl, auth: { type: 'basic', username: s.username, password: s.password } });
    const base = await c.getEmailState();
    assert.match(base, /^\d+$/);
    const a = s.addEmail({ from: 'a@example.test', subject: 'A', text: 'a' });
    const b = s.addEmail({ from: 'b@example.test', subject: 'B', text: 'b' });
    const d = s.addEmail({ from: 'd@example.test', subject: 'D', text: 'd' });
    s.setKeywords(a, ['$seen']);
    s.replaceEmailContent(b, { text: 'b changed' });
    s.removeEmail(d);

    const all = await c.getEmailChanges(base);
    // Created-and-then-changed emails are reported once, under created (RFC 8620 section 5.2).
    assert.deepEqual(all.created, [a, b]);
    assert.deepEqual(all.updated, []);
    assert.deepEqual(all.destroyed, [d]);
    assert.equal(all.hasMoreChanges, false);

    // An email that changes after the previous sync shows up under updated.
    const baseline = all.newState;
    s.setKeywords(a, ['$flagged']);
    const upd = await c.getEmailChanges(baseline);
    assert.deepEqual(upd.created, []);
    assert.deepEqual(upd.updated, [a]);
    assert.deepEqual(upd.destroyed, []);

    const p1 = await c.getEmailChanges(base, 1);
    assert.equal(p1.hasMoreChanges, true);
    assert.equal(p1.created.length, 1);
    const p2 = await c.getEmailChanges(p1.newState, 10);
    assert.equal(p2.hasMoreChanges, false);
    const merged = new Set([...p1.created, ...p2.created]);
    assert.deepEqual([...merged].sort(), [a, b].sort());

    await assert.rejects(c.getEmailChanges('999999'), (err: unknown) => isCannotCalculateChanges(err));
    await assert.rejects(c.getEmailChanges('not-a-state'), (err: unknown) => isCannotCalculateChanges(err));

    // Trimming the log makes an old sinceState fail with cannotCalculateChanges.
    const beforeTrim = await c.getEmailState();
    s.addEmail({ from: 'e@example.test', subject: 'E', text: 'e' });
    s.trimEmailChangesBefore(Number(beforeTrim) + 1);
    await assert.rejects(c.getEmailChanges(beforeTrim), (err: unknown) => isCannotCalculateChanges(err));
  } finally {
    await s.stop();
  }
});

test('Email/set patches add and remove keywords (with slashes) and mailbox memberships', async () => {
  const id = server.addEmail({ from: 'x@example.test', subject: 'Patch me', text: 'hi', keywords: ['$seen', 'project-x'] });
  const before = server.snapshot(id);
  assert.deepEqual(before.mailboxIds, [server.inboxId]);

  const r1 = await client.patchEmail(id, {
    ...Object.fromEntries([keywordPatch('$ai/career/interviews', true), keywordPatch('$ai/urgent', true), mailboxPatch(server.archiveId, true)]),
  });
  assert.ok(Number(r1.newState) > Number(r1.oldState));
  assert.deepEqual(server.snapshot(id).keywords, ['$ai/career/interviews', '$ai/urgent', '$seen', 'project-x']);
  assert.deepEqual(server.snapshot(id).mailboxIds, [server.inboxId, server.archiveId].sort());

  await client.patchEmail(id, {
    ...Object.fromEntries([keywordPatch('$ai/career/interviews', false), mailboxPatch(server.archiveId, false)]),
  });
  assert.deepEqual(server.snapshot(id).keywords, ['$ai/urgent', '$seen', 'project-x']);
  assert.deepEqual(server.snapshot(id).mailboxIds, [server.inboxId]);

  // Removing the only mailbox is rejected by the server.
  await assert.rejects(client.patchEmail(id, Object.fromEntries([mailboxPatch(server.inboxId, false)])), (err: unknown) => {
    assert.ok(err instanceof JmapMethodError);
    assert.equal(err.type, 'invalidProperties');
    return true;
  });
  // Unknown mailbox and unknown email produce SetErrors too.
  await assert.rejects(client.patchEmail(id, Object.fromEntries([mailboxPatch('mb-nope', true)])), (err: unknown) => err instanceof JmapMethodError && err.type === 'invalidProperties');
  await assert.rejects(client.patchEmail('M-nope', Object.fromEntries([keywordPatch('$ai/urgent', true)])), (err: unknown) => err instanceof JmapMethodError && err.type === 'notFound');
  // An unescaped slash in a keyword patch path is an invalid patch.
  await assert.rejects(client.patchEmail(id, { 'keywords/$ai/urgent': true }), (err: unknown) => err instanceof JmapMethodError && err.type === 'invalidPatch');
});

test('readSseEvents parses multi-line events', async () => {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode('event: ping\r\ndata: {}\r\n\r\n: comment\nevent: state\ndata: {"a":'));
      controller.enqueue(enc.encode('1}\n\n'));
      controller.close();
    },
  });
  const events: { event: string; data: string }[] = [];
  for await (const ev of readSseEvents(stream)) events.push(ev);
  assert.deepEqual(events, [
    { event: 'ping', data: '{}' },
    { event: 'state', data: '{"a":1}' },
  ]);
});

test('push: state events arrive over the event source, connection reconnects after a drop', async () => {
  const s = new FakeJmapServer();
  await s.start();
  const c = new JmapClient({ baseUrl: s.baseUrl, auth: { type: 'basic', username: s.username, password: s.password } });
  const events: PushStateChange[] = [];
  const statuses: { connected: boolean; error?: string }[] = [];
  const listener = new PushListener(c, {
    onStateChange: (e) => events.push(e),
    onStatus: (st) => statuses.push(st),
    minDelayMs: 15,
    maxDelayMs: 60,
  });
  try {
    listener.start();
    await listener.waitUntilConnected();
    await s.waitForSseClients(1);
    assert.equal(listener.isConnected, true);

    const id = s.addEmail({ from: 'p@example.test', subject: 'Push me', text: 'hello' });
    await waitFor(() => events.length >= 1, 2000, 'first state event');
    assert.equal(events[0]['@type'], 'StateChange');
    assert.equal(events[0].changed[s.accountId].Email, s.emailState);
    assert.equal(listener.reconnects, 0);

    // Server drops the stream; listener reconnects and receives new events.
    s.dropSseConnections();
    await waitFor(() => listener.isConnected && s.sseClientCount() === 1 && listener.reconnects >= 1, 3000, 'reconnect');
    s.setKeywords(id, ['$seen']);
    await waitFor(() => events.length >= 2, 2000, 'second state event');
    assert.equal(events[1].changed[s.accountId].Email, s.emailState);
    assert.ok(statuses.some((st) => st.connected === false));
  } finally {
    await listener.stop();
    await s.stop();
  }
  await sleep(10);
});
