// End-to-end tests for the web inbox's /api/mail endpoints and the tracking pixel: the dashboard
// on 127.0.0.1, a supervisor with a fake clock and no timers, and the in-repo fake JMAP server.
// Every account, address and password is made up; no real mail server or AI is contacted.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startInbox, Client } from './helpers/inbox-env.ts';
import { waitFor } from './helpers/util.ts';
import type { AgentFakeJmapServer } from './helpers/agent-fake-jmap.ts';

const HOUR = 3_600_000;

function seedBasic(s: AgentFakeJmapServer): void {
  // M1, M2: one thread (a reply), M3: HTML mail with a tracker, M4: with an attachment.
  s.addEmail({ subject: 'Project kickoff', from: { name: 'Ann Able', email: 'ann@example.test' }, text: 'Can we meet Monday?', messageId: '<kick@example.test>' });
  s.addEmail({
    subject: 'Re: Project kickoff',
    from: { name: 'Ann Able', email: 'ann@example.test' },
    text: 'Following up.\n\nOn Monday, Owner wrote:\n> Sure, Monday works.\n> See you then.',
    inReplyTo: ['<kick@example.test>'],
    references: ['<kick@example.test>'],
  });
  s.addEmail({
    subject: 'Big sale',
    from: { name: 'Shop News', email: 'news@shop.example' },
    text: 'Sale now on',
    html: '<p onclick="x()">Sale <b>now</b> on</p><script>alert(1)</script><img src="https://tracker.example/open.gif"><a href="javascript:alert(2)">click</a>',
    headers: { 'List-Unsubscribe': '<https://shop.example/unsub>' },
  });
  s.addEmail({
    subject: 'Invoice 42',
    from: { email: 'billing@vendor.example' },
    text: 'Invoice attached.',
    attachments: [
      { name: 'invoice.txt', type: 'text/plain', content: 'Invoice 42: 10 EUR' },
      { name: 'page.html', type: 'text/html', content: '<script>alert(1)</script>' },
    ],
  });
}

// ---------------------------------------------------------------- sign-in and Origin

const GETS = [
  '/api/mail/bootstrap',
  '/api/mail/threads?tab=inbox',
  '/api/mail/thread/T1',
  '/api/mail/body/M1',
  '/api/mail/blob/M4/att-M4-0',
  '/api/mail/mutes',
  '/api/mail/scheduled',
  '/api/mail/contacts?q=an',
  '/api/mail/person?email=ann%40example.test',
  '/api/mail/read-status',
  '/api/mail/opens',
  '/api/mail/snippets',
  '/api/mail/events',
  '/api/mail/draft/M1',
  '/api/mail/sends/abc',
];
const POSTS: Array<[string, unknown]> = [
  ['/api/mail/action', { action: 'trash', threadIds: ['T1'] }],
  ['/api/mail/undo', { auditId: 1 }],
  ['/api/mail/mute', { threadId: 'T1' }],
  ['/api/mail/unmute', { threadId: 'T1' }],
  ['/api/mail/unsubscribe', { emailId: 'M3' }],
  ['/api/mail/snooze', { threadId: 'T1', optionId: 'tomorrow' }],
  ['/api/mail/compose', { mode: 'reply', emailId: 'M1' }],
  ['/api/mail/send', { to: ['x@example.test'], subject: 's', text: 't' }],
  ['/api/mail/draft', { to: ['x@example.test'], subject: 's', text: 't' }],
  ['/api/mail/draft/M1/discard', {}],
  ['/api/mail/snippets', { name: 'n', body: 'b' }],
  ['/api/mail/snippets/1', { name: 'n', body: 'b' }],
  ['/api/mail/snippets/1/delete', {}],
  ['/api/mail/label-color', { keyword: '$label:newsletters', color: '#112233' }],
  ['/api/mail/images', { sender: 'news@shop.example', allow: true }],
  ['/api/mail/upload', {}],
  ['/api/mail/sends/abc/cancel', {}],
];

