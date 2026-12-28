// Send pipeline tests: undo-send window, cancel via runtime/tool/undo-audit, send_at with
// RFC 4865 FUTURERELEASE vs local scheduling, capability checks and failure handling.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentError } from '../src/agent/errors.ts';
import { setupAgentEnv, fencedJson, type AgentTestEnv } from './helpers/agent-fakes.ts';

async function runTool(env: AgentTestEnv, name: string, args: Record<string, unknown> = {}) {
  const res = await env.runtime.callTool(name, args, { approved: true, conversationId: null, userContext: { userMessages: [] } });
  assert.equal(res.isError, false, `${name} failed: ${res.errorMessage ?? res.content}`);
  const parsed = fencedJson(res.content);
  assert.ok(parsed, `no fenced JSON in result: ${res.content}`);
  assert.equal(parsed!.status, 'ok');
  return { data: parsed!.result as Record<string, any>, res };
}

async function runToolError(env: AgentTestEnv, name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await env.runtime.callTool(name, args, { approved: true, conversationId: null, userContext: { userMessages: [] } });
  assert.equal(res.isError, true, `expected ${name} to fail, got ${res.content}`);
  return res.errorMessage ?? '';
}

async function expectAgentError(p: Promise<unknown>, status: number, code?: string): Promise<AgentError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof AgentError, `expected AgentError, got ${String(err)}`);
    assert.equal(err.status, status);
    if (code !== undefined) assert.equal(err.code, code);
    return err;
  }
  throw new assert.AssertionError({ message: `expected rejection with status ${status}` });
}

test('undo window: held send is invisible to the server, goes out when the window passes, and can be cancelled via cancel_send', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const r = await runTool(env, 'send_email', {
      to: ['alice@example.test'],
      cc: ['bob@example.test'],
      bcc: ['carol@example.test'],
      subject: 'Launch',
      body: 'We launch on Monday.',
    });
    const sendId = r.data.send_id;
    assert.equal(r.data.status, 'held');
    assert.equal(r.data.undo_send_seconds, 10);
    assert.equal(r.data.send_id, env.store.getSend(sendId)!.id);
    assert.deepEqual(r.data.to, ['alice@example.test']);
    assert.deepEqual(r.data.cc, ['bob@example.test']);
    assert.deepEqual(r.data.bcc, ['carol@example.test']);
    assert.match(r.data.note, new RegExp(`/v1/sends/${sendId}/cancel`));

    // Not yet on the server: no draft, no submission, no Sent copy.
    assert.equal(s.emails.size, 0);
    assert.equal(s.submissions.length, 0);

    // Advance past the window and flush: exactly one submission with the right envelope.
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1);
    const sub = s.submissions[0];
    assert.deepEqual(sub.envelope?.rcptTo?.map((a) => a.email).sort(), ['alice@example.test', 'bob@example.test', 'carol@example.test']);
    assert.equal(sub.sendAt, null);
    const sent = s.email(sub.emailId);
    assert.equal(sent.subject, 'Launch');
    assert.equal(sent.text, 'We launch on Monday.');
    assert.deepEqual(sent.mailboxIds, { [s.sentId]: true });

    const row = env.store.getSend(sendId)!;
    assert.equal(row.status, 'sent');
    assert.equal(row.submissionId, sub.id);
    assert.equal(row.emailId, sub.emailId);
    assert.equal(row.error, null);
    const audit = env.store.listAudits(10).find((a) => a.toolName === 'send_email')!;
    assert.equal((audit.newState as any).status, 'sent');
    assert.equal((audit.newState as any).submission_id, sub.id);
    assert.equal(audit.undoable, false);

    // A second send cancelled via the cancel_send tool never goes out.
    const r2 = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Never mind', body: 'Ignore this.' });
    const c = await runTool(env, 'cancel_send', { send_id: r2.data.send_id });
    assert.equal(c.data.status, 'cancelled');
    assert.equal(c.data.send_id, r2.data.send_id);
    env.clock.advance(60_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1, 'the cancelled send must never be submitted');
    assert.equal(s.emailsIn(s.sentId).length, 1);
    assert.match(await runToolError(env, 'cancel_send', { send_id: r2.data.send_id }), /already cancelled/);
    assert.match(await runToolError(env, 'cancel_send', { send_id: 'nope' }), /Send not found/);
  } finally {
    await env.dispose();
  }
});

test('undo window: undoAudit on the send audit cancels a held send, and refuses once it is sent', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const r = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Undo me', body: 'Body' });
    const audit = env.store.listAudits(10).find((a) => a.toolName === 'send_email' && (a.newState as any).send_id === r.data.send_id)!;
    assert.ok(audit);
    assert.equal(audit.undoable, false, 'sends are cancellable during the window, not via generic undo');
    const undone = await env.runtime.undoAudit(audit.id);
    assert.equal(undone.status, 'undone');
    assert.deepEqual(undone.details, { send_id: r.data.send_id, cancelled: true });
    assert.equal(env.store.getSend(r.data.send_id)!.status, 'cancelled');
    env.clock.advance(20_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0);
    await expectAgentError(env.runtime.undoAudit(audit.id), 409, 'already_undone');

    // Once sent, undoAudit refuses with already_sent.
    const r2 = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Gone', body: 'Body' });
    const audit2 = env.store.listAudits(10).find((a) => a.toolName === 'send_email' && (a.newState as any).send_id === r2.data.send_id)!;
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1);
    await expectAgentError(env.runtime.undoAudit(audit2.id), 409, 'already_sent');
    await expectAgentError(env.runtime.cancelSend(r2.data.send_id), 409, 'already_sent');
  } finally {
    await env.dispose();
  }
});

