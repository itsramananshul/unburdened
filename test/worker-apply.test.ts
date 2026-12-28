import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeProvider } from '../src/classify/fake.ts';
import { classifyEmail } from '../src/classify/classifier.ts';
import { applyDecision, recoverPendingChanges } from '../src/worker/apply.ts';
import { ruleHeaderNames } from '../src/worker/context.ts';
import { drainJobs } from '../src/worker/drain.ts';
import { enqueueEmailJob, fakeClock, setupTestEnv } from './helpers/worker-env.ts';

test('apply: adds keywords and mirrored mailboxes, keeps existing mailboxes, records audit + model output', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [
      { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9, reason: 'mentions interview' }] },
      { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.85 }] },
      {
        when: { body: 'interview' },
        labels: [
          { label: 'career/offers', confidence: 0.4 },
          { label: 'urgent', confidence: 0.75 },
          { label: 'made-up-label', confidence: 0.99 },
        ],
      },
    ],
  });
  t.after(() => env.dispose());
  const { server, ctx, config } = env;

  const emailId = server.addEmail({
    mailboxId: server.inboxId,
    keywords: ['$seen'],
    from: 'hr@acme.test',
    subject: 'Interview invitation',
    text: 'We would like to schedule an interview. Please reply soon.',
  });
  const inboxId = server.inboxId;
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  const job = await enqueueEmailJob(ctx, runId, emailId);

  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.processed, 1);
  assert.equal(drain.applied, 1);
  assert.equal(drain.unchanged, 0);
  assert.equal(drain.failed, 0);
  assert.equal(drain.dead, 0);

  // Keywords: only accepted labels, as "$label:<label>"; existing keywords kept.
  const snap = server.snapshot(emailId);
  assert.deepEqual(snap.keywords, ['$label:career/interviews', '$label:needs-reply', '$seen']);

  // Mailboxes: existing Inbox kept (never exclusive), label mailboxes created under AI/.
  const interviewsMb = server.findMailboxByPath(['AI', 'Career', 'Interviews']);
  const needsReplyMb = server.findMailboxByPath(['AI', 'Needs Reply']);
  assert.ok(interviewsMb, 'AI/Career/Interviews mailbox should be created');
  assert.ok(needsReplyMb, 'AI/Needs Reply mailbox should be created');
  assert.ok(server.findMailboxByPath(['AI', 'Career']), 'parent mailbox should exist');
  assert.deepEqual(snap.mailboxIds, [inboxId, interviewsMb.id, needsReplyMb.id].sort());
  // Rejected labels must not create mailboxes.
  assert.equal(server.findMailboxByPath(['AI', 'Career', 'Offers']), null);
  assert.equal(server.findMailboxByPath(['AI', 'Urgent']), null);

  // Audit log row.
  const changes = ctx.store.listChangesByRun(runId);
  assert.equal(changes.length, 1);
  const c = changes[0];
  assert.equal(c.emailId, emailId);
  assert.equal(c.op, 'label');
  assert.equal(c.status, 'applied');
  assert.equal(c.runId, runId);
  assert.deepEqual(c.beforeKeywords, ['$seen']);
  assert.deepEqual(c.beforeMailboxIds, [inboxId]);
  assert.deepEqual(c.addedLabels, ['career/interviews', 'needs-reply']);
  assert.deepEqual(c.addedKeywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(c.addedMailboxIds, [interviewsMb.id, needsReplyMb.id]);
  assert.deepEqual(c.afterKeywords, ['$label:career/interviews', '$label:needs-reply', '$seen']);
  assert.deepEqual(c.afterMailboxIds, snap.mailboxIds);
  assert.equal(c.notes, null);
  assert.equal(c.reason.source, 'model');
  assert.deepEqual(c.reason.mailboxPaths, ['AI/Career/Interviews', 'AI/Needs Reply']);
  assert.deepEqual(c.reason.model, { provider: 'fake', model: 'fake-model', promptVersion: 'test-1' });
  const reasonLabels = c.reason.labels as { label: string; source: string; confidence: number; reason?: string }[];
  assert.deepEqual(reasonLabels, [
    { label: 'career/interviews', source: 'model', confidence: 0.9, reason: 'mentions interview' },
    { label: 'needs-reply', source: 'model', confidence: 0.85 },
  ]);
  const rejected = c.reason.rejected as { label: string; rejectReason: string }[];
  assert.deepEqual(
    rejected.map((r) => [r.label, r.rejectReason]),
    [
      ['career/offers', 'below-threshold'],
      ['urgent', 'below-threshold'],
      ['made-up-label', 'unknown-label'],
    ],
  );

  // Model output stored with model name, prompt version and confidence.
  const outputs = ctx.store.listModelOutputs(emailId);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].provider, 'fake');
  assert.equal(outputs[0].model, 'fake-model');
  assert.equal(outputs[0].promptVersion, 'test-1');
  assert.equal(outputs[0].runId, runId);
  assert.equal(outputs[0].contentHash, job.hash);
  assert.deepEqual(outputs[0].acceptedLabels, ['career/interviews', 'needs-reply']);
  assert.ok((outputs[0].rawOutput ?? '').includes('"career/interviews"'));
  assert.equal((outputs[0].rejectedLabels as unknown[]).length, 3);

  // Decision stored, job completed, mirror and mailbox cache updated.
  const decision = ctx.store.getDecision(emailId)!;
  assert.equal(decision.applied, true);
  assert.equal(decision.runId, runId);
  assert.equal(decision.contentHash, job.hash);
  assert.equal((decision.payload.apply as any).status, 'applied');
  assert.equal((decision.payload.apply as any).changeId, c.id);
  assert.equal(ctx.store.getJob(job.id)!.status, 'done');
  assert.equal(ctx.store.getJob(job.id)!.attempts, 1);
  const mirror = ctx.store.getMirror(emailId)!;
  assert.deepEqual(mirror.keywords, snap.keywords);
  assert.deepEqual(mirror.mailboxIds, snap.mailboxIds);
  assert.equal(mirror.contentHash, job.hash);
  const cachedNames = ctx.store.listMailboxes().map((m) => m.name).sort();
  assert.deepEqual(cachedNames, ['AI', 'Archive', 'Career', 'Inbox', 'Interviews', 'Needs Reply', 'Trash'].sort());
  assert.ok(config.labelIndex.defs.has('career/interviews'));
});