test('every mail endpoint needs sign-in, and the Origin/fetch-site checks block other sites', async (t) => {
  const f = await startInbox(t, { seed: seedBasic, signIn: false });
  const before = { mutating: f.server.mutatingCalls, submissions: f.server.submissions.length };
  const anon = f.client;
  for (const path of GETS) {
    const r = await anon.get(path);
    assert.equal(r.status, 401, `GET ${path} signed out`);
  }
  for (const [path, body] of POSTS) {
    const r = await anon.post(path, body);
    assert.equal(r.status, 401, `POST ${path} signed out`);
  }
  await anon.signIn();
  for (const [path, body] of POSTS) {
    const evil = await anon.req('POST', path, { body, origin: 'https://evil.example' });
    assert.equal(evil.status, 403, `POST ${path} from another origin`);
    const none = await anon.req('POST', path, { body, origin: null });
    assert.equal(none.status, 403, `POST ${path} without Origin`);
  }
  for (const path of GETS) {
    const r = await anon.req('GET', path, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(r.status, 403, `GET ${path} from another site`);
    const r2 = await anon.req('GET', path, { headers: { 'Sec-Fetch-Site': 'same-site' } });
    assert.equal(r2.status, 403, `GET ${path} from a sibling site`);
  }
  // Nothing reached the mail server's write side.
  assert.equal(f.server.mutatingCalls, before.mutating);
  assert.equal(f.server.submissions.length, before.submissions);
  // Signed in, same origin: works.
  const ok = await anon.get('/api/mail/bootstrap');
  assert.equal(ok.status, 200);
  assert.ok(!JSON.stringify(ok.json).includes(f.server.password), 'the mail password never reaches the browser');
});

// ---------------------------------------------------------------- reading

test('list, thread, search and the HTML body are served safely', async (t) => {
  const f = await startInbox(t, { seed: seedBasic });
  const c = f.client;
  const boot = (await c.get('/api/mail/bootstrap')).json;
  assert.deepEqual(boot.tabs.map((x: { id: string }) => x.id), ['inbox']);
  assert.equal(boot.settings.undoSendSeconds, 10);
  assert.equal(boot.settings.readReceipts, false);
  assert.equal(boot.settings.tracking.enabled, false);

  const list = (await c.get('/api/mail/threads?tab=inbox')).json;
  assert.equal(list.total, 3, 'collapsed to threads');
  const kick = list.threads.find((x: { subject: string }) => x.subject === 'Re: Project kickoff');
  assert.equal(kick.count, 2);
  assert.equal(kick.unread, true);
  const inv = list.threads.find((x: { subject: string }) => x.subject === 'Invoice 42');
  assert.equal(inv.hasAttachment, true);

  const thread = (await c.get(`/api/mail/thread/${kick.threadId}`)).json;
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[1].text.includes('> Sure'), false, 'quoted text is split off');
  assert.match(thread.messages[1].quoted, /> Sure, Monday works\./);
  assert.equal(thread.contact.email, 'ann@example.test');

  const found = (await c.get(`/api/mail/threads?q=${encodeURIComponent('from:billing has:attachment')}`)).json;
  assert.deepEqual(found.threads.map((x: { subject: string }) => x.subject), ['Invoice 42']);
  const bad = await c.get(`/api/mail/threads?q=${encodeURIComponent('in:nowhere')}`);
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /no folder called "nowhere"/);

  // HTML body: sanitized, sandboxed, no scripts, remote images blocked until asked for.
  const sale = list.threads.find((x: { subject: string }) => x.subject === 'Big sale');
  const body = await c.get(`/api/mail/body/${sale.emailId}`);
  assert.equal(body.status, 200);
  assert.match(body.headers.get('content-type') ?? '', /^text\/html/);
  const csp = body.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /\bsandbox\b/);
  assert.ok(!/allow-scripts/.test(csp));
  assert.ok(!/img-src[^;]*https:/.test(csp), 'no remote images by default');
  assert.equal(body.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.ok(!/<script|onclick|javascript:|tracker\.example/i.test(body.text));
  assert.match(body.text, /data-blocked-images="1"/);
  const shown = await c.get(`/api/mail/body/${sale.emailId}?images=1`);
  assert.match(shown.headers.get('content-security-policy') ?? '', /img-src[^;]*https:/);
  assert.match(shown.text, /tracker\.example\/open\.gif/);
  assert.ok(!/<script/i.test(shown.text));
  // "Always show images from this sender".
  assert.equal((await c.post('/api/mail/images', { sender: 'news@shop.example', allow: true })).status, 200);
  assert.match((await c.get(`/api/mail/body/${sale.emailId}`)).text, /tracker\.example/);
  assert.equal((await c.post('/api/mail/images', { sender: 'news@shop.example', allow: false })).status, 200);
  assert.ok(!/tracker\.example/.test((await c.get(`/api/mail/body/${sale.emailId}`)).text));

  // Attachments: download as attachment; HTML is never served as HTML; only the email's own blobs.
  const txt = await c.get(`/api/mail/blob/${inv.emailId}/att-${inv.emailId}-0`);
  assert.equal(txt.status, 200);
  assert.equal(txt.text, 'Invoice 42: 10 EUR');
  assert.match(txt.headers.get('content-disposition') ?? '', /^attachment/);
  const preview = await c.get(`/api/mail/blob/${inv.emailId}/att-${inv.emailId}-0?inline=1`);
  assert.match(preview.headers.get('content-disposition') ?? '', /^inline/);
  const html = await c.get(`/api/mail/blob/${inv.emailId}/att-${inv.emailId}-1?inline=1`);
  assert.equal(html.headers.get('content-type'), 'application/octet-stream');
  assert.match(html.headers.get('content-disposition') ?? '', /^attachment/);
  assert.match(html.headers.get('content-security-policy') ?? '', /sandbox/);
  const foreign = await c.get(`/api/mail/blob/${sale.emailId}/att-${inv.emailId}-0`);
  assert.equal(foreign.status, 404);
});