test('send_at with FUTURERELEASE: submitted after the undo window with the server-side sendAt', async () => {
  const env = await setupAgentEnv();
  try {
    const s = env.server;
    const now = env.clock.now();
    const sendAt = new Date(now + 3_600_000).toISOString();
    assert.equal((await env.mail.capabilities()).futureRelease, true);

    const r = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Later', body: 'Scheduled body', send_at: sendAt });
    assert.equal(r.data.send_at, sendAt);
    assert.equal(r.data.status, 'held');
    // Still held during the undo window; nothing submitted.
    assert.equal(s.submissions.length, 0);

    // While the window is open the send can be cancelled; this attempt is kept.
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1);
    assert.equal(s.submissions[0].sendAt, sendAt);
    const row = env.store.getSend(r.data.send_id)!;
    assert.equal(row.status, 'sent');
    assert.equal((env.store.listAudits(10).find((a) => a.toolName === 'send_email')!.newState as any).status, 'sent');

    // After the undo window the send_at can no longer be cancelled mid-flight: undo window closed
    // once the scheduled time itself has passed.
    const sendAt2 = new Date(env.clock.now() + 1_800_000).toISOString();
    const r2 = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Later 2', body: 'b', send_at: sendAt2 });
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 2);
    assert.equal(s.submissions[1].sendAt, sendAt2);
    // The submission has been handed to the server with sendAt; local row is final.
    await expectAgentError(env.runtime.cancelSend(r2.data.send_id), 409, 'already_sent');
  } finally {
    await env.dispose();
  }
});

test('send_at without FUTURERELEASE: kept locally as scheduled, cancellable until send_at, then submitted without sendAt', async () => {
  const env = await setupAgentEnv({ fakeOptions: { futureRelease: false } });
  try {
    const s = env.server;
    const now = env.clock.now();
    const sendAt = new Date(now + 3_600_000).toISOString();

    const r = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Local schedule', body: 'Body', send_at: sendAt });
    assert.equal(r.data.status, 'held');
    assert.equal(r.data.send_at, sendAt);

    // Undo window passes: the runtime switches to a local schedule; nothing is submitted.
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0);
    let row = env.store.getSend(r.data.send_id)!;
    assert.equal(row.status, 'scheduled');
    assert.equal(row.releaseAt, Date.parse(sendAt));
    const audit = env.store.listAudits(10).find((a) => a.toolName === 'send_email' && (a.newState as any).send_id === r.data.send_id)!;
    assert.equal((audit.newState as any).status, 'scheduled');

    // Still cancellable before send_at.
    const cancelled = await env.runtime.cancelSend(r.data.send_id);
    assert.equal(cancelled.send.status, 'cancelled');
    env.clock.advance(3_600_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0);

    // A second scheduled send runs to completion at its send_at, without a server-side sendAt.
    const sendAt2 = new Date(env.clock.now() + 3_600_000).toISOString();
    const r2 = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Goes out', body: 'Body 2', send_at: sendAt2 });
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(env.store.getSend(r2.data.send_id)!.status, 'scheduled');
    assert.equal(env.store.getSend(r2.data.send_id)!.releaseAt, Date.parse(sendAt2));
    // One second before send_at: still nothing.
    env.clock.set(Date.parse(sendAt2) - 1000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0);
    // At send_at: submitted immediately, no sendAt forwarded to the server.
    env.clock.set(Date.parse(sendAt2));
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 1);
    assert.equal(s.submissions[0].sendAt, null);
    assert.equal(s.email(s.submissions[0].emailId).subject, 'Goes out');
    row = env.store.getSend(r2.data.send_id)!;
    assert.equal(row.status, 'sent');

    // Cancelling at send_at itself is refused (window closed) unless already flushed.
    const sendAt3 = new Date(env.clock.now() + 600_000).toISOString();
    const r3 = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Too late', body: 'b', send_at: sendAt3 });
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(env.store.getSend(r3.data.send_id)!.status, 'scheduled');
    env.clock.set(Date.parse(sendAt3));
    await expectAgentError(env.runtime.cancelSend(r3.data.send_id), 409, 'undo_window_closed');
  } finally {
    await env.dispose();
  }
});

