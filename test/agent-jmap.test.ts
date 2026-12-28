// Tests for src/backends/jmap/agent-ext.ts against the agent test fake (test/helpers/agent-fake-jmap.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupAgentEnv } from './helpers/agent-fakes.ts';

test('jmap agent-ext: capabilities and identities on a full-featured server', async () => {
  const env = await setupAgentEnv();
  try {
    const caps = await env.mail.capabilities();
    assert.deepEqual(caps, { send: true, futureRelease: true, contacts: true, calendars: true });
    const identities = await env.mail.listIdentities();
    assert.equal(identities.length, 1);
    assert.equal(identities[0].id, 'id1');
    assert.equal(identities[0].email, 'owner@example.test');
    assert.equal(identities[0].isDefault, true);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: capabilities are false when the server lacks the capabilities', async () => {
  const env = await setupAgentEnv({ fakeOptions: { submission: false, contacts: false, calendars: false } });
  try {
    const caps = await env.mail.capabilities();
    assert.deepEqual(caps, { send: false, futureRelease: false, contacts: false, calendars: false });
    assert.deepEqual(await env.mail.listIdentities(), []);
    await assert.rejects(() => env.mail.listCalendarEvents({}), /Calendar is not supported/);
    await assert.rejects(() => env.mail.createCalendarEvent({ title: 'x', start: '2026-06-01T09:00:00Z', end: '2026-06-01T10:00:00Z' }), /Calendar is not supported/);
    await assert.rejects(
      () => env.mail.submitEmail({ to: ['a@example.test'], subject: 's', textBody: 'b' }),
      /does not support sending/,
    );
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: searchEmails maps filters and returns newest first with total', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    s.addEmail({
      mailboxId: s.inboxId,
      from: 'alice@example.test',
      to: ['owner@example.test'],
      subject: 'Invoice for January',
      text: 'please pay the invoice',
      keywords: ['$label:finance'],
      receivedAt: '2026-01-01T10:00:00.000Z',
    });
    s.addEmail({
      mailboxId: s.inboxId,
      from: 'bob@example.test',
      to: ['owner@example.test'],
      subject: 'Lunch tomorrow',
      text: 'lunch plans',
      receivedAt: '2026-01-02T10:00:00.000Z',
    });
    s.addEmail({
      mailboxId: s.archiveId,
      from: 'alice@example.test',
      to: ['owner@example.test'],
      subject: 'Welcome to the newsletter',
      text: 'newsletter content',
      keywords: ['$label:newsletters'],
      receivedAt: '2026-01-03T10:00:00.000Z',
    });
    s.addEmail({
      mailboxId: s.inboxId,
      from: 'carol@example.test',
      to: ['owner@example.test'],
      subject: 'Invoice dispute',
      text: 'about invoice',
      keywords: ['$label:finance', '$flagged'],
      receivedAt: '2026-01-04T10:00:00.000Z',
    });

    const byText = await env.mail.searchEmails({ text: 'invoice' });
    assert.deepEqual(byText.ids, ['M4', 'M1']);
    assert.equal(byText.total, 2);

    const byFrom = await env.mail.searchEmails({ from: 'alice' });
    assert.deepEqual(byFrom.ids, ['M3', 'M1']);

    const bySubject = await env.mail.searchEmails({ subject: 'lunch' });
    assert.deepEqual(bySubject.ids, ['M2']);

    const inArchive = await env.mail.searchEmails({ inMailbox: s.archiveId });
    assert.deepEqual(inArchive.ids, ['M3']);

    const hasKw = await env.mail.searchEmails({ hasKeyword: '$label:finance' });
    assert.deepEqual(hasKw.ids, ['M4', 'M1']);

    const notFlagged = await env.mail.searchEmails({ text: 'invoice', notKeyword: '$flagged' });
    assert.deepEqual(notFlagged.ids, ['M1']);

    const before = await env.mail.searchEmails({ before: '2026-01-03T00:00:00.000Z' });
    assert.deepEqual(before.ids, ['M2', 'M1']);

    const after = await env.mail.searchEmails({ after: '2026-01-02T12:00:00.000Z' });
    assert.deepEqual(after.ids, ['M4', 'M3']);

    const page = await env.mail.searchEmails({ limit: 2, position: 1 });
    assert.deepEqual(page.ids, ['M3', 'M2']);
    assert.equal(page.total, 4);

    const none = await env.mail.searchEmails({ text: 'no-such-word-anywhere' });
    assert.deepEqual(none.ids, []);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: getThread returns the thread emails oldest first', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const first = s.addEmail({
      from: 'alice@example.test',
      subject: 'Project question',
      text: 'first message',
      messageId: '<first@example.test>',
      receivedAt: '2026-02-01T09:00:00.000Z',
    });
    const threadId = s.email(first).threadId;
    const reply = s.addEmail({
      from: 'owner@example.test',
      to: ['alice@example.test'],
      subject: 'Re: Project question',
      text: 'my reply',
      inReplyTo: ['<first@example.test>'],
      receivedAt: '2026-02-01T10:00:00.000Z',
    });
    assert.equal(s.email(reply).threadId, threadId);
    const unrelated = s.addEmail({ subject: 'Something else', text: 'unrelated' });

    const emails = await env.mail.getThread(threadId);
    assert.deepEqual(emails.map((e) => e.id), [first, reply]);
    assert.equal(emails[0].textBody, 'first message');
    assert.equal(emails[1].textBody, 'my reply');
    assert.notEqual(s.email(unrelated).threadId, threadId);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: createDraft writes to Drafts only, with threading headers', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const original = s.addEmail({
      from: 'alice@example.test',
      subject: 'Hello there',
      text: 'original body',
      messageId: '<orig@example.test>',
    });
    const res = await env.mail.createDraft({
      to: ['alice@example.test'],
      subject: 'Re: Hello there',
      textBody: 'Draft reply body',
      inReplyTo: ['<orig@example.test>'],
      references: ['<orig@example.test>'],
    });
    assert.ok(res.id);
    assert.equal(res.threadId, s.email(original).threadId);
    const drafts = s.drafts();
    assert.equal(drafts.length, 1);
    const draft = drafts[0];
    assert.equal(draft.id, res.id);
    assert.equal(draft.subject, 'Re: Hello there');
    assert.equal(draft.text, 'Draft reply body');
    assert.deepEqual(draft.to, [{ email: 'alice@example.test' }]);
    assert.deepEqual(draft.inReplyTo, ['<orig@example.test>']);
    assert.deepEqual(draft.references, ['<orig@example.test>']);
    assert.equal(draft.keywords.$draft, true);
    // Nothing sent.
    assert.equal(s.submissions.length, 0);
    assert.equal(s.sentEmails().length, 0);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: mailbox create, rename, move and delete', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const parent = await env.mail.createMailbox({ name: 'Projects' });
    assert.equal(parent.name, 'Projects');
    assert.equal(parent.parentId, null);
    const child = await env.mail.createMailbox({ name: 'Alpha', parentId: parent.id });
    assert.equal(child.parentId, parent.id);

    const renamed = await env.mail.renameMailbox(child.id, 'Beta');
    assert.equal(renamed.name, 'Beta');
    assert.equal(s.mailboxes.get(child.id)?.name, 'Beta');

    const root = await env.mail.createMailbox({ name: 'Elsewhere' });
    const moved = await env.mail.moveMailbox(child.id, root.id);
    assert.equal(moved.parentId, root.id);
    assert.equal(s.mailboxes.get(child.id)?.parentId, root.id);

    // Back to top level.
    await env.mail.moveMailbox(child.id, null);
    assert.equal(s.mailboxes.get(child.id)?.parentId, null);

    // A non-empty folder cannot be deleted by the server.
    s.addEmail({ mailboxId: child.id, subject: 'kept', text: 'body' });
    await assert.rejects(() => env.mail.deleteMailbox(child.id), /mailboxHasEmail/);
    // Role folders cannot be renamed.
    await assert.rejects(() => env.mail.renameMailbox(s.inboxId, 'Nope'), /forbidden/);

    // Empty it and delete.
    const kept = s.emailsIn(child.id)[0];
    await env.mail.addToMailboxes(kept.id, [s.archiveId]);
    await env.mail.removeFromMailboxes(kept.id, [child.id]);
    await env.mail.deleteMailbox(child.id);
    assert.equal(s.mailboxes.has(child.id), false);
    assert.ok(s.deletedMailboxIds.includes(child.id));
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: deleteEmail destroys the email on the server', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const id = s.addEmail({ mailboxId: s.trashId, subject: 'old', text: 'bye' });
    await env.mail.deleteEmail(id);
    assert.equal(s.emails.has(id), false);
    assert.ok(s.deletedIds.includes(id));
    await assert.rejects(() => env.mail.deleteEmail(id), /notFound|notDestroyed/);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: submitEmail sends through EmailSubmission/set and files the copy in Sent', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const res = await env.mail.submitEmail({
      to: ['alice@example.test'],
      cc: ['bob@example.test'],
      subject: 'Hello Alice',
      textBody: 'Message body',
    });
    assert.equal(res.identityId, 'id1');
    assert.equal(res.identityEmail, 'owner@example.test');
    assert.equal(res.sendAt, null);
    assert.equal(s.submissions.length, 1);
    assert.equal(s.submissions[0].id, res.submissionId);
    assert.equal(s.submissions[0].emailId, res.emailId);
    assert.equal(s.submissions[0].sendAt, null);
    assert.deepEqual(
      s.submissions[0].envelope?.rcptTo.map((r) => r.email),
      ['alice@example.test', 'bob@example.test'],
    );
    assert.equal(s.drafts().length, 0);
    const sent = s.email(res.emailId);
    assert.deepEqual(sent.mailboxIds, { [s.sentId]: true });
    assert.equal(sent.keywords.$submitted, true);
    assert.equal(sent.keywords.$draft, undefined);
    assert.equal(sent.subject, 'Hello Alice');
    assert.equal(sent.text, 'Message body');
    assert.deepEqual(sent.from, [{ name: 'Owner Example', email: 'owner@example.test' }]);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: submitEmail with sendAt uses FUTURERELEASE when supported and cleans up when not', async () => {
  const supported = await setupAgentEnv();
  try {
    const sendAt = new Date(Date.now() + 3_600_000).toISOString();
    const res = await supported.mail.submitEmail({ to: ['alice@example.test'], subject: 'Later', textBody: 'body', sendAt });
    assert.equal(res.sendAt, sendAt);
    assert.equal(supported.server.submissions.length, 1);
    assert.equal(supported.server.submissions[0].sendAt, sendAt);
  } finally {
    await supported.dispose();
  }

  const unsupported = await setupAgentEnv({ fakeOptions: { futureRelease: false } });
  try {
    const s = unsupported.server;
    // Session still advertises submission, just no FUTURERELEASE extension.
    const caps = await unsupported.mail.capabilities();
    assert.equal(caps.send, true);
    assert.equal(caps.futureRelease, false);
    const emailBefore = s.emails.size;
    await assert.rejects(
      () => unsupported.mail.submitEmail({ to: ['alice@example.test'], subject: 'Later', textBody: 'body', sendAt: new Date(Date.now() + 3_600_000).toISOString() }),
      /forbiddenFrom|FUTURERELEASE/,
    );
    assert.equal(s.submissions.length, 0);
    // The unsent draft was removed again.
    assert.equal(s.drafts().length, 0);
    assert.equal(s.emails.size, emailBefore);
  } finally {
    await unsupported.dispose();
  }
});