test('apply: deterministic rule wins over the model for the same label; model adds other labels', async (t) => {
  const env = await setupTestEnv({
    rules: [
      {
        id: 'github-ci',
        labels: ['development/ci-failures'],
        match: { from: { contains: 'notifications@github.test' }, subject: { contains: 'failed' } },
        note: 'CI failure notification',
      },
    ],
    fakeRules: [
      {
        when: { body: 'build failed' },
        labels: [
          { label: 'development/ci-failures', confidence: 0.9 },
          { label: 'fyi', confidence: 0.85 },
        ],
      },
    ],
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const emailId = server.addEmail({
    from: 'notifications@github.test',
    subject: 'CI run failed on main',
    text: 'The build failed on main.',
  });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  await enqueueEmailJob(ctx, runId, emailId);
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.applied, 1);

  const snap = server.snapshot(emailId);
  assert.deepEqual(snap.keywords, ['$label:development/ci-failures', '$label:fyi']);
  assert.ok(server.findMailboxByPath(['AI', 'Development', 'CI Failures']));
  assert.ok(server.findMailboxByPath(['AI', 'FYI']));

  const [change] = ctx.store.listChangesByRun(runId);
  assert.equal(change.reason.source, 'rule+model');
  assert.deepEqual(change.addedLabels, ['development/ci-failures', 'fyi']);
  assert.deepEqual(change.reason.labels, [
    { label: 'development/ci-failures', source: 'rule', confidence: 1, ruleId: 'github-ci', reason: 'CI failure notification' },
    { label: 'fyi', source: 'model', confidence: 0.85 },
  ]);
  const rejected = change.reason.rejected as { label: string; source: string; rejectReason: string; confidence: number }[];
  const overridden = rejected.find((r) => r.rejectReason === 'rule-overrides');
  assert.deepEqual(overridden, { label: 'development/ci-failures', confidence: 0.9, source: 'model', rejectReason: 'rule-overrides' });
});

test('apply: existing mailbox tree is reused (case-insensitive names) and not recreated', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const aiId = server.addMailbox('AI', null);
  const careerId = server.addMailbox('Career', aiId);
  const existingInterviewsId = server.addMailbox('interviews', careerId); // lower-case on purpose
  const beforeCount = server.mailboxes.size;

  const e1 = server.addEmail({ from: 'a@acme.test', subject: 'Interview one', text: 'An interview.' });
  const e2 = server.addEmail({ from: 'b@acme.test', subject: 'Interview two', text: 'Another interview.' });
  // Pre-label e2 with the keyword only (no mailbox): only the membership is added.
  server.setKeywords(e2, ['$label:career/interviews']);
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  await enqueueEmailJob(ctx, runId, e1);
  await enqueueEmailJob(ctx, runId, e2);
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.applied, 2);

  // No new mailboxes were created: the lower-case "interviews" folder was reused.
  assert.equal(server.mailboxes.size, beforeCount);
  assert.equal(server.findMailboxByPath(['AI', 'Career', 'Interviews']), null);
  assert.ok(server.mailboxChildren(careerId).some((m) => m.name === 'interviews'));
  assert.deepEqual(server.snapshot(e1).mailboxIds, [server.inboxId, existingInterviewsId].sort());
  assert.deepEqual(server.snapshot(e2).mailboxIds, [server.inboxId, existingInterviewsId].sort());
  // e2 already had the keyword, so only the mailbox membership was recorded as added.
  const rows = ctx.store.listChangesByRun(runId);
  const c2 = rows.find((r) => r.emailId === e2)!;
  assert.deepEqual(c2.addedKeywords, []);
  assert.deepEqual(c2.addedMailboxIds, [existingInterviewsId]);
  // e1 got both keyword and membership.
  const c1 = rows.find((r) => r.emailId === e1)!;
  assert.deepEqual(c1.addedKeywords, ['$label:career/interviews']);
  assert.deepEqual(c1.addedMailboxIds, [existingInterviewsId]);
  // pathOf resolves the reused mailbox path.
  assert.equal(await ctx.mailboxes.pathOf(existingInterviewsId), 'AI/Career/interviews');
});

