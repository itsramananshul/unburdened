import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeProvider } from '../src/classify/fake.ts';
import { CORRECTIONS_BEGIN, EMAIL_BEGIN } from '../src/classify/prompt.ts';
import type { FakeRuleConfig } from '../src/config.ts';
import { startWorker } from '../src/worker/run-forever.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { emailHashOf, fakeClock, setupTestEnv } from './helpers/worker-env.ts';
import { waitFor } from './helpers/util.ts';

const SYNC_RULES: FakeRuleConfig[] = [
  { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9, reason: 'mentions interview' }] },
  { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.85 }] },
  { when: { body: 'build failed' }, labels: [{ label: 'development/ci-failures', confidence: 0.9 }] },
];

const INTERVIEW_TEXT = 'We would like to schedule an interview. Please reply with your availability.';
const BUILD_FAILED_TEXT = 'The build failed in CI.';

test('sync: initial baseline mirrors existing mail without labeling it', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT, keywords: ['$seen'] });
  const e2 = server.addEmail({ from: 'ci@other.test', subject: 'Red pipeline', text: BUILD_FAILED_TEXT });
  const e3 = server.addEmail({ from: 'friend@personal.test', subject: 'Hello', text: 'Just saying hi.' });
  const before = new Map([e1, e2, e3].map((id) => [id, server.snapshot(id)]));
  server.resetMutatingCalls();

  const engine = new SyncEngine(ctx);
  const r = await engine.runCycle();
  assert.equal(r.status, 'done');
  assert.equal(r.initialBaseline, true);
  assert.equal(r.reconciled, false);
  assert.equal(r.created, 0);
  assert.equal(r.enqueued, 0);
  assert.equal(r.drain.processed, 0);
  assert.equal(r.error, undefined);

  // Nothing changed on the server: history is only mirrored, labels come from backfill.
  assert.equal(server.mutatingCalls, 0);
  for (const [id, snap] of before) assert.deepEqual(server.snapshot(id), snap);
  assert.equal(ctx.store.listJobs().length, 0);
  assert.deepEqual(ctx.provider.requests, []);
  assert.deepEqual(ctx.store.listChangesByRun(r.runId), []);

  // Cursor states are stored; mirrors hold the observed keywords/mailboxes, no hash yet.
  assert.equal(ctx.store.getMeta('emailState'), server.emailState);
  assert.equal(ctx.store.getMeta('mailboxState'), server.mailboxState);
  const mirrors = ctx.store.listMirrors();
  assert.equal(mirrors.length, 3);
  for (const id of [e1, e2, e3]) {
    const m = ctx.store.getMirror(id)!;
    assert.equal(m.contentHash, '');
    assert.deepEqual(m.keywords, before.get(id)!.keywords);
    assert.deepEqual(m.mailboxIds, before.get(id)!.mailboxIds);
  }

  const run = ctx.store.getRun(r.runId)!;
  assert.equal(run.kind, 'sync');
  assert.equal(run.status, 'done');

  // A second cycle has nothing to do.
  const r2 = await engine.runCycle();
  assert.equal(r2.initialBaseline, false);
  assert.equal(r2.emailsSeen, 0);
  assert.equal(r2.created + r2.updated + r2.destroyed, 0);
  assert.equal(r2.drain.processed, 0);
  assert.equal(server.mutatingCalls, 0);
});

test('sync: a new email is classified and labeled on the next cycle; later cycles are no-ops', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);

  await engine.runCycle(); // empty baseline
  const emailId = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT, keywords: ['$seen'] });

  const r = await engine.runCycle();
  assert.equal(r.status, 'done');
  assert.equal(r.created, 1);
  assert.equal(r.contentChanges, 1);
  assert.equal(r.enqueued, 1);
  assert.equal(r.corrections, 0);
  assert.equal(r.drain.processed, 1);
  assert.equal(r.drain.applied, 1);

  const snap = server.snapshot(emailId);
  assert.deepEqual(snap.keywords, ['$label:career/interviews', '$label:needs-reply', '$seen']);
  assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']));
  assert.ok(server.findMailboxByPath(['AI', 'Needs Reply']));
  assert.equal(snap.mailboxIds.includes(server.inboxId), true);
  assert.equal(ctx.provider.requests.length, 1);
  const [change] = ctx.store.listChangesByRun(r.runId);
  assert.equal(change.emailId, emailId);
  assert.equal(change.status, 'applied');

  // Our own patch shows up as an "updated" email, but it matches the mirror: no correction, no re-run.
  const r2 = await engine.runCycle();
  assert.equal(r2.updated, 1);
  assert.equal(r2.corrections, 0);
  assert.equal(r2.contentChanges, 0);
  assert.equal(r2.enqueued, 0);
  assert.equal(r2.drain.processed, 0);
  assert.deepEqual(server.snapshot(emailId), snap);
  assert.equal(ctx.provider.requests.length, 1);
  assert.deepEqual(ctx.store.getSuppressions(emailId), []);

  const r3 = await engine.runCycle();
  assert.equal(r3.emailsSeen, 0);
  assert.equal(r3.drain.processed, 0);
  // baseline + the two cycles that saw the email + this quiet one
  assert.equal(ctx.store.listRuns().filter((x) => x.kind === 'sync').length, 4);
});

