// HTTP API tests: loopback binding, bearer auth, JSON-only bodies, size limits,
// error shapes (no secrets or stacks), and every /v1 route against the real runtime.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { AgentError } from '../src/agent/errors.ts';
import { textTurn, toolCallTurn } from '../src/agent/fake-provider.ts';
import { startApiServer, type ApiServerHandle } from '../src/api/server.ts';
import {
  API_DEFAULT_MAX_BODY_BYTES,
  API_DEFAULT_PORT,
  API_DEFAULT_TOKEN_ENV,
  defaultApiConfig,
  parseApiConfig,
} from '../src/api/config.ts';
import {
  bearerTokenFromHeader,
  constantTimeTokenEquals,
  resolveApiToken,
  verifyBearerHeader,
} from '../src/api/auth.ts';
import { setupAgentEnv, type AgentTestEnv } from './helpers/agent-fakes.ts';
import { randomSecret } from './helpers/tmp.ts';

interface ApiResponse {
  status: number;
  headers: Headers;
  text: string;
  json: any;
}

async function call(
  server: ApiServerHandle,
  method: string,
  path: string,
  opts: { token?: string | null; body?: unknown; rawBody?: string; contentType?: string | null; headers?: Record<string, string> } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? (server as ApiServerHandle & { __token?: string }).__token : opts.token;
  if (token !== null && token !== undefined) headers.Authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
  }
  if (body !== undefined) {
    const ct = opts.contentType === undefined ? 'application/json' : opts.contentType;
    if (ct !== null) headers['Content-Type'] = ct;
  }
  const res = await fetch(`${server.url}${path}`, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function startWithToken(env: AgentTestEnv, token: string, opts: { maxBodyBytes?: number } = {}): Promise<ApiServerHandle> {
  return startApiServer({ runtime: env.runtime, token, port: 0, ...(opts.maxBodyBytes !== undefined ? { maxBodyBytes: opts.maxBodyBytes } : {}) }).then((handle) => {
    (handle as ApiServerHandle & { __token?: string }).__token = token;
    return handle;
  });
}

function assertNoStack(text: string, extraForbidden: string[] = []): void {
  assert.ok(!/\n\s+at\s/.test(text), `response looks like a stack trace: ${text}`);
  for (const s of extraForbidden) assert.ok(!text.includes(s), `response leaked a forbidden string`);
}

test('api: binds loopback, requires the bearer token, and answers health', async () => {
  const env = await setupAgentEnv();
  const token = randomSecret();
  const server = await startWithToken(env, token);
  try {
    assert.equal(server.host, '127.0.0.1');
    assert.ok(server.port > 0);
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    // No token, wrong token, wrong scheme, a prefix/suffix variant: all 401 with a challenge.
    for (const headers of [{}, { Authorization: `Bearer ${token.slice(0, -1)}` }, { Authorization: `Bearer ${token}x` }, { Authorization: `Bearer wrong-${token}` }, { Authorization: `Basic ${token}` }, { Authorization: token }]) {
      const res = await call(server, 'GET', '/v1/health', { token: null, headers });
      assert.equal(res.status, 401, `expected 401 for headers ${JSON.stringify(Object.keys(headers))}`);
      assert.equal(res.json.error.code, 'unauthorized');
      assert.equal(res.headers.get('www-authenticate'), 'Bearer realm="unburdened"');
      assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.ok(!res.text.includes(token), 'the token must never be echoed');
    }

    // Correct token: health is OK and reports the runtime clock.
    const ok = await call(server, 'GET', '/v1/health');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(ok.json.status, 'ok');
    assert.equal(ok.json.service, 'unburdened-agent');
    assert.equal(ok.json.time, new Date(env.clock.now()).toISOString());

    // Wrong method on a known route: 405 with Allow.
    const wrong = await call(server, 'POST', '/v1/health', { body: {} });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.json.error.code, 'method_not_allowed');
    assert.equal(wrong.headers.get('allow'), 'GET');

    // Paths outside /v1 are not found (auth is required only under /v1).
    const outside = await call(server, 'GET', '/health', { token: null });
    assert.equal(outside.status, 404);
    assert.equal(outside.json.error.code, 'not_found');
    const unknown = await call(server, 'GET', '/v1/nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.error.code, 'not_found');
  } finally {
    await server.close();
    await env.dispose();
  }
});

test('api: ask, conversation history, pending actions approve/reject, and method rules', async () => {
  const env = await setupAgentEnv({ turns: [] });
  const token = randomSecret();
  const server = await startWithToken(env, token);
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Quarterly plan', text: 'Here is the quarterly plan.' });

    // A user-directed read question: the model searches, then answers with citations.
    env.provider.turns.push(
      toolCallTurn({ name: 'search_emails', arguments: { text: 'quarterly plan' } }),
      textTurn(`The quarterly plan is from alice [${m1}].`),
    );
    const ask = await call(server, 'POST', '/v1/ask', { body: { question: 'Find the quarterly plan email' } });
    assert.equal(ask.status, 200);
    assert.equal(typeof ask.json.conversationId, 'string');
    assert.equal(ask.json.answer, `The quarterly plan is from alice [${m1}].`);
    assert.ok(Array.isArray(ask.json.citations));
    assert.deepEqual(ask.json.citations, [m1]);
    assert.deepEqual(ask.json.pendingActions, []);
    assert.equal(ask.json.stoppedReason, 'final');
    assert.equal(ask.json.steps, 2);
    const convId = ask.json.conversationId as string;

    const conv = await call(server, 'GET', `/v1/conversations/${convId}`);
    assert.equal(conv.status, 200);
    assert.equal(conv.json.conversationId, convId);
    assert.equal(conv.json.title, 'Find the quarterly plan email');
    assert.deepEqual(
      conv.json.messages.map((m: any) => m.role),
      ['user', 'tool', 'assistant'],
    );
    assert.equal(conv.json.messages[0].content, 'Find the quarterly plan email');
    assert.equal(conv.json.messages[1].toolName, 'search_emails');
    assert.equal(conv.json.messages[2].content, `The quarterly plan is from alice [${m1}].`);
    assert.deepEqual(conv.json.messages[2].citations, [m1]);
    assert.deepEqual(conv.json.pendingActions, []);

    // Unknown conversation: 404.
    const missingConv = await call(server, 'GET', '/v1/conversations/does-not-exist');
    assert.equal(missingConv.status, 404);
    assert.equal(missingConv.json.error.code, 'not_found');

    // A model-proposed archive (the user did not ask to archive): pending, nothing changed yet.
    env.provider.turns.push(toolCallTurn({ name: 'archive', arguments: { email_id: m1 } }), textTurn('I suggested archiving it.'));
    const ask2 = await call(server, 'POST', '/v1/ask', { body: { question: 'Tidy up my mail', conversation_id: convId } });
    assert.equal(ask2.status, 200);
    assert.equal(ask2.json.conversationId, convId);
    assert.equal(ask2.json.pendingActions.length, 1);
    const pending = ask2.json.pendingActions[0];
    assert.equal(pending.tool, 'archive');
    assert.equal(pending.status, 'pending');
    assert.equal(pending.reason, 'not_requested_by_user');
    assert.equal(typeof pending.summary, 'string');
    assert.ok(s.snapshot(m1).mailboxIds.includes(s.inboxId), 'nothing runs before approval');

    // Pending actions are listed for the conversation and individually fetchable.
    const list = await call(server, 'GET', `/v1/actions?conversation_id=${convId}`);
    assert.equal(list.status, 200);
    assert.equal(list.json.actions.length, 1);
    assert.equal(list.json.actions[0].id, pending.id);
    const one = await call(server, 'GET', `/v1/actions/${pending.id}`);
    assert.equal(one.status, 200);
    assert.equal(one.json.status, 'pending');
    assert.equal(one.json.tool, 'archive');
    assert.deepEqual(one.json.arguments, { email_id: m1 });
    assert.equal(one.json.conversationId, convId);

    // Method rules on action routes.
    assert.equal((await call(server, 'DELETE', `/v1/actions/${pending.id}`)).status, 405);
    assert.equal((await call(server, 'GET', `/v1/actions/${pending.id}/approve`)).status, 405);
    const allow = (await call(server, 'GET', `/v1/actions/${pending.id}/approve`)).headers.get('allow');
    assert.equal(allow, 'POST');
    assert.equal((await call(server, 'GET', `/v1/actions/${pending.id}/reject`)).status, 405);
    assert.equal((await call(server, 'POST', '/v1/actions')).status, 405);

    // Approve (no body at all is fine): the archive executes and is audited.
    const approved = await call(server, 'POST', `/v1/actions/${pending.id}/approve`, { token: token });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.status, 'executed');
    assert.equal(approved.json.id, pending.id);
    assert.equal(typeof approved.json.decidedAt, 'string');
    assert.equal(approved.json.result.data.status, 'done');
    assert.equal(typeof approved.json.result.auditId, 'number');
    assert.ok(!s.snapshot(m1).mailboxIds.includes(s.inboxId), 'archive ran after approval');
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.archiveId]);
    const audits = await call(server, 'GET', `/v1/audit?email_id=${m1}`);
    assert.equal(audits.status, 200);
    assert.equal(audits.json.audits.length, 1);
    assert.equal(audits.json.audits[0].tool, 'archive');
    assert.equal(audits.json.audits[0].undoable, true);

    // Deciding twice is a 409, and unknown ids are 404.
    const again = await call(server, 'POST', `/v1/actions/${pending.id}/approve`, { rawBody: '{}', contentType: 'application/json; charset=utf-8' });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'action_not_pending');
    const rejectedAfter = await call(server, 'POST', `/v1/actions/${pending.id}/reject`, { body: {} });
    assert.equal(rejectedAfter.status, 409);
    assert.equal(rejectedAfter.json.error.code, 'action_not_pending');
    assert.equal((await call(server, 'GET', '/v1/actions/no-such-action')).status, 404);
    assert.equal((await call(server, 'POST', '/v1/actions/no-such-action/approve', { body: {} })).status, 404);
    assert.equal((await call(server, 'POST', '/v1/actions/no-such-action/reject', { body: {} })).status, 404);
    assert.equal((await call(server, 'GET', '/v1/actions/nope/bogus')).status, 404);

    // A second pending action (model-proposed flag) is rejected: nothing changes, status stays rejected.
    env.provider.turns.push(toolCallTurn({ name: 'flag', arguments: { email_id: m1 } }), textTurn('Flag?'));
    const ask3 = await call(server, 'POST', '/v1/ask', { body: { question: 'Anything else?', conversation_id: convId } });
    assert.equal(ask3.status, 200);
    const p2 = ask3.json.pendingActions[0];
    assert.equal(p2.tool, 'flag');
    const rejected = await call(server, 'POST', `/v1/actions/${p2.id}/reject`, { rawBody: '{}' });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.status, 'rejected');
    assert.ok(!s.snapshot(m1).keywords.includes('$flagged'), 'rejected flag must not run');
    assert.equal((await call(server, 'POST', `/v1/actions/${p2.id}/approve`, { body: {} })).status, 409);

    // Invalid id segments and bad bodies.
    assert.equal((await call(server, 'GET', '/v1/conversations/%E0%A4%A')).status, 400);
  } finally {
    await server.close();
    await env.dispose();
  }
});