test('send validation: bad addresses and bad send_at are clean tool errors and queue nothing', async () => {
  const env = await setupAgentEnv();
  try {
    assert.match(await runToolError(env, 'send_email', { to: ['not-an-address'], subject: 'x', body: 'y' }), /invalid email address/);
    assert.match(await runToolError(env, 'send_email', { to: ['alice@example.test'], subject: 'x', body: 'y', send_at: 'tomorrow' }), /send_at must include a timezone/);
    assert.match(
      await runToolError(env, 'send_email', { to: ['alice@example.test'], subject: 'x', body: 'y', send_at: new Date(env.clock.now() - 60_000).toISOString() }),
      /send_at must be in the future/,
    );
    assert.match(await runToolError(env, 'reply', { email_id: 'M404', body: 'hi' }), /Email not found: M404/);
    assert.match(await runToolError(env, 'forward', { email_id: 'M404', to: ['alice@example.test'] }), /Email not found: M404/);
    // Schema violation (missing body) is rejected before the tool runs.
    assert.match(await runToolError(env, 'send_email', { to: ['alice@example.test'], subject: 'x' }), /Invalid arguments/);
    assert.equal(env.store.listSends().length, 0);
    assert.equal(env.server.submissions.length, 0);
  } finally {
    await env.dispose();
  }
});

test('sends fail cleanly with a clear message when the server has no submission capability', async () => {
  const env = await setupAgentEnv({ fakeOptions: { submission: false } });
  try {
    const s = env.server;
    s.addEmail({ from: 'alice@example.test', to: ['owner@example.test'], subject: 'Question', text: 'body' });
    assert.match(await runToolError(env, 'send_email', { to: ['alice@example.test'], subject: 'x', body: 'y' }), /does not support sending/);
    assert.match(await runToolError(env, 'reply', { email_id: 'M1', body: 'y' }), /does not support sending/);
    assert.match(await runToolError(env, 'reply_all', { email_id: 'M1', body: 'y' }), /does not support sending/);
    assert.match(await runToolError(env, 'forward', { email_id: 'M1', to: ['alice@example.test'] }), /does not support sending/);
    assert.equal(env.store.listSends().length, 0);
    // Drafts still work without submission.
    const d = await runTool(env, 'create_draft_reply', { email_id: 'M1', body: 'Draft only' });
    assert.equal(d.data.status, 'draft_created');
    assert.equal(s.drafts().length, 1);
    assert.equal(s.submissions.length, 0);
  } finally {
    await env.dispose();
  }
});

test('a submission failure at flush time marks the send failed and is not cancellable or undoable', async () => {
  const env = await setupAgentEnv();
  try {
    const r = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Will fail', body: 'Body' });
    // The mail server goes away before the undo window elapses.
    await env.server.stop();
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    const row = env.store.getSend(r.data.send_id)!;
    assert.equal(row.status, 'failed');
    assert.ok(typeof row.error === 'string' && row.error.length > 0);
    const audit = env.store.listAudits(10).find((a) => a.toolName === 'send_email')!;
    assert.equal((audit.newState as any).status, 'failed');
    await expectAgentError(env.runtime.cancelSend(r.data.send_id), 409, 'not_cancellable');
    await expectAgentError(env.runtime.undoAudit(audit.id), 409, 'not_undoable');
  } finally {
    await env.dispose();
  }
});

test('undoSendSeconds 0: sends are submitted immediately and cannot be cancelled afterwards', async () => {
  const env = await setupAgentEnv({ agent: { undoSendSeconds: 0 } });
  try {
    const s = env.server;
    const r = await runTool(env, 'send_email', { to: ['alice@example.test'], subject: 'Instant', body: 'Body' });
    assert.equal(r.data.status, 'sent');
    assert.equal(r.data.undo_send_seconds, 0);
    assert.equal(s.submissions.length, 1);
    assert.equal(env.store.getSend(r.data.send_id)!.status, 'sent');
    await expectAgentError(env.runtime.cancelSend(r.data.send_id), 409, 'already_sent');
  } finally {
    await env.dispose();
  }
});

test('reply to a note to self goes back to our own address; replying to our own sent mail goes to its recipients', async () => {
  const env = await setupAgentEnv({ agent: { undoSendSeconds: 0 } });
  try {
    const s = env.server;
    const self = s.addEmail({ from: 'owner@example.test', to: ['owner@example.test'], subject: 'Note to self', text: 'remember', messageId: 'self-1@example.test' });
    const r1 = await runTool(env, 'reply', { email_id: self, body: 'Got it' });
    assert.equal(r1.data.status, 'sent');
    const sent1 = s.email(s.submissions[0].emailId);
    assert.deepEqual(sent1.to.map((a) => a.email), ['owner@example.test']);
    assert.equal(sent1.subject, 'Re: Note to self');
    assert.deepEqual(sent1.mailboxIds, { [s.sentId]: true });

    const out = s.addEmail({ from: 'owner@example.test', to: ['alice@example.test'], subject: 'Plan', text: 'hi' });
    await runTool(env, 'reply', { email_id: out, body: 'Following up' });
    const sent2 = s.email(s.submissions[1].emailId);
    assert.deepEqual(sent2.to.map((a) => a.email), ['alice@example.test']);
  } finally {
    await env.dispose();
  }
});