test('sync: the long-running worker labels a new email from a JMAP push event', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const logs: string[] = [];
  const handle = startWorker(ctx, { onLog: (m) => logs.push(m), reconcileIntervalMs: 600000 });
  try {
    await server.waitForSseClients(1, 5000);
    await waitFor(() => logs.some((l) => l.includes('initial baseline')), 5000, 'initial cycle log');

    const emailId = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
    await waitFor(() => server.snapshot(emailId).keywords.includes('$label:career/interviews'), 5000, 'push-triggered classification');
    assert.deepEqual(server.snapshot(emailId).keywords, ['$label:career/interviews', '$label:needs-reply']);
    assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']));
    assert.ok(logs.some((l) => l.includes('push: connected')));
    assert.equal(ctx.provider.requests.length, 1);
  } finally {
    await handle.stop();
  }
  await waitFor(() => server.sseClientCount() === 0, 3000, 'push stream closed');
});

test('sync: a label the user removed is recorded as a correction, suppressed for that email and shown to the model', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle();

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  await engine.runCycle();
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:career/interviews', '$label:needs-reply']);

  // The user removes our "career/interviews" keyword (leaving the other one).
  server.setKeywords(e1, ['$label:needs-reply']);
  const r = await engine.runCycle();
  assert.equal(r.updated, 1);
  assert.equal(r.corrections, 1);
  assert.equal(r.contentChanges, 0);
  assert.equal(r.enqueued, 0);
  assert.equal(r.drain.processed, 0);

  const corrections = ctx.store.correctionsForEmail(e1);
  assert.equal(corrections.length, 1);
  assert.equal(corrections[0].label, 'career/interviews');
  assert.equal(corrections[0].action, 'removed');
  assert.equal(corrections[0].subject, 'Interview invitation');
  assert.equal(corrections[0].fromText, 'talent@acme.test');
  assert.equal(corrections[0].runId, r.runId);
  assert.deepEqual(ctx.store.getSuppressions(e1), ['career/interviews']);
  assert.deepEqual(ctx.store.getMirror(e1)!.keywords, ['$label:needs-reply']);
  // We did not put it back.
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:needs-reply']);
  assert.equal(ctx.provider.requests.length, 1);

  // A new, similar email: the prompt carries the correction as a few-shot preference example.
  const e2 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation - second role', text: INTERVIEW_TEXT });
  const r2 = await engine.runCycle();
  assert.equal(r2.created, 1);
  assert.equal(r2.drain.applied, 1);
  assert.equal(ctx.provider.requests.length, 2);
  const userPrompt = ctx.provider.requests[1].messages[1].content;
  assert.ok(userPrompt.includes(CORRECTIONS_BEGIN));
  assert.ok(userPrompt.includes('removed the label "career/interviews" by hand'));
  assert.ok(userPrompt.includes('"Interview invitation"'));
  assert.ok(userPrompt.includes(EMAIL_BEGIN));
  // The correction is a preference example; a different email can still be labeled by the model.
  assert.deepEqual(server.snapshot(e2).keywords, ['$label:career/interviews', '$label:needs-reply']);

  // The same email is reclassified after its content changes: the removed label is never re-added.
  server.replaceEmailContent(e1, { text: 'Updated: we would like to schedule an interview. Please reply with times.' });
  const r3 = await engine.runCycle();
  // e1's content changed; e2's own label patches also show up as an update (and produce no correction).
  assert.equal(r3.updated, 2);
  assert.equal(r3.contentChanges, 1);
  assert.equal(r3.enqueued, 1);
  assert.equal(r3.corrections, 0);
  assert.equal(r3.drain.processed, 1);
  assert.equal(r3.drain.applied, 0);
  assert.equal(r3.drain.unchanged, 1);
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:needs-reply']);
  const decision = ctx.store.getDecision(e1)!;
  assert.deepEqual((decision.payload.accepted as { label: string }[]).map((a) => a.label), ['needs-reply']);
  const rejected = decision.payload.rejected as { label: string; rejectReason: string }[];
  assert.ok(rejected.some((x) => x.label === 'career/interviews' && x.rejectReason === 'suppressed'));
  assert.equal(ctx.store.listModelOutputs(e1).length, 2);
});