test('apply: already-labeled and no-label emails make no server mutations', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const aiId = server.addMailbox('AI', null);
  const careerId = server.addMailbox('Career', aiId);
  const interviewsId = server.addMailbox('Interviews', careerId);
  const labeled = server.addEmail({
    from: 'a@acme.test',
    subject: 'Interview already labeled',
    text: 'An interview.',
    keywords: ['$seen', '$label:career/interviews'],
    mailboxIds: [server.inboxId, interviewsId],
  });
  const none = server.addEmail({ from: 'b@acme.test', subject: 'Hello there', text: 'Just saying hi.' });
  server.resetMutatingCalls();

  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  await enqueueEmailJob(ctx, runId, labeled);
  await enqueueEmailJob(ctx, runId, none);
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.processed, 2);
  assert.equal(drain.applied, 0);
  assert.equal(drain.unchanged, 2);
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.store.listChangesByRun(runId).length, 0);
  assert.equal((ctx.store.getDecision(labeled)!.payload.apply as any).status, 'already-labeled');
  assert.equal((ctx.store.getDecision(none)!.payload.apply as any).status, 'no-labels');
  assert.equal(ctx.store.listJobs({ emailId: labeled })[0].status, 'done');
  assert.equal(ctx.store.listJobs({ emailId: none })[0].status, 'done');
});