// ---------------------------------------------------------------- actions

test('trash moves to Trash and never deletes; actions are audited and undoable', async (t) => {
  const f = await startInbox(t, { seed: seedBasic });
  const c = f.client;
  const s = f.server;
  const kick = s.email('M2').threadId;
  const trash = await c.post('/api/mail/action', { action: 'trash', threadIds: [kick] });
  assert.equal(trash.status, 200);
  assert.equal(trash.json.changed, 2);
  for (const id of ['M1', 'M2']) assert.deepEqual(s.snapshot(id).mailboxIds, [s.trashId]);
  assert.deepEqual(s.deletedIds, [], 'nothing destroyed');
  assert.ok(!s.apiCalls.some((x) => x.method === 'Email/set' && x.args.destroy !== undefined), 'no Email/set destroy was sent');
  // Trash again from Trash: still no destroy.
  await c.post('/api/mail/action', { action: 'trash', threadIds: [kick] });
  assert.deepEqual(s.deletedIds, []);
  // Undo puts them back.
  const undo = await c.post('/api/mail/undo', { auditId: trash.json.auditId });
  assert.equal(undo.status, 200);
  for (const id of ['M1', 'M2']) assert.deepEqual(s.snapshot(id).mailboxIds, [s.inboxId]);

  // Archive, star, read, label (new labels are registered as tags).
  await c.post('/api/mail/action', { action: 'star', threadIds: [kick] });
  assert.ok(s.snapshot('M1').keywords.includes('$flagged'));
  await c.post('/api/mail/action', { action: 'read', threadIds: [kick] });
  assert.ok(s.snapshot('M2').keywords.includes('$seen'));
  const unread = await c.post('/api/mail/action', { action: 'unread', threadIds: [kick] });
  assert.equal(unread.json.changed, 1, 'unread marks only the newest message');
  assert.ok(!s.snapshot('M2').keywords.includes('$seen'));
  const lbl = await c.post('/api/mail/action', { action: 'label_add', threadIds: [kick], label: 'Clients' });
  assert.equal(lbl.status, 200);
  assert.ok(s.snapshot('M1').keywords.includes('$label:clients'));
  const arch = await c.post('/api/mail/action', { action: 'archive', threadIds: [kick] });
  assert.deepEqual(s.snapshot('M1').mailboxIds, [s.archiveId]);
  await c.post('/api/mail/undo', { auditId: arch.json.auditId });
  assert.deepEqual(s.snapshot('M1').mailboxIds, [s.inboxId]);
  const spam = await c.post('/api/mail/action', { action: 'spam', emailIds: ['M3'] });
  assert.equal(spam.status, 200);
  assert.deepEqual(s.snapshot('M3').mailboxIds, [s.junkId]);
  await c.post('/api/mail/action', { action: 'not_spam', emailIds: ['M3'] });
  assert.deepEqual(s.snapshot('M3').mailboxIds, [s.inboxId]);
  assert.equal((await c.post('/api/mail/action', { action: 'destroy', emailIds: ['M3'] })).status, 400);
  assert.deepEqual(s.deletedIds, []);
});