test('sync: a label the user adds by hand is recorded as a correction and clears a suppression', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle();

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  await engine.runCycle();
  // User removes career/interviews.
  server.setKeywords(e1, ['$label:needs-reply']);
  await engine.runCycle();
  assert.deepEqual(ctx.store.getSuppressions(e1), ['career/interviews']);

  // User adds career/interviews back by hand and also adds urgent (which we never applied).
  server.setKeywords(e1, ['$label:needs-reply', '$label:career/interviews', '$label:urgent']);
  const r = await engine.runCycle();
  assert.equal(r.corrections, 2);
  assert.equal(r.contentChanges, 0);
  assert.equal(r.enqueued, 0);
  assert.deepEqual(ctx.store.getSuppressions(e1), []);
  const rows = ctx.store.correctionsForEmail(e1);
  assert.deepEqual(
    rows.map((c) => [c.label, c.action]),
    [
      ['career/interviews', 'removed'],
      ['career/interviews', 'added'],
      ['urgent', 'added'],
    ],
  );
  assert.deepEqual(ctx.store.getMirror(e1)!.keywords, ['$label:career/interviews', '$label:needs-reply', '$label:urgent']);

  // Unknown "$label:..." keywords are never recorded as corrections.
  server.setKeywords(e1, ['$label:needs-reply', '$label:not-a-real-label']);
  const r2 = await engine.runCycle();
  assert.equal(r2.corrections, 2); // career/interviews + urgent removed
  const labels = ctx.store.correctionsForEmail(e1).map((c) => c.label);
  assert.ok(!labels.includes('not-a-real-label'));
  assert.deepEqual(ctx.store.getSuppressions(e1).sort(), ['career/interviews', 'urgent']);
});

test('sync: a content change re-runs classification and keeps labels already on the email', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle();

  const e1 = server.addEmail({ from: 'friend@personal.test', subject: 'Quick note', text: 'Just saying hi.' });
  const r1 = await engine.runCycle();
  assert.equal(r1.drain.unchanged, 1);
  assert.deepEqual(server.snapshot(e1).keywords, []);
  assert.equal((ctx.store.getDecision(e1)!.payload.apply as any).status, 'no-labels');

  server.replaceEmailContent(e1, { subject: 'Build failed on main', text: BUILD_FAILED_TEXT });
  const r2 = await engine.runCycle();
  assert.equal(r2.updated, 1);
  assert.equal(r2.contentChanges, 1);
  assert.equal(r2.enqueued, 1);
  assert.equal(r2.corrections, 0);
  assert.equal(r2.drain.applied, 1);
  assert.ok(server.snapshot(e1).keywords.includes('$label:development/ci-failures'));
  assert.equal(ctx.store.listJobs({ emailId: e1 }).length, 2);
  assert.ok(ctx.store.listJobs({ emailId: e1 }).every((j) => j.status === 'done'));

  // The message turns out to be about an interview: the old label stays, the new one is added.
  server.replaceEmailContent(e1, { subject: 'Interview invitation', text: INTERVIEW_TEXT });
  const r3 = await engine.runCycle();
  assert.equal(r3.contentChanges, 1);
  assert.equal(r3.drain.applied, 1);
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:career/interviews', '$label:development/ci-failures', '$label:needs-reply']);
  assert.equal(ctx.store.listJobs({ emailId: e1 }).length, 3);
});