test('apply: invalid model output fails the job, retries with backoff and dead-letters; a new run revives it', async (t) => {
  const clock = fakeClock();
  const env = await setupTestEnv({
    mutate: (raw) => {
      raw.worker.maxAttempts = 2;
      raw.worker.retryBaseMs = 5;
      raw.worker.retryMaxMs = 20;
    },
    now: clock.now,
    sleep: clock.sleep,
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  const job = await enqueueEmailJob(ctx, runId, emailId);

  // Replace the provider's classify with one returning raw garbage.
  const badProvider = new FakeProvider({ rules: [], model: 'bad-model', rawResponse: 'this is not json' });
  ctx.provider = badProvider;

  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.processed, 2);
  assert.equal(drain.failed, 2);
  assert.equal(drain.dead, 1);
  assert.equal(drain.applied, 0);
  assert.equal(badProvider.requests.length, 2);
  assert.deepEqual(clock.sleeps, [5]);
  assert.equal(server.mutatingCalls, 0);

  const dead = ctx.store.getJob(job.id)!;
  assert.equal(dead.status, 'dead');
  assert.equal(dead.attempts, 2);
  assert.ok((dead.lastError ?? '').includes('invalid model output'));
  assert.equal(ctx.store.listChangesByRun(runId).length, 0);

  const decision = ctx.store.getDecision(emailId)!;
  assert.equal(decision.applied, false);
  assert.ok(String(decision.payload.error).includes('invalid model output'));
  assert.equal(decision.payload.apply, null);
  assert.equal((decision.payload.model as any).raw, 'this is not json');
  const badOutputs = ctx.store.listModelOutputs(emailId);
  assert.equal(badOutputs.length, 2);
  assert.equal(badOutputs[0].rawOutput, 'this is not json');
  assert.deepEqual(badOutputs[0].acceptedLabels, []);

  // A later run with a working provider revives the dead job (attempts reset).
  const goodProvider = new FakeProvider({
    rules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
    model: 'fake-model',
  });
  ctx.provider = goodProvider;
  const run2 = ctx.store.createRun({ kind: 'backfill', now: new Date(ctx.now()) });
  const again = await enqueueEmailJob(ctx, run2, emailId);
  assert.equal(again.id, job.id);
  assert.equal(again.revived, true);
  const drain2 = await drainJobs(ctx, { fallbackRunId: run2 });
  assert.equal(drain2.applied, 1);
  assert.equal(drain2.dead, 0);
  const revived = ctx.store.getJob(job.id)!;
  assert.equal(revived.status, 'done');
  assert.equal(revived.attempts, 1);
  assert.deepEqual(server.snapshot(emailId).keywords, ['$label:career/interviews']);
});

test('apply: a transient provider failure is retried after the backoff and then succeeds', async (t) => {
  const clock = fakeClock();
  const env = await setupTestEnv({
    mutate: (raw) => {
      raw.worker.maxAttempts = 3;
      raw.worker.retryBaseMs = 10;
      raw.worker.retryMaxMs = 50;
    },
    now: clock.now,
    sleep: clock.sleep,
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const failing = new FakeProvider({
    rules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
    model: 'fake-model',
    failTimes: 1,
  });
  ctx.provider = failing;
  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  const job = await enqueueEmailJob(ctx, runId, emailId);
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.processed, 2);
  assert.equal(drain.failed, 1);
  assert.equal(drain.applied, 1);
  assert.equal(drain.dead, 0);
  assert.deepEqual(clock.sleeps, [10]);
  assert.equal(failing.requests.length, 2);
  const done = ctx.store.getJob(job.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.attempts, 2);
  assert.deepEqual(server.snapshot(emailId).keywords, ['$label:career/interviews']);
});

test('apply: a stale classification (content changed between fetch and apply) changes nothing', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
  });
  t.after(() => env.dispose());
  const { server, ctx, config, provider } = env;

  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  const res = await ctx.mail.getEmails([emailId], { headers: ruleHeaderNames(config) });
  const email = res.emails[0];
  const decision = await classifyEmail(email, { config, provider, corrections: [], suppressedLabels: [] });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  server.resetMutatingCalls();
  const applied = await applyDecision(ctx, {
    emailId,
    decision,
    runId,
    contentHash: decision.contentHash,
    expectedBlobId: 'blob-something-else',
  });
  assert.equal(applied.status, 'stale');
  assert.equal(applied.changed, false);
  assert.deepEqual(applied.addedLabels, []);
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.store.listChangesByRun(runId).length, 0);
  assert.deepEqual(server.snapshot(emailId).keywords, []);
});