test('api: email summary and draft-reply (200 direct draft, 202 when approval is required)', async () => {
  const env = await setupAgentEnv({ respond: () => 'A concise summary.' });
  const token = randomSecret();
  const server = await startWithToken(env, token);
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', to: 'owner@example.test', subject: 'Lunch?', text: 'Are you free for lunch on Friday?' });

    const summary = await call(server, 'GET', `/v1/emails/${m1}/summary`);
    assert.equal(summary.status, 200);
    assert.equal(summary.json.emailId, m1);
    assert.equal(summary.json.subject, 'Lunch?');
    assert.equal(summary.json.summary, 'A concise summary.');
    const wrongMethod = await call(server, 'POST', `/v1/emails/${m1}/summary`, { body: {} });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');

    const missing = await call(server, 'GET', '/v1/emails/missing-email/summary');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'not_found');

    // draft-reply: the runtime tells the policy this was an explicit request, so the draft is created.
    const draft = await call(server, 'POST', `/v1/emails/${m1}/draft-reply`, { body: { instructions: 'say yes' } });
    assert.equal(draft.status, 200);
    assert.equal(draft.json.pending, false);
    assert.equal(draft.json.emailId, m1);
    assert.equal(draft.json.draft.mailbox, 'Drafts');
    assert.deepEqual(draft.json.draft.to, ['alice@example.test']);
    assert.match(draft.json.draft.subject, /^Re: Lunch\?$/);
    assert.equal(typeof draft.json.draft.draft_id, 'string');
    assert.equal(s.drafts().length, 1);
    assert.equal(s.submissions.length, 0, 'draft-reply must never send');
    assert.equal(s.email(s.drafts()[0].id).text, 'A concise summary.');

    // Bad instructions / missing email.
    const badInstr = await call(server, 'POST', `/v1/emails/${m1}/draft-reply`, { body: { instructions: 42 } });
    assert.equal(badInstr.status, 400);
    assert.equal(badInstr.json.error.code, 'invalid_request');
    assert.equal((await call(server, 'POST', '/v1/emails/missing-email/draft-reply', { body: {} })).status, 404);
    assert.equal((await call(server, 'POST', `/v1/emails/${m1}/other`, { body: {} })).status, 404);
  } finally {
    await server.close();
    await env.dispose();
  }

  // With requireApprovalFor, draft-reply becomes a pending action and returns 202.
  const env2 = await setupAgentEnv({ respond: () => 'Draft body.', agent: { requireApprovalFor: ['create_draft_reply'] } });
  const server2 = await startWithToken(env2, randomSecret());
  try {
    const m2 = env2.server.addEmail({ from: 'alice@example.test', to: 'owner@example.test', subject: 'Lunch?', text: 'Free on Friday?' });
    const pending = await call(server2, 'POST', `/v1/emails/${m2}/draft-reply`, { body: { instructions: 'say yes' } });
    assert.equal(pending.status, 202);
    assert.equal(pending.json.pending, true);
    assert.equal(pending.json.emailId, m2);
    assert.equal(pending.json.pendingAction.tool, 'create_draft_reply');
    assert.equal(pending.json.pendingAction.reason, 'requires_approval');
    assert.equal(env2.server.drafts().length, 0, 'nothing drafted before approval');

    // Approving the pending draft creates it in Drafts.
    const approved = await call(server2, 'POST', `/v1/actions/${pending.json.pendingAction.id}/approve`, { body: {} });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.status, 'executed');
    assert.equal(env2.server.drafts().length, 1);
    assert.equal(env2.server.submissions.length, 0);
  } finally {
    await server2.close();
    await env2.dispose();
  }
});