test('sync: a destroyed email leaves the mirror and its queued job is superseded', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  await engine.runCycle(); // baseline mirrors it
  assert.ok(ctx.store.getMirror(e1));

  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  // Far-future due time so the job stays queued during the cycle.
  const job = ctx.store.enqueueJob({ emailId: e1, contentHash: await emailHashOf(ctx, e1), runId, maxAttempts: 3, now: ctx.now() + 10_000_000 });
  assert.equal(job.created, true);
  assert.equal(ctx.store.getJob(job.id)!.status, 'queued');

  server.removeEmail(e1);
  server.resetMutatingCalls();
  const r = await engine.runCycle();
  assert.equal(r.destroyed, 1);
  assert.equal(r.enqueued, 0);
  assert.equal(r.drain.processed, 0);
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.store.getMirror(e1), null);
  assert.equal(ctx.store.getJob(job.id)!.status, 'superseded');
});

test('sync: when Email/changes cannot calculate changes, a full reconcile recovers the missed mail', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);

  const e1 = server.addEmail({ from: 'friend@personal.test', subject: 'Hello', text: 'Just saying hi.' });
  await engine.runCycle();
  assert.ok(ctx.store.getMeta('emailState'));

  // Two new emails arrive, but the server loses the change log for them.
  const e2 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  const e3 = server.addEmail({ from: 'ci@other.test', subject: 'Red pipeline', text: BUILD_FAILED_TEXT });
  server.trimEmailChangesBefore(Number(server.emailState));
  const stateBeforeReconcile = server.emailState;

  const r = await engine.runCycle();
  assert.equal(r.status, 'done');
  assert.equal(r.reconciled, true);
  assert.equal(r.initialBaseline, false);
  assert.equal(r.emailsSeen, 3); // emails found on the server by the full query
  assert.equal(r.enqueued, 2);
  assert.equal(r.drain.applied, 2);
  assert.deepEqual(server.snapshot(e2).keywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(server.snapshot(e3).keywords, ['$label:development/ci-failures']);
  assert.deepEqual(server.snapshot(e1).keywords, []);
  // The state was captured before the reconcile snapshot, so the labels we applied afterwards
  // are still reported incrementally on the next cycle (instead of being lost).
  assert.equal(ctx.store.getMeta('emailState'), stateBeforeReconcile);
  assert.notEqual(ctx.store.getMeta('emailState'), server.emailState);

  const r2 = await engine.runCycle();
  assert.equal(r2.reconciled, false);
  assert.equal(r2.corrections, 0);
  assert.equal(r2.enqueued, 0);
  assert.equal(r2.drain.processed, 0);
  assert.equal(ctx.store.getMeta('emailState'), server.emailState);
});