test('apply: a label the user removed from an email is never re-added and is left out of the prompt', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [
      { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.95 }, { label: 'fyi', confidence: 0.9 }] },
    ],
  });
  t.after(() => env.dispose());
  const { server, ctx, provider } = env;

  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  ctx.store.addSuppression(emailId, 'career/interviews', 'user-removed');
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  await enqueueEmailJob(ctx, runId, emailId);
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.applied, 1);

  const snap = server.snapshot(emailId);
  assert.deepEqual(snap.keywords, ['$label:fyi']);
  assert.ok(server.findMailboxByPath(['AI', 'FYI']));
  assert.equal(server.findMailboxByPath(['AI', 'Career', 'Interviews']), null);

  // The suppressed label was not offered to the model.
  assert.equal(provider.requests.length, 1);
  assert.ok(!provider.requests[0].allowedLabelIds.includes('career/interviews'));
  const userPrompt = provider.requests[0].messages[1].content;
  assert.ok(!userPrompt.includes('- career/interviews'));
  assert.ok(userPrompt.includes('- fyi'));

  const [change] = ctx.store.listChangesByRun(runId);
  assert.deepEqual(change.addedLabels, ['fyi']);
  const rejected = change.reason.rejected as { label: string; rejectReason: string }[];
  assert.deepEqual(rejected.map((r) => [r.label, r.rejectReason]), [['career/interviews', 'suppressed']]);
});

test('apply: with mirrorMailboxes disabled only keywords are added and no mailbox is created', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
    mutate: (raw) => {
      raw.apply = { mirrorMailboxes: false, mailboxRoot: 'AI' };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const beforeCount = server.mailboxes.size;
  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  await enqueueEmailJob(ctx, runId, emailId);
  server.resetMutatingCalls();
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.applied, 1);
  assert.equal(server.mutatingCalls, 1); // only the Email/set
  assert.equal(server.mailboxes.size, beforeCount);
  const snap = server.snapshot(emailId);
  assert.deepEqual(snap.keywords, ['$label:career/interviews']);
  assert.deepEqual(snap.mailboxIds, [server.inboxId]);
  const [change] = ctx.store.listChangesByRun(runId);
  assert.deepEqual(change.addedMailboxIds, []);
  assert.deepEqual(change.reason.mailboxPaths, []);
});

test('recovery: a job left running by a crash goes back to the queue and is processed', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const emailId = server.addEmail({ from: 'hr@acme.test', subject: 'Interview', text: 'An interview.' });
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });
  const job = await enqueueEmailJob(ctx, runId, emailId);
  const claimed = ctx.store.claimNextJob(ctx.now())!;
  assert.equal(claimed.id, job.id);
  assert.equal(claimed.status, 'running');

  assert.equal(ctx.store.recoverRunningJobs(ctx.now()), 1);
  const queued = ctx.store.getJob(job.id)!;
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempts, 1);
  assert.equal(queued.lastError, 'interrupted by restart');
  const drain = await drainJobs(ctx, { fallbackRunId: runId });
  assert.equal(drain.applied, 1);
  assert.equal(ctx.store.getJob(job.id)!.attempts, 2);
  assert.deepEqual(server.snapshot(emailId).keywords, ['$label:career/interviews']);
});