test('jmap agent-ext: resolveContact uses JMAP contacts first and falls back to past correspondents', async () => {
  const withContacts = await setupAgentEnv();
  try {
    const s = withContacts.server;
    s.addContact({ name: 'Alice Anderson', emails: ['alice.anderson@example.test', 'alice@work.example.test'] });
    const res = await withContacts.mail.resolveContact('Alice Anderson');
    assert.equal(res.source, 'contacts');
    assert.equal(res.query, 'Alice Anderson');
    const emails = res.matches.map((m) => m.email);
    assert.deepEqual(emails, ['alice.anderson@example.test', 'alice@work.example.test']);
    assert.ok(res.matches.every((m) => m.source === 'contacts' && m.name === 'Alice Anderson'));

    const miss = await withContacts.mail.resolveContact('Nobody Here');
    assert.equal(miss.source, 'none');
    assert.deepEqual(miss.matches, []);
  } finally {
    await withContacts.dispose();
  }

  const mailOnly = await setupAgentEnv({ fakeOptions: { contacts: false } });
  try {
    const s = mailOnly.server;
    s.addEmail({ from: { name: 'Bob Builder', email: 'bob@example.test' }, subject: 'Hi', text: 'hello' });
    s.addEmail({ from: { name: 'Bob Builder', email: 'bob@example.test' }, subject: 'Again', text: 'hello again' });
    s.addEmail({ from: 'carol@example.test', subject: 'Other', text: 'hi' });
    const res = await mailOnly.mail.resolveContact('Bob');
    assert.equal(res.source, 'mail');
    assert.equal(res.matches[0].email, 'bob@example.test');
    assert.equal(res.matches[0].name, 'Bob Builder');
    assert.equal(res.matches[0].source, 'mail');
    assert.ok(!res.matches.some((m) => m.email === 'owner@example.test'), 'own address must not be suggested');

    // Contacts capability is off: the contact endpoint is never queried.
    assert.ok(!s.apiCalls.some((c) => c.method.startsWith('Contact/')));
  } finally {
    await mailOnly.dispose();
  }
});