test('mute archives the thread now and any new mail in it later', async (t) => {
  const f = await startInbox(t, { seed: seedBasic });
  const s = f.server;
  const kick = s.email('M2').threadId;
  const r = await f.client.post('/api/mail/mute', { threadId: kick });
  assert.equal(r.status, 200);
  assert.deepEqual(s.snapshot('M2').mailboxIds, [s.archiveId]);
  assert.equal((await f.client.get('/api/mail/mutes')).json.mutes.length, 1);
  const late = s.addEmail({ subject: 'Re: Project kickoff', from: 'ann@example.test', text: 'One more thing', inReplyTo: ['<kick@example.test>'] });
  assert.equal(s.email(late).threadId, kick);
  await f.inbox().sweepMuted();
  assert.deepEqual(s.snapshot(late).mailboxIds, [s.archiveId]);
  await f.client.post('/api/mail/unmute', { threadId: kick });
  assert.equal((await f.client.get('/api/mail/mutes')).json.mutes.length, 0);
});

test('snooze moves the thread to the Snoozed folder and records when it comes back', async (t) => {
  const f = await startInbox(t, { seed: seedBasic, mutate: (raw) => (raw.snooze = { enabled: true }) });
  const s = f.server;
  const r = await f.client.post('/api/mail/snooze', { threadId: s.email('M3').threadId, optionId: 'tomorrow' });
  assert.equal(r.status, 200, r.text);
  const folder = s.mailboxByName('Tomorrow');
  assert.ok(folder);
  assert.deepEqual(s.snapshot('M3').mailboxIds, [folder.id]);
  assert.ok(Date.parse(r.json.wakeAt) > f.clock.now());
  const custom = await f.client.post('/api/mail/snooze', { threadId: s.email('M4').threadId, until: new Date(f.clock.now() + 3 * HOUR).toISOString() });
  assert.equal(custom.status, 200, custom.text);
  assert.equal(custom.json.wakeAt, new Date(f.clock.now() + 3 * HOUR).toISOString());
  const off = await startInbox(t, { seed: seedBasic });
  assert.equal((await off.client.post('/api/mail/snooze', { threadId: off.server.email('M3').threadId, optionId: 'tomorrow' })).status, 409);
});

// ---------------------------------------------------------------- sending