test('recovery: pending label changes are resolved observationally (applied / skipped / conflict / gone)', async (t) => {
  const env = await setupTestEnv({
    fakeRules: [{ when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9 }] }],
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const mbId = await ctx.mailboxes.ensurePath(['AI', 'Career', 'Interviews']);
  const inboxId = server.inboxId;
  const runId = ctx.store.createRun({ kind: 'sync', now: new Date(ctx.now()) });

  const pendingFor = (emailId: string): number =>
    ctx.store.insertPendingChange({
      runId,
      emailId,
      beforeKeywords: ['$seen'],
      beforeMailboxIds: [inboxId],
      afterKeywords: ['$seen', '$label:career/interviews'],
      afterMailboxIds: [inboxId, mbId],
      addedLabels: ['career/interviews'],
      addedKeywords: ['$label:career/interviews'],
      addedMailboxIds: [mbId],
      reason: { source: 'model', labels: [{ label: 'career/interviews', source: 'model', confidence: 0.9 }] },
      now: ctx.now(),
    });

  // 1) The patch did reach the server before the crash -> applied.
  const appliedEmail = server.addEmail({ from: 'a@acme.test', subject: 'Applied', text: 'x', keywords: ['$seen'] });
  const appliedRow = pendingFor(appliedEmail);
  server.setKeywords(appliedEmail, ['$seen', '$label:career/interviews']);
  server.setMailboxes(appliedEmail, [inboxId, mbId]);

  // 2) The patch never reached the server -> skipped.
  const skippedEmail = server.addEmail({ from: 'b@acme.test', subject: 'Skipped', text: 'x', keywords: ['$seen'] });
  const skippedRow = pendingFor(skippedEmail);

  // 3) Server state matches neither before nor after (keyword present, mailbox membership missing) -> conflict.
  const conflictEmail = server.addEmail({ from: 'c@acme.test', subject: 'Conflict', text: 'x', keywords: ['$seen'] });
  const conflictRow = pendingFor(conflictEmail);
  server.setKeywords(conflictEmail, ['$seen', '$label:career/interviews']);

  // 4) The email no longer exists -> failed.
  const goneRow = pendingFor('Mgone');

  server.resetMutatingCalls();
  const summary = await recoverPendingChanges(ctx);
  assert.deepEqual(summary, { applied: 1, skipped: 1, conflicts: 1, failed: 1 });
  assert.equal(server.mutatingCalls, 0, 'recovery must never patch the server');

  const a = ctx.store.getChange(appliedRow)!;
  assert.equal(a.status, 'applied');
  assert.equal(a.notes, 'recovered after restart');
  assert.ok(a.appliedAt !== null);
  assert.deepEqual(ctx.store.getMirror(appliedEmail)!.keywords, ['$label:career/interviews', '$seen']);

  const s = ctx.store.getChange(skippedRow)!;
  assert.equal(s.status, 'skipped');
  assert.ok((s.notes ?? '').includes('never applied'));
  assert.deepEqual(server.snapshot(skippedEmail).keywords, ['$seen']);

  const c = ctx.store.getChange(conflictRow)!;
  assert.equal(c.status, 'conflict');
  assert.ok((c.notes ?? '').includes('differs'));
  // Left untouched: the keyword is still there and the mailbox was not added.
  assert.deepEqual(server.snapshot(conflictEmail).keywords, ['$label:career/interviews', '$seen']);
  assert.deepEqual(server.snapshot(conflictEmail).mailboxIds, [inboxId]);

  const g = ctx.store.getChange(goneRow)!;
  assert.equal(g.status, 'failed');
  assert.equal(ctx.store.listPendingChanges().length, 0);
});