test('jmap agent-ext: calendar create and list with a time range filter', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    s.addEvent({ title: 'Existing standup', start: '2026-03-02T09:00:00.000Z', end: '2026-03-02T09:15:00.000Z' });
    const created = await env.mail.createCalendarEvent({
      title: 'Dentist',
      start: '2026-03-03T14:00:00.000Z',
      end: '2026-03-03T15:00:00.000Z',
      location: 'Main Street',
      attendees: ['alice@example.test'],
    });
    assert.equal(created.title, 'Dentist');
    assert.equal(created.start, '2026-03-03T14:00:00.000Z');
    assert.equal(created.end, '2026-03-03T15:00:00.000Z');
    assert.equal(created.location, 'Main Street');
    assert.deepEqual(created.attendees, ['alice@example.test']);

    const all = await env.mail.listCalendarEvents({});
    assert.deepEqual(all.map((e) => e.title), ['Existing standup', 'Dentist']);

    const day = await env.mail.listCalendarEvents({ from: '2026-03-03T00:00:00.000Z', to: '2026-03-04T00:00:00.000Z' });
    assert.deepEqual(day.map((e) => e.title), ['Dentist']);

    assert.equal(s.events.length, 2);
  } finally {
    await env.dispose();
  }
});

test('jmap agent-ext: fake server rejects bad credentials and unknown methods', async () => {
  const env = await setupAgentEnv();
  try {
    const res = await fetch(`${env.server.baseUrl}/.well-known/jmap`, {
      headers: { Authorization: 'Basic ' + Buffer.from('owner@example.test:wrong').toString('base64') },
    });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
    const api = await fetch(`${env.server.baseUrl}/jmap/api`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${env.server.username}:${env.server.password}`).toString('base64'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ using: ['urn:ietf:params:jmap:core'], methodCalls: [['Nope/get', { accountId: 'acc1' }, 'c1']] }),
    });
    assert.equal(api.status, 200);
    const body = (await api.json()) as { methodResponses: Array<[string, { type?: string }, string]> };
    assert.equal(body.methodResponses[0][0], 'error');
    assert.equal(body.methodResponses[0][1].type, 'unknownMethod');
  } finally {
    await env.dispose();
  }
});