test('undo send: cancelled inside the window it never goes out; after the window it is sent', async (t) => {
  const f = await startInbox(t, { seed: seedBasic });
  const c = f.client;
  const sent = await c.post('/api/mail/send', { to: ['zed@example.test'], subject: 'Hello', text: 'First try' });
  assert.equal(sent.status, 200, sent.text);
  assert.equal(sent.json.status, 'held');
  assert.equal(sent.json.undoSeconds, 10);
  assert.equal(Date.parse(sent.json.releaseAt), f.clock.now() + 10_000);
  f.clock.advance(5_000);
  const cancel = await c.post(`/api/mail/sends/${sent.json.sendId}/cancel`, {});
  assert.equal(cancel.status, 200, cancel.text);
  assert.equal(cancel.json.status, 'cancelled');
  f.clock.advance(60_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 0, 'nothing was submitted');

  const second = await c.post('/api/mail/send', { to: ['zed@example.test'], subject: 'Hello again', text: 'Second try', html: '<p>Second <b>try</b><script>x()</script></p>' });
  f.clock.advance(9_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 0, 'still inside the window');
  f.clock.advance(2_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 1);
  const email = f.server.email(f.server.submissions[0].emailId);
  assert.equal(email.subject, 'Hello again');
  assert.equal(email.text, 'Second try');
  assert.match(email.html ?? '', /<b>try<\/b>/);
  assert.ok(!/<script/i.test(email.html ?? ''), 'outgoing HTML is sanitized too');
  assert.equal((await c.get(`/api/mail/sends/${second.json.sendId}`)).json.status, 'sent');
  const late = await c.post(`/api/mail/sends/${second.json.sendId}/cancel`, {});
  assert.equal(late.status, 409);
});

test('send later without server support: stored durably, survives a restart, sent at its time, cancellable', async (t) => {
  const f = await startInbox(t, { seed: seedBasic, fake: { futureRelease: false } });
  const c = f.client;
  const at = new Date(f.clock.now() + 2 * HOUR).toISOString();
  const keep = await c.post('/api/mail/send', { to: ['later@example.test'], subject: 'Later', text: 'Sent later', sendAt: at });
  assert.equal(keep.status, 200, keep.text);
  const drop = await c.post('/api/mail/send', { to: ['later@example.test'], subject: 'Never', text: 'Cancelled', sendAt: at });
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 0);
  let sched = (await c.get('/api/mail/scheduled')).json.sends;
  assert.deepEqual(sched.map((x: { subject: string }) => x.subject).sort(), ['Later', 'Never']);
  assert.ok(sched.every((x: { heldBy: string; sendAt: string }) => x.heldBy === 'Unburdened' && x.sendAt === at));
  assert.equal((await c.post(`/api/mail/sends/${drop.json.sendId}/cancel`, {})).status, 200);

  // Restart everything: the scheduled send is still there and still due at its time.
  await f.sup.reload();
  sched = (await c.get('/api/mail/scheduled')).json.sends;
  assert.deepEqual(sched.map((x: { subject: string }) => x.subject), ['Later']);
  f.clock.set(Date.parse(at) - 60_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 0, 'not before its time');
  f.clock.set(Date.parse(at) + 1_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 1);
  assert.equal(f.server.email(f.server.submissions[0].emailId).subject, 'Later');
  assert.equal(f.server.submissions[0].sendAt, null, 'submitted by Unburdened at the time, not held by the server');
  assert.equal((await c.get(`/api/mail/sends/${drop.json.sendId}`)).json.status, 'cancelled');
});