test('recovery: pending undo changes are resolved observationally and update the original change', async (t) => {
  const env = await setupTestEnv();
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const fyiId = await ctx.mailboxes.ensurePath(['AI', 'FYI']);
  const inboxId = server.inboxId;
  const origRun = ctx.store.createRun({ kind: 'backfill', now: new Date(ctx.now()) });
  const undoRun = ctx.store.createRun({ kind: 'undo', now: new Date(ctx.now()) });

  // Original applied change: added "$label:fyi" + AI/FYI mailbox.
  const makePair = (emailId: string): { origId: number } => {
    const origId = ctx.store.insertPendingChange({
      runId: origRun,
      emailId,
      beforeKeywords: ['$seen'],
      beforeMailboxIds: [inboxId],
      afterKeywords: ['$seen', '$label:fyi'],
      afterMailboxIds: [inboxId, fyiId],
      addedLabels: ['fyi'],
      addedKeywords: ['$label:fyi'],
      addedMailboxIds: [fyiId],
      reason: { source: 'model' },
      now: ctx.now(),
    });
    ctx.store.markChangeApplied(origId, { keywords: ['$seen', '$label:fyi'], mailboxIds: [inboxId, fyiId] }, null, ctx.now());
    return { origId };
  };
  const pendingUndoFor = (emailId: string, origId: number): number =>
    ctx.store.insertPendingChange({
      runId: undoRun,
      emailId,
      op: 'undo',
      beforeKeywords: ['$seen', '$label:fyi'],
      beforeMailboxIds: [inboxId, fyiId],
      afterKeywords: ['$seen'],
      afterMailboxIds: [inboxId],
      addedLabels: [],
      addedKeywords: ['$label:fyi'],
      addedMailboxIds: [fyiId],
      reason: { source: 'undo', undoOf: origRun, revertsChangeId: origId, removedLabels: ['fyi'], removedFrom: { keywords: ['$label:fyi'], mailboxIds: [fyiId] } },
      now: ctx.now(),
    });

  // 1) Undo already reached the server -> applied; original becomes undone; suppression recorded.
  const undoneEmail = server.addEmail({ from: 'a@acme.test', subject: 'Undo applied', text: 'x', keywords: ['$seen', '$label:fyi'], mailboxIds: [inboxId, fyiId] });
  const p1 = makePair(undoneEmail);
  const u1 = pendingUndoFor(undoneEmail, p1.origId);
  server.setKeywords(undoneEmail, ['$seen']);
  server.setMailboxes(undoneEmail, [inboxId]);

  // 2) Undo never reached the server -> skipped; original stays applied.
  const keptEmail = server.addEmail({ from: 'b@acme.test', subject: 'Undo skipped', text: 'x', keywords: ['$seen', '$label:fyi'], mailboxIds: [inboxId, fyiId] });
  const p2 = makePair(keptEmail);
  const u2 = pendingUndoFor(keptEmail, p2.origId);

  // 3) Undo partially applied (keyword gone, mailbox membership still there) -> conflict.
  const conflictEmail = server.addEmail({ from: 'c@acme.test', subject: 'Undo conflict', text: 'x', keywords: ['$seen', '$label:fyi'], mailboxIds: [inboxId, fyiId] });
  const p3 = makePair(conflictEmail);
  const u3 = pendingUndoFor(conflictEmail, p3.origId);
  server.setKeywords(conflictEmail, ['$seen']);

  server.resetMutatingCalls();
  const summary = await recoverPendingChanges(ctx);
  assert.deepEqual(summary, { applied: 1, skipped: 1, conflicts: 1, failed: 0 });
  assert.equal(server.mutatingCalls, 0);

  assert.equal(ctx.store.getChange(u1)!.status, 'applied');
  const orig1 = ctx.store.getChange(p1.origId)!;
  assert.equal(orig1.status, 'undone');
  assert.equal(orig1.undoneByRun, undoRun);
  assert.deepEqual(ctx.store.getSuppressions(undoneEmail), ['fyi']);
  assert.deepEqual(ctx.store.getMirror(undoneEmail)!.keywords, ['$seen']);

  assert.equal(ctx.store.getChange(u2)!.status, 'skipped');
  assert.equal(ctx.store.getChange(p2.origId)!.status, 'applied');

  assert.equal(ctx.store.getChange(u3)!.status, 'conflict');
  assert.equal(ctx.store.getChange(p3.origId)!.status, 'applied');
  // The conflicting email still has the mailbox membership and no keyword; recovery did not touch it.
  const snap3 = server.snapshot(conflictEmail);
  assert.deepEqual(snap3.keywords, ['$seen']);
  assert.deepEqual(snap3.mailboxIds, [inboxId, fyiId].sort());
});