test('sync: reconciliation catches missed corrections, content changes, deletions and unseen emails', async (t) => {
  const env = await setupTestEnv({ fakeRules: SYNC_RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);

  const e4 = server.addEmail({ from: 'friend@personal.test', subject: 'To be deleted', text: 'Bye.' });
  await engine.runCycle(); // baseline mirrors e4
  // Label e1 and e2 through normal sync first: e1 -> interview labels, e2 stays unlabeled.
  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  const e2 = server.addEmail({ from: 'friend@personal.test', subject: 'Quick note', text: 'Just saying hi.' });
  const r1 = await engine.runCycle();
  assert.equal(r1.created, 2);
  assert.equal(r1.drain.applied, 1);
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(server.snapshot(e2).keywords, []);

  // Changes that bump no state: push/change log never sees them.
  server.mutateEmailSilently(e1, (rec) => {
    delete rec.keywords['$label:career/interviews'];
  });
  server.mutateEmailSilently(e2, (rec) => {
    rec.subject = 'Build failed on main';
    rec.text = BUILD_FAILED_TEXT;
    rec.blobId = 'blob-silent-1';
    rec.size = rec.size + 11;
  });
  server.emails.delete(e4); // vanished without a change record

  // A never-seen email that the incremental state has not reported yet.
  const e3 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation (new)', text: INTERVIEW_TEXT });

  const rr = await engine.runReconcile();
  assert.equal(rr.status, 'done');
  assert.equal(rr.error, undefined);
  const res = rr.result!;
  assert.equal(res.emailsOnServer, 3); // e1, e2, e3 (e4 is gone)
  assert.equal(res.newEmails, 1);
  assert.equal(res.changedEmails, 1);
  assert.equal(res.destroyedLocal, 1);
  assert.equal(res.corrections, 1);
  assert.equal(res.enqueued, 2);
  assert.equal(rr.drain.applied, 2);

  assert.equal(ctx.store.getMirror(e4), null);
  assert.deepEqual(ctx.store.getSuppressions(e1), ['career/interviews']);
  assert.equal(ctx.store.correctionsForEmail(e1)[0].action, 'removed');
  assert.deepEqual(server.snapshot(e2).keywords, ['$label:development/ci-failures']);
  assert.deepEqual(server.snapshot(e3).keywords, ['$label:career/interviews', '$label:needs-reply']);
  // e1 was not re-labeled by the reconcile pass.
  assert.deepEqual(server.snapshot(e1).keywords, ['$label:needs-reply']);

  const run = ctx.store.getRun(rr.runId)!;
  assert.equal(run.kind, 'sync');
  assert.equal(run.params.trigger, 'reconcile');
  assert.equal(run.status, 'done');

  // The next incremental cycle is quiet (it may re-report e3 as created, but the done job dedups it).
  const next = await engine.runCycle();
  assert.equal(next.corrections, 0);
  assert.equal(next.enqueued, 0);
  assert.equal(next.drain.processed, 0);
  assert.deepEqual(server.snapshot(e3).keywords, ['$label:career/interviews', '$label:needs-reply']);
});

test('sync: Mailbox/changes refreshes the cached mailbox list, with a full refresh fallback', async (t) => {
  const env = await setupTestEnv();
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle();

  const customId = server.addMailbox('Custom', null);
  const r = await engine.runCycle();
  assert.equal(r.mailboxesChanged, 1);
  assert.ok(ctx.store.listMailboxes().some((m) => m.id === customId && m.name === 'Custom'));
  assert.equal(ctx.store.getMeta('mailboxState'), server.mailboxState);

  const r2 = await engine.runCycle();
  assert.equal(r2.mailboxesChanged, 0);

  // The mailbox change log is lost: the engine falls back to a full Mailbox/get refresh.
  const anotherId = server.addMailbox('Another', null);
  server.trimMailboxChangesBefore(Number(server.mailboxState));
  const r3 = await engine.runCycle();
  assert.equal(r3.status, 'done');
  assert.ok(ctx.store.listMailboxes().some((m) => m.id === anotherId));
  assert.equal(ctx.store.getMeta('mailboxState'), server.mailboxState);
});

test('sync: runDueJobs processes a retry only once its backoff has elapsed', async (t) => {
  const clock = fakeClock();
  const env = await setupTestEnv({
    fakeRules: SYNC_RULES,
    mutate: (raw) => {
      raw.worker.maxAttempts = 3;
      raw.worker.retryBaseMs = 200_000;
      raw.worker.retryMaxMs = 200_000;
    },
    now: clock.now,
    sleep: clock.sleep,
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle(); // baseline

  ctx.provider = new FakeProvider({ rules: SYNC_RULES, model: 'fake-model', failTimes: 1 });
  const emailId = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: INTERVIEW_TEXT });
  const r = await engine.runCycle();
  assert.equal(r.created, 1);
  assert.equal(r.drain.processed, 1);
  assert.equal(r.drain.failed, 1);
  assert.equal(r.drain.dead, 0);
  assert.equal(r.drain.applied, 0);
  assert.deepEqual(clock.sleeps, []); // not due within the cycle's wait window
  const job = ctx.store.listJobs({ emailId })[0];
  assert.equal(job.status, 'queued');
  assert.equal(job.nextAttemptAt, clock.now() + 200_000);
  assert.deepEqual(server.snapshot(emailId).keywords, []);

  assert.equal(await engine.runDueJobs(), null);
  clock.advance(199_999);
  assert.equal(await engine.runDueJobs(), null);

  clock.advance(1);
  const due = await engine.runDueJobs();
  assert.ok(due);
  assert.equal(due.processed, 1);
  assert.equal(due.applied, 1);
  assert.equal(ctx.store.getJob(job.id)!.status, 'done');
  assert.equal(ctx.store.getJob(job.id)!.attempts, 2);
  assert.deepEqual(server.snapshot(emailId).keywords, ['$label:career/interviews', '$label:needs-reply']);
  const retryRun = ctx.store.listRuns(1)[0];
  assert.equal(retryRun.kind, 'sync');
  assert.equal(retryRun.params.trigger, 'retry');
});