test('send later with server FUTURERELEASE: the server holds it, and cancelling cancels the submission', async (t) => {
  const f = await startInbox(t, { seed: seedBasic, fake: { maxDelayedSend: 7 * 86_400 } });
  const c = f.client;
  const at = new Date(f.clock.now() + 3 * HOUR).toISOString();
  const r = await c.post('/api/mail/send', { to: ['srv@example.test'], subject: 'Server held', text: 'x', sendAt: at });
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 1);
  assert.equal(f.server.submissions[0].sendAt, at);
  const sched = (await c.get('/api/mail/scheduled')).json.sends;
  assert.equal(sched.length, 1);
  assert.equal(sched[0].heldBy, 'mail server');
  const cancel = await c.post(`/api/mail/sends/${r.json.sendId}/cancel`, {});
  assert.equal(cancel.status, 200, cancel.text);
  assert.equal(f.server.submissions[0].undoStatus, 'canceled');
  const emailId = f.server.submissions[0].emailId;
  assert.deepEqual(f.server.snapshot(emailId).mailboxIds, [f.server.draftsId], 'back in Drafts');
  assert.equal((await c.get('/api/mail/scheduled')).json.sends.length, 0);

  // Longer than the server's maxDelayedSend: Unburdened keeps it locally instead.
  const far = new Date(f.clock.now() + 10 * 86_400_000).toISOString();
  await c.post('/api/mail/send', { to: ['srv@example.test'], subject: 'Far', text: 'x', sendAt: far });
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  assert.equal(f.server.submissions.length, 1, 'not handed to the server');
  const s2 = (await c.get('/api/mail/scheduled')).json.sends;
  assert.equal(s2[0].heldBy, 'Unburdened');
});

test('reply threading, Instant Intro (introducer to Bcc) and Quick Quote over the API', async (t) => {
  const f = await startInbox(t, {
    seed: (s) => {
      s.addEmail({
        subject: 'Intro: Owner <> Neil',
        from: { name: 'Ivy Introducer', email: 'ivy@example.test' },
        to: ['owner@example.test', { name: 'Neil New', email: 'neil@example.test' }],
        cc: ['cara@example.test'],
        text: 'Owner, meet Neil.\nNeil, meet Owner.\nTalk about the launch date.',
        messageId: '<intro@example.test>',
      });
    },
  });
  const c = f.client;
  const intro = await c.post('/api/mail/compose', { mode: 'intro', emailId: 'M1' });
  assert.equal(intro.status, 200, intro.text);
  assert.deepEqual(intro.json.bcc, ['ivy@example.test']);
  assert.deepEqual([...intro.json.to].sort(), ['cara@example.test', 'neil@example.test']);
  assert.deepEqual(intro.json.cc, []);
  assert.match(intro.json.text, /^Thanks Ivy, moving you to Bcc\./);
  const sent = await c.post('/api/mail/send', { mode: 'intro', replyToEmailId: 'M1', to: intro.json.to, cc: [], bcc: intro.json.bcc, subject: intro.json.subject, text: intro.json.text });
  assert.equal(sent.status, 200, sent.text);
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  const out = f.server.email(f.server.submissions[0].emailId);
  assert.deepEqual(out.bcc.map((a) => a.email), ['ivy@example.test']);
  assert.deepEqual(out.to.map((a) => a.email).sort(), ['cara@example.test', 'neil@example.test']);
  assert.equal(out.threadId, f.server.email('M1').threadId, 'the reply joins the thread');
  assert.deepEqual(out.inReplyTo, ['<intro@example.test>']);

  const qq = await c.post('/api/mail/compose', { mode: 'reply', emailId: 'M1', quote: 'Talk about the launch date.' });
  assert.equal(qq.status, 200);
  assert.match(qq.json.text, /> Talk about the launch date\./);
  assert.ok(!qq.json.text.includes('meet Neil'), 'only the selection is quoted');
  assert.deepEqual(qq.json.to, ['ivy@example.test']);
});