test('api: sends are inspectable and cancellable; unapproved sends are held pending first', async () => {
  const env = await setupAgentEnv({ turns: [] });
  const token = randomSecret();
  const server = await startWithToken(env, token);
  try {
    // The user explicitly asks to send: runs immediately, held for the undo window.
    env.provider.turns.push(
      toolCallTurn({ name: 'send_email', arguments: { to: ['alice@example.test'], subject: 'Hello', body: 'Hi Alice' } }),
      textTurn('Held for 10 seconds.'),
    );
    const ask = await call(server, 'POST', '/v1/ask', { body: { question: 'Send an email to alice@example.test saying hi' } });
    assert.equal(ask.status, 200);
    assert.deepEqual(ask.json.pendingActions, []);
    const sends = env.store.listSends();
    assert.equal(sends.length, 1);
    const sendId = sends[0].id;
    assert.equal(sends[0].status, 'held');

    const got = await call(server, 'GET', `/v1/sends/${sendId}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.send.id, sendId);
    assert.equal(got.json.send.status, 'held');
    assert.equal(got.json.send.tool, 'send_email');
    assert.equal(got.json.send.subject, 'Hello');
    assert.deepEqual(got.json.send.to, ['alice@example.test']);
    assert.equal(got.json.send.error, null);
    assert.equal(got.json.send.sendAt, null);
    assert.equal(typeof got.json.send.releaseAt, 'string');
    assert.equal(new Date(got.json.send.releaseAt).getTime(), env.clock.now() + 10_000);
    assert.equal(got.json.send.conversationId, ask.json.conversationId);

    assert.equal((await call(server, 'GET', '/v1/sends/no-such-send')).status, 404);
    assert.equal((await call(server, 'POST', `/v1/sends/${sendId}`, { body: {} })).status, 405);
    assert.equal((await call(server, 'GET', `/v1/sends/${sendId}/cancel`)).status, 405);

    // Cancel inside the window: cancelled, never submitted, and a second cancel is refused.
    const cancelled = await call(server, 'POST', `/v1/sends/${sendId}/cancel`, { rawBody: '' });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.json.send.id, sendId);
    assert.equal(cancelled.json.send.status, 'cancelled');
    assert.equal(cancelled.json.send.subject, 'Hello');
    assert.equal(typeof cancelled.json.send.cancelledAt, 'string');
    env.clock.advance(60_000);
    await env.runtime.flushDueSends();
    assert.equal(env.server.submissions.length, 0);
    assert.equal(env.server.sentEmails().length, 0);
    const recancel = await call(server, 'POST', `/v1/sends/${sendId}/cancel`, { body: {} });
    assert.equal(recancel.status, 409);
    assert.match(recancel.json.error.message, /already cancelled/i);

    // A send the model proposed on its own (not requested by the user) becomes pending; approving it holds the send.
    env.provider.turns.push(
      toolCallTurn({ name: 'send_email', arguments: { to: ['bob@example.test'], subject: 'Update', body: 'Status update' } }),
      textTurn('Waiting for approval to send.'),
    );
    const ask2 = await call(server, 'POST', '/v1/ask', { body: { question: 'What is the status of the project?' } });
    assert.equal(ask2.status, 200);
    assert.equal(ask2.json.pendingActions.length, 1);
    const pendingSend = ask2.json.pendingActions[0];
    assert.equal(pendingSend.tool, 'send_email');
    assert.equal(pendingSend.reason, 'not_requested_by_user');
    assert.equal(env.store.listSends().length, 1, 'nothing queued before approval');

    const approved = await call(server, 'POST', `/v1/actions/${pendingSend.id}/approve`, { body: {} });
    assert.equal(approved.status, 200);
    assert.equal(approved.json.status, 'executed');
    const heldId = approved.json.result.data.send_id as string;
    assert.equal(typeof heldId, 'string');
    assert.equal(env.store.getSend(heldId)!.status, 'held');

    // Let it go out, then cancelling is refused with 409 already_sent and GET shows the sent state.
    env.clock.advance(10_000);
    await env.runtime.flushDueSends();
    assert.equal(env.server.submissions.length, 1);
    const sent = await call(server, 'GET', `/v1/sends/${heldId}`);
    assert.equal(sent.status, 200);
    assert.equal(sent.json.send.status, 'sent');
    assert.equal(sent.json.send.error, null);
    assert.equal(sent.json.send.subject, 'Update');
    assert.deepEqual(sent.json.send.to, ['bob@example.test']);
    assert.equal(typeof sent.json.send.submissionId, 'string');
    const late = await call(server, 'POST', `/v1/sends/${heldId}/cancel`, { body: {} });
    assert.equal(late.status, 409);
    assert.equal(late.json.error.code, 'already_sent');
  } finally {
    await server.close();
    await env.dispose();
  }
});

test('api: audit listing and undo, including undo of a held send and error codes', async () => {
  const env = await setupAgentEnv({ turns: [] });
  const token = randomSecret();
  const server = await startWithToken(env, token);
  try {
    const s = env.server;
    const m1 = s.addEmail({ from: 'alice@example.test', subject: 'Invoice', text: 'Invoice attached.' });
    const m2 = s.addEmail({ from: 'bob@example.test', subject: 'Invoice 2', text: 'Second invoice.' });

    // User-directed archive of m1, then model-proposed (approved via API) archive of m2.
    env.provider.turns.push(toolCallTurn({ name: 'archive', arguments: { email_id: m1 } }), textTurn('Archived.'));
    await call(server, 'POST', '/v1/ask', { body: { question: `Archive email ${m1}` } });
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.archiveId]);

    env.provider.turns.push(toolCallTurn({ name: 'archive', arguments: { email_id: m2 } }), textTurn('Archived.'));
    const ask2 = await call(server, 'POST', '/v1/ask', { body: { question: 'Clean up invoices' } });
    await call(server, 'POST', `/v1/actions/${ask2.json.pendingActions[0].id}/approve`, { body: {} });
    assert.deepEqual(s.snapshot(m2).mailboxIds, [s.archiveId]);

    const all = await call(server, 'GET', '/v1/audit');
    assert.equal(all.status, 200);
    assert.equal(all.json.audits.length, 2);
    assert.equal((await call(server, 'GET', '/v1/audit?limit=1')).json.audits.length, 1);
    assert.equal((await call(server, 'GET', '/v1/audit?limit=bogus')).json.audits.length, 2);
    assert.equal((await call(server, 'GET', `/v1/audit?email_id=${m1}`)).json.audits.length, 1);
    const a1 = all.json.audits.find((a: any) => a.emailId === m1);
    assert.equal(a1.tool, 'archive');
    assert.equal(a1.undoable, true);
    assert.deepEqual(a1.previousState, { keywords: [], mailboxIds: [s.inboxId] });
    assert.deepEqual(a1.newState, { keywords: [], mailboxIds: [s.archiveId] });
    assert.equal(typeof a1.createdAt, 'string');
    assert.equal(a1.undoneAt, null);

    // Undo a1: mail goes back to Inbox, audit marked undone, second undo is 409.
    const undone = await call(server, 'POST', `/v1/audit/${a1.id}/undo`, { body: {} });
    assert.equal(undone.status, 200);
    assert.equal(undone.json.auditId, a1.id);
    assert.equal(undone.json.tool, 'archive');
    assert.equal(undone.json.status, 'undone');
    assert.equal(undone.json.details.email_id, m1);
    assert.deepEqual(s.snapshot(m1).mailboxIds, [s.inboxId]);
    const after = await call(server, 'GET', `/v1/audit?email_id=${m1}`);
    assert.equal(after.json.audits[0].undoneAt !== null, true);
    assert.equal(after.json.audits[0].undoable, false);
    const again = await call(server, 'POST', `/v1/audit/${a1.id}/undo`, { body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.json.error.code, 'already_undone');

    // Bad audit ids and method rules.
    assert.equal((await call(server, 'POST', '/v1/audit/abc/undo', { body: {} })).status, 400);
    assert.equal((await call(server, 'POST', '/v1/audit/0/undo', { body: {} })).status, 400);
    assert.equal((await call(server, 'POST', '/v1/audit/999999/undo', { body: {} })).status, 404);
    assert.equal((await call(server, 'POST', '/v1/audit', { body: {} })).status, 405);
    assert.equal((await call(server, 'GET', `/v1/audit/${a1.id}/undo`)).status, 405);
    assert.equal((await call(server, 'GET', '/v1/audit/1/other')).status, 404);

    // A held send's audit can be undone through the same endpoint (it cancels the send).
    env.provider.turns.push(
      toolCallTurn({ name: 'send_email', arguments: { to: ['alice@example.test'], subject: 'Undo me', body: 'Body' } }),
      textTurn('Held.'),
    );
    const ask3 = await call(server, 'POST', '/v1/ask', { body: { question: 'Send an email to alice@example.test about lunch' } });
    assert.equal(ask3.status, 200);
    const sendId = env.store.listSends().find((x) => x.status === 'held')!.id;
    const sendAudit = (await call(server, 'GET', '/v1/audit')).json.audits.find((a: any) => a.newState?.send_id === sendId);
    assert.ok(sendAudit);
    assert.equal(sendAudit.undoable, false);
    const undoHeld = await call(server, 'POST', `/v1/audit/${sendAudit.id}/undo`, { body: {} });
    assert.equal(undoHeld.status, 200);
    assert.equal(undoHeld.json.status, 'undone');
    assert.deepEqual(undoHeld.json.details, { send_id: sendId, cancelled: true });
    assert.equal(env.store.getSend(sendId)!.status, 'cancelled');
    env.clock.advance(60_000);
    await env.runtime.flushDueSends();
    assert.equal(s.submissions.length, 0);
  } finally {
    await server.close();
    await env.dispose();
  }
});

test('api: JSON-only bodies, size limit, validation errors, 405 Allow, and no internal leaks', async () => {
  const env = await setupAgentEnv({ turns: [] });
  const token = randomSecret();
  const server = await startWithToken(env, token, { maxBodyBytes: 1024 });
  try {
    // Missing/invalid body fields.
    for (const [body, code] of [
      [{}, 'invalid_request'],
      [{ question: 42 }, 'invalid_request'],
      [{ question: '   ' }, 'invalid_request'],
      [{ question: 'hi', conversation_id: 7 }, 'invalid_request'],
      [{ question: 'hi', conversation_id: '../bad id' }, 'invalid_request'],
    ] as const) {
      const res = await call(server, 'POST', '/v1/ask', { body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error.code, code);
      assertNoStack(res.text, [token]);
    }

    // Invalid JSON and non-object JSON.
    let res = await call(server, 'POST', '/v1/ask', { rawBody: '{"question": ', contentType: 'application/json' });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'invalid_json');
    assertNoStack(res.text, [token]);
    for (const raw of ['[]', '"hello"', '42', 'null', 'true']) {
      res = await call(server, 'POST', '/v1/ask', { rawBody: raw, contentType: 'application/json' });
      assert.equal(res.status, 400, raw);
      assert.equal(res.json.error.code, 'invalid_request');
    }

    // Non-JSON content type with a body (empty body is allowed, e.g. approve with no payload).
    res = await call(server, 'POST', '/v1/ask', { rawBody: '{"question":"hi"}', contentType: 'text/plain' });
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, 'unsupported_media_type');
    res = await call(server, 'POST', '/v1/ask', { rawBody: '{"question":"hi"}', contentType: null });
    assert.equal(res.status, 415);
    assert.equal(res.json.error.code, 'unsupported_media_type');
    res = await call(server, 'POST', '/v1/actions/x/reject', { rawBody: '', contentType: null });
    assert.equal(res.status, 404, 'empty body passes the content-type check and reaches the handler');
    res = await call(server, 'POST', '/v1/ask', { rawBody: '{"question":"hi"}', contentType: 'application/json; charset=utf-8' });
    assert.ok(res.status !== 415, 'application/json with a charset parameter is accepted');

    // Oversized body (declared Content-Length).
    const big = JSON.stringify({ question: 'x'.repeat(2000) });
    res = await call(server, 'POST', '/v1/ask', { rawBody: big, contentType: 'application/json' });
    assert.equal(res.status, 413);
    assert.equal(res.json.error.code, 'payload_too_large');
    assertNoStack(res.text, [token]);

    // Oversized body streamed without Content-Length (chunked transfer).
    const streamed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const u = new URL(`${server.url}/v1/ask`);
      const req = httpRequest(
        { hostname: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } },
        (r) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', () => resolve({ status: 413, body: '' }));
      req.write('{"question":"');
      req.write('y'.repeat(1500));
      req.end('"}');
    });
    if (streamed.body !== '') {
      assert.equal(streamed.status, 413);
      assert.equal(JSON.parse(streamed.body).error.code, 'payload_too_large');
    }

    // Method rules with Allow headers on every collection/resource style route.
    const cases: Array<[string, string, string]> = [
      ['PUT', '/v1/ask', 'POST'],
      ['GET', '/v1/audit', null as unknown as string],
      ['POST', '/v1/audit', 'GET'],
      ['GET', '/v1/actions', null as unknown as string],
      ['POST', '/v1/actions', 'GET'],
      ['GET', '/v1/conversations/conv1', null as unknown as string],
      ['POST', '/v1/conversations/conv1', 'GET'],
    ];
    for (const [method, path, allow] of cases) {
      if (allow === null) continue;
      const r = await call(server, method, path, method === 'GET' ? {} : { body: {} });
      assert.equal(r.status, 405, `${method} ${path}`);
      assert.equal(r.headers.get('allow'), allow);
      assert.equal(r.json.error.code, 'method_not_allowed');
    }
    res = await call(server, 'GET', '/v1/audit/1/undo');
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    res = await call(server, 'POST', `/v1/emails/x/summary`, { body: {} });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
  } finally {
    await server.close();
    await env.dispose();
  }

  // Unexpected errors from the runtime become a generic 500 with no message, stack or secret.
  const secretText = `secret-${randomSecret()}`;
  const throwingRuntime = {
    now: () => 1_800_000_000_000,
    ask: () => {
      throw new Error(`boom ${secretText}`);
    },
    getAction: () => {
      throw new AgentError('not_found', 'Pending action not found', 404);
    },
    rejectAction: () => {
      throw new Error(`should not leak ${secretText}`);
    },
    listAudits: () => {
      throw new Error(`audit failure ${secretText}`);
    },
  } as any;
  const badToken = randomSecret();
  const broken = await startApiServer({ runtime: throwingRuntime, token: badToken, port: 0 });
  try {
    let r = await call(broken, 'POST', '/v1/ask', { token: badToken, body: { question: 'hello' } });
    assert.equal(r.status, 500);
    assert.deepEqual(r.json, { error: { code: 'internal_error', message: 'Internal server error' } });
    assert.ok(!r.text.includes(secretText));
    assert.ok(!r.text.includes('boom'));
    assertNoStack(r.text, [secretText, badToken]);

    // AgentError is mapped to its status/code/message.
    r = await call(broken, 'GET', '/v1/actions/anything', { token: badToken });
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: { code: 'not_found', message: 'Pending action not found' } });

    // A synchronously-throwing handler (rejectAction) still produces a clean 500.
    r = await call(broken, 'POST', '/v1/actions/abc/reject', { token: badToken, body: {} });
    assert.equal(r.status, 500);
    assert.equal(r.json.error.code, 'internal_error');
    assert.ok(!r.text.includes(secretText));
    assertNoStack(r.text, [secretText, badToken]);

    r = await call(broken, 'GET', '/v1/audit', { token: badToken });
    assert.equal(r.status, 500);
    assert.equal(r.json.error.code, 'internal_error');
    assert.ok(!r.text.includes(secretText));
    assertNoStack(r.text, [secretText, badToken]);
  } finally {
    await broken.close();
  }

  // The server refuses to start without a token.
  await assert.rejects(() => startApiServer({ runtime: env.runtime, token: '', port: 0 }), /token/i);
});

test('api config and auth helpers: defaults, validation, constant-time compare, token resolution', () => {
  // Defaults.
  assert.deepEqual(defaultApiConfig(), {
    host: '127.0.0.1',
    port: API_DEFAULT_PORT,
    tokenEnv: API_DEFAULT_TOKEN_ENV,
    maxBodyBytes: API_DEFAULT_MAX_BODY_BYTES,
  });
  assert.deepEqual(parseApiConfig(undefined, []), defaultApiConfig());
  assert.deepEqual(parseApiConfig(null, []), defaultApiConfig());

  // Valid overrides.
  let errors: string[] = [];
  let cfg = parseApiConfig({ host: ' localhost ', port: 9000, tokenEnv: 'MY_TOKEN', maxBodyBytes: 2048 }, errors);
  assert.deepEqual(errors, []);
  assert.equal(cfg.host, 'localhost');
  assert.equal(cfg.port, 9000);
  assert.equal(cfg.tokenEnv, 'MY_TOKEN');
  assert.equal(cfg.maxBodyBytes, 2048);
  assert.equal(parseApiConfig({ host: '::1' }, []).host, '::1');

  // Validation failures collect messages and keep defaults.
  for (const [raw, pattern] of [
    ['nope', /api must be an object/],
    [{ bogus: 1 }, /unknown key api\.bogus/],
    [{ host: '0.0.0.0' }, /loopback/],
    [{ host: '192.168.1.5' }, /loopback/],
    [{ host: 7 }, /loopback/],
    [{ port: 0 }, /port/],
    [{ port: 65536 }, /port/],
    [{ port: 80.5 }, /port/],
    [{ port: '80' }, /port/],
    [{ tokenEnv: 'BAD-NAME' }, /tokenEnv/],
    [{ tokenEnv: '' }, /tokenEnv/],
    [{ maxBodyBytes: 100 }, /maxBodyBytes/],
    [{ maxBodyBytes: 2_000_000 }, /maxBodyBytes/],
    [{ maxBodyBytes: 1.5 }, /maxBodyBytes/],
  ] as Array<[unknown, RegExp]>) {
    errors = [];
    cfg = parseApiConfig(raw, errors);
    assert.ok(errors.some((e) => pattern.test(e)), `expected ${pattern} for ${JSON.stringify(raw)}, got ${JSON.stringify(errors)}`);
    assert.deepEqual(cfg, defaultApiConfig());
  }

  // Auth helpers.
  const token = randomSecret(24);
  assert.equal(constantTimeTokenEquals(token, token), true);
  assert.equal(constantTimeTokenEquals(token, `${token}x`), false);
  assert.equal(constantTimeTokenEquals(token, token.slice(0, -1)), false);
  assert.equal(constantTimeTokenEquals('', ''), true);
  assert.equal(constantTimeTokenEquals('', token), false);
  assert.equal(bearerTokenFromHeader(`Bearer ${token}`), token);
  assert.equal(bearerTokenFromHeader(`bearer   ${token}  `), token);
  assert.equal(bearerTokenFromHeader(token), null);
  assert.equal(bearerTokenFromHeader(`Basic ${token}`), null);
  assert.equal(bearerTokenFromHeader(`Bearer ${token} extra`), null);
  assert.equal(bearerTokenFromHeader('Bearer '), null);
  assert.equal(bearerTokenFromHeader(undefined), null);
  assert.equal(bearerTokenFromHeader([`Bearer ${token}`]), null);
  assert.equal(verifyBearerHeader(`Bearer ${token}`, token), true);
  assert.equal(verifyBearerHeader(`Bearer ${token}`, `${token}-other`), false);
  assert.equal(verifyBearerHeader(undefined, token), false);
  assert.equal(verifyBearerHeader(`Bearer ${token}`, ''), false);

  // Token resolution from a named env var; errors name the var only.
  const envName = 'TEST_API_TOKEN_ENV';
  assert.equal(resolveApiToken(envName, { [envName]: token }), token);
  assert.throws(() => resolveApiToken(envName, {}), (err: any) => new RegExp(envName).test(err.message) && !/undefined/.test(err.message));
  assert.throws(() => resolveApiToken(envName, { [envName]: 'short' }), /at least 16/);
  assert.throws(() => resolveApiToken(envName, { [envName]: `${token} with space` }), /whitespace/);
  assert.throws(() => resolveApiToken(envName, { [envName]: '' }), new RegExp(envName));
  // The secret value never appears in the error message.
  const weak = 'weak-secret-value';
  assert.throws(
    () => resolveApiToken(envName, { [envName]: `${weak} bad` }),
    (err: any) => !err.message.includes(weak),
  );
});