test('attachments upload as blobs and go out with the message; drafts autosave to Drafts', async (t) => {
  const f = await startInbox(t, { seed: seedBasic });
  const c = f.client;
  const form = await c.req('POST', '/api/mail/upload', { raw: 'a=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.status, 415, 'a plain HTML form cannot upload');
  const up = await c.req('POST', '/api/mail/upload', { raw: 'hello file', headers: { 'Content-Type': 'text/csv', 'X-File-Name': encodeURIComponent('notes.csv') } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.name, 'notes.csv');
  const d1 = await c.post('/api/mail/draft', { to: ['pat@example.test'], subject: 'Draft', text: 'v1' });
  assert.equal(d1.status, 200, d1.text);
  assert.ok(f.server.snapshot(d1.json.draftId).keywords.includes('$draft'));
  const d2 = await c.post('/api/mail/draft', { draftId: d1.json.draftId, to: ['pat@example.test'], subject: 'Draft', text: 'v2', attachments: [up.json] });
  assert.equal(f.server.drafts().length, 1, 'the older autosave copy is replaced');
  assert.equal(f.server.email(d2.json.draftId).text, 'v2');
  const opened = (await c.get(`/api/mail/draft/${d2.json.draftId}`)).json;
  assert.equal(opened.attachments[0].name, 'notes.csv');
  const r = await c.post('/api/mail/send', { draftId: d2.json.draftId, to: ['pat@example.test'], subject: 'Draft', text: 'v3', attachments: [up.json] });
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  assert.equal(r.status, 200);
  const out = f.server.email(f.server.submissions[0].emailId);
  assert.equal(out.attachments[0].name, 'notes.csv');
  assert.equal(out.attachments[0].content, 'hello file');
  // The draft copy is removed right after the send finishes (asynchronously).
  await waitFor(() => !f.server.emails.has(d2.json.draftId), 3000, 'the draft to be removed after sending');
  // Discarding a draft moves it to Trash.
  const d3 = await c.post('/api/mail/draft', { to: ['pat@example.test'], subject: 'Throwaway', text: 'x' });
  await c.post(`/api/mail/draft/${d3.json.draftId}/discard`, {});
  assert.deepEqual(f.server.snapshot(d3.json.draftId).mailboxIds, [f.server.trashId]);
});

// ---------------------------------------------------------------- snippets

test('snippets: create, list, edit and delete; bad input is refused', async (t) => {
  const f = await startInbox(t);
  const c = f.client;
  const made = await c.post('/api/mail/snippets', { name: 'Thanks', shortcut: 'ty', subject: '', body: 'Thanks {first_name}!\n{my_name}' });
  assert.equal(made.status, 200, made.text);
  const id = made.json.snippet.id;
  assert.deepEqual((await c.get('/api/mail/snippets')).json.snippets.map((s: { name: string }) => s.name), ['Thanks']);
  const edit = await c.post(`/api/mail/snippets/${id}`, { name: 'Thanks a lot', shortcut: 'ty', body: 'Thanks so much, {first_name}!' });
  assert.equal(edit.json.snippet.name, 'Thanks a lot');
  assert.equal((await c.get('/api/mail/bootstrap')).json.snippets[0].body, 'Thanks so much, {first_name}!');
  assert.equal((await c.post('/api/mail/snippets', { name: 'Bad', shortcut: 'no spaces', body: 'x' })).status, 400);
  assert.equal((await c.post('/api/mail/snippets', { name: '', body: 'x' })).status, 400);
  assert.equal((await c.post('/api/mail/snippets', { name: 'Empty', body: '' })).status, 400);
  assert.equal((await c.post(`/api/mail/snippets/${id}/delete`, {})).status, 200);
  assert.equal((await c.get('/api/mail/snippets')).json.snippets.length, 0);
  assert.equal((await c.post(`/api/mail/snippets/${id}/delete`, {})).status, 404);
});

// ---------------------------------------------------------------- read status

test('tracking pixel: off unless configured, records only a token and a time, reveals nothing', async (t) => {
  const off = await startInbox(t, { seed: seedBasic, signIn: false });
  const anon = new Client(off.dash.url);
  assert.equal((await anon.req('GET', '/t/AAAAAAAAAAAAAAAAAAAAAAAA.gif', { origin: null })).status, 404);
  await off.client.signIn();
  assert.equal((await off.client.post('/api/mail/send', { to: ['a@example.test'], subject: 's', text: 't', track: true })).status, 400, 'cannot track while off');

  const f = await startInbox(t, {
    seed: seedBasic,
    mutate: (raw) => (raw.inbox = { tracking: { enabled: true, publicBaseUrl: 'https://mail.example.test' } }),
  });
  const sent = await f.client.post('/api/mail/send', { to: ['reader@example.test'], subject: 'Tracked', text: 'Hello', track: true });
  assert.equal(sent.status, 200, sent.text);
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  const html = f.server.email(f.server.submissions[0].emailId).html ?? '';
  const m = /https:\/\/mail\.example\.test\/t\/([A-Za-z0-9_-]+)\.gif/.exec(html);
  assert.ok(m, 'the message carries the pixel');
  const token = m[1];
  const outsider = new Client(f.dash.url);
  const hit = await outsider.req('GET', `/t/${token}.gif`, { origin: null });
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get('content-type'), 'image/gif');
  assert.match(hit.headers.get('cache-control') ?? '', /no-store/);
  assert.equal(hit.headers.get('set-cookie'), null);
  const unknown = await outsider.req('GET', '/t/ZZZZZZZZZZZZZZZZZZZZZZZZ.gif', { origin: null });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.text, hit.text, 'same answer for known and unknown tokens');
  assert.equal(unknown.headers.get('content-length'), hit.headers.get('content-length'));
  assert.equal((await outsider.req('HEAD', `/t/${token}.gif`, { origin: null })).status, 200);
  assert.equal((await outsider.req('POST', `/t/${token}.gif`, { body: {}, origin: null })).status, 404);

  const rs = (await f.client.get('/api/mail/read-status')).json;
  assert.equal(rs.messages.length, 1);
  assert.equal(rs.messages[0].opens.length, 1, 'one GET recorded; HEAD and unknown tokens are not');
  const opens = (await f.client.get('/api/mail/opens')).json.opens;
  assert.equal(opens.length, 1);
  assert.equal(opens[0].subject, 'Tracked');
  // The opens table holds only the token and the time: no address, agent or header.
  await f.sup.stop();
  const db = new DatabaseSync(f.raw.worker.dbPath, { readOnly: true });
  try {
    const cols = (db.prepare('PRAGMA table_info(inbox_opens)').all() as Array<{ name: string }>).map((x) => x.name);
    assert.deepEqual(cols, ['id', 'token', 'at']);
    const rows = db.prepare('SELECT token, at FROM inbox_opens').all() as Array<{ token: string; at: number }>;
    assert.deepEqual(rows.map((r) => r.token), [token]);
  } finally {
    db.close();
  }
});

test('read receipts: requested with Disposition-Notification-To and matched from MDNs', async (t) => {
  const f = await startInbox(t, { seed: seedBasic, fake: { mdn: true }, mutate: (raw) => (raw.inbox = { readReceipts: true }) });
  const sent = await f.client.post('/api/mail/send', { to: ['reader@example.test'], subject: 'Please read', text: 'Hi', readReceipt: true });
  assert.equal(sent.status, 200, sent.text);
  f.clock.advance(11_000);
  await f.runtime().flushDueSends();
  const out = f.server.email(f.server.submissions[0].emailId);
  assert.equal(out.extraHeaders['disposition-notification-to']?.values[0], 'owner@example.test');
  let rs = (await f.client.get('/api/mail/read-status')).json;
  assert.equal(rs.messages[0].readAt, null);
  f.server.addEmail({
    subject: 'Read: Please read',
    from: 'reader@example.test',
    text: 'Your message was displayed.',
    headers: { 'Content-Type': 'multipart/report; report-type=disposition-notification' },
    receivedAt: new Date(f.clock.now() + 60_000).toISOString(),
    mdnFor: { originalMessageId: out.messageId[0] },
  });
  rs = (await f.client.get('/api/mail/read-status')).json;
  assert.ok(rs.messages[0].readAt, 'the receipt was matched');
  assert.equal(rs.messages[0].receiptRequested, true);
});
