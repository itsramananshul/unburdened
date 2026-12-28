import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeProvider } from '../src/classify/fake.ts';
import { ProviderError, type ClassifierProvider, type ClassifyRequest } from '../src/classify/provider.ts';
import type { FakeRuleConfig } from '../src/config.ts';
import { runBackfill, type DryRunReport } from '../src/worker/backfill.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import { setupTestEnv } from './helpers/worker-env.ts';

const RULES: FakeRuleConfig[] = [
  { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.9, reason: 'mentions interview' }] },
  { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.88 }] },
  { when: { body: 'build failed' }, labels: [{ label: 'development/ci-failures', confidence: 0.9 }] },
  { when: { body: 'newsletter' }, labels: [{ label: 'newsletters', confidence: 0.85 }] },
  { when: { body: 'receipt' }, labels: [{ label: 'finance/receipts', confidence: 0.9 }] },
  { when: { body: 'no action' }, labels: [{ label: 'fyi', confidence: 0.8 }] },
  { when: { body: 'spammy promotion' }, labels: [{ label: 'promotions', confidence: 0.99 }] },
];

const sorted = (a: string[]): string[] => [...a].sort();

test('backfill --dry-run classifies, stores model output and writes a report without touching the server', async (t) => {
  const env = await setupTestEnv({
    fakeRules: RULES,
    rules: [
      {
        id: 'github-ci',
        labels: ['development/ci-failures'],
        match: { from: { contains: 'notifications@github.test' }, subject: { contains: 'failed' } },
        note: 'CI failure notification',
      },
    ],
    mutate: (raw) => {
      raw.backfill.sampleSize = 2; // force sample truncation
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const interviews = [
    server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: 'We would like to schedule an interview.' }),
    server.addEmail({ from: 'recruiter@acme.test', subject: 'Interview follow-up', text: 'Thanks for the interview.' }),
    server.addEmail({ from: 'talent@acme.test', subject: 'Interview panel', text: 'Interview panel details.' }),
    server.addEmail({ from: 'recruiter@other.test', subject: 'Interview', text: 'An interview request.' }),
  ];
  const newsletters = [
    server.addEmail({ from: 'digest@news.test', subject: 'Weekly digest', text: 'Your newsletter is here.' }),
    server.addEmail({ from: 'digest@news.test', subject: 'Monthly digest', text: 'Another newsletter.' }),
  ];
  const ci = server.addEmail({ from: 'notifications@github.test', subject: 'Build failed on main', text: 'Pipeline 42 failed.' });
  const receipt = server.addEmail({ from: 'billing@shop.test', subject: 'Your receipt', text: 'Receipt for order 1.' });
  const noLabels = server.addEmail({ from: 'friend@personal.test', subject: 'Hi', text: 'Just saying hi.' });
  const promo = server.addEmail({ from: 'deals@spam.test', subject: 'Big sale', text: 'A spammy promotion.' });
  // Already carries both the keyword and the matching mailbox membership.
  const folder = server.addMailbox('Newsletters', server.addMailbox('AI', null));
  const already = server.addEmail({ from: 'digest@news.test', subject: 'Old digest', text: 'Your newsletter archive.', mailboxIds: [server.inboxId, folder], keywords: ['$label:newsletters'] });
  const all = [...interviews, ...newsletters, ci, receipt, noLabels, promo, already];
  const before = new Map(all.map((id) => [id, server.snapshot(id)]));
  server.resetMutatingCalls();

  const res = await runBackfill(ctx, { dryRun: true });
  assert.equal(res.status, 'done');
  assert.equal(res.summary.dryRun, true);
  assert.ok(res.reportPath);
  assert.ok(res.report);
  const report: DryRunReport = res.report;

  // Counts.
  assert.equal(report.runId, res.runId);
  assert.equal(report.dryRun, true);
  assert.equal(report.totalMatched, 11);
  assert.equal(report.emailsScanned, 11);
  assert.equal(report.alreadyClassified, 0);
  assert.equal(report.pendingJobs, 0);
  assert.equal(report.wouldChange, 8);
  assert.equal(report.alreadyLabeled, 1);
  assert.equal(report.noLabels, 2); // noLabels email + unknown label email
  assert.equal(report.errors, 0);
  assert.deepEqual(report.labelCounts, {
    'career/interviews': 4,
    'development/ci-failures': 1,
    newsletters: 2,
    'finance/receipts': 1,
  });
  assert.equal(report.plannedChanges.length, 8);
  assert.equal(report.since, null);
  assert.equal(report.limit, null);

  // Sample list is truncated at sampleSize. Emails are scanned newest first, so the two
  // newest interviews make the sample and the third one is only counted.
  assert.equal(report.samples['career/interviews'].length, 2);
  assert.deepEqual(report.samples['career/interviews'].map((s) => s.emailId), [interviews[3], interviews[2]]);
  assert.equal(report.samples['career/interviews'][0].mailboxPaths[0], 'AI/Career/Interviews');
  assert.equal(report.samples['career/interviews'][0].from, 'recruiter@other.test');
  assert.equal(report.samples['career/interviews'][0].subject, 'Interview');
  assert.equal(report.samples.newsletters.length, 2);
  assert.equal(report.samples['development/ci-failures'].length, 1);
  assert.equal(report.samples['development/ci-failures'][0].emailId, ci);

  // Planned changes: a rule-sourced label and a model-sourced label.
  const ciPlan = report.plannedChanges.find((p) => p.emailId === ci)!;
  assert.deepEqual(ciPlan.addLabels, [
    { label: 'development/ci-failures', source: 'rule', confidence: 1, ruleId: 'github-ci', reason: 'CI failure notification' },
  ]);
  assert.deepEqual(ciPlan.addKeywords, ['$label:development/ci-failures']);
  assert.deepEqual(ciPlan.addMailboxPaths, ['AI/Development/CI Failures']);
  const interviewPlan = report.plannedChanges.find((p) => p.emailId === interviews[0])!;
  assert.deepEqual(interviewPlan.addLabels, [{ label: 'career/interviews', source: 'model', confidence: 0.9, reason: 'mentions interview' }]);
  assert.deepEqual(interviewPlan.addKeywords, ['$label:career/interviews']);
  assert.deepEqual(interviewPlan.addMailboxPaths, ['AI/Career/Interviews']);
  const receiptPlan = report.plannedChanges.find((p) => p.emailId === receipt)!;
  assert.deepEqual(receiptPlan.addMailboxPaths, ['AI/Finance/Receipts']);
  assert.ok(!report.plannedChanges.some((p) => p.emailId === already || p.emailId === noLabels || p.emailId === promo));

  // Report file on disk matches the returned report.
  const onDisk = JSON.parse(readFileSync(res.reportPath!, 'utf8')) as DryRunReport;
  assert.deepEqual(onDisk, report);

  // Nothing changed on the server and no jobs / audit rows / decisions / mirror were created.
  assert.equal(server.mutatingCalls, 0);
  for (const [id, snap] of before) assert.deepEqual(server.snapshot(id), snap);
  assert.equal(server.mailboxes.size, 5);
  assert.equal(ctx.store.listJobs().length, 0);
  assert.equal(ctx.store.listPendingChanges().length, 0);
  assert.equal(ctx.store.listChangesByRun(res.runId).length, 0);
  assert.equal(ctx.store.listMirrors().length, 0);
  assert.equal(ctx.store.getDecision(all[0]), null);
  assert.equal(ctx.store.listMailboxes().length, 0); // local mailbox cache not even refreshed

  // The model was called for every scanned email and every output is recorded with the run id.
  assert.equal(ctx.provider.requests.length, 11);
  const outputs = ctx.store.listModelOutputs(interviews[0]);
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].model, 'fake-model');
  assert.equal(outputs[0].provider, 'fake');
  assert.equal(outputs[0].promptVersion, 'test-1');
  assert.equal(outputs[0].runId, res.runId);
  assert.deepEqual(outputs[0].acceptedLabels, ['career/interviews']);
  assert.deepEqual(outputs[0].rejectedLabels, []);
  const promoOut = ctx.store.listModelOutputs(promo)[0];
  assert.deepEqual(promoOut.acceptedLabels, []);
  assert.deepEqual(promoOut.rejectedLabels, [{ label: 'promotions', confidence: 0.99, source: 'model', rejectReason: 'unknown-label' }]);

  // Run row is recorded as a dry run with the report path.
  const run = ctx.store.getRun(res.runId)!;
  assert.equal(run.kind, 'backfill');
  assert.equal(run.dryRun, true);
  assert.equal(run.status, 'done');
  assert.equal(run.reportPath, res.reportPath);
  assert.equal(run.summary?.wouldChange, 8);

  // A second dry run gets its own run id and report file.
  const res2 = await runBackfill(ctx, { dryRun: true });
  assert.notEqual(res2.runId, res.runId);
  assert.notEqual(res2.reportPath, res.reportPath);
  assert.equal(res2.report!.wouldChange, 8);
  assert.equal(server.mutatingCalls, 0);
});

test('backfill --since and --limit narrow the selection; invalid values fail before a run is created', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const e1 = server.addEmail({ from: 'a@acme.test', subject: 'Interview 1', text: 'An interview.', receivedAt: '2026-01-01T00:00:00.000Z' });
  const e2 = server.addEmail({ from: 'a@acme.test', subject: 'Interview 2', text: 'An interview.', receivedAt: '2026-01-05T00:00:00.000Z' });
  const e3 = server.addEmail({ from: 'a@acme.test', subject: 'Interview 3', text: 'An interview.', receivedAt: '2026-01-10T00:00:00.000Z' });
  const e4 = server.addEmail({ from: 'a@acme.test', subject: 'Interview 4', text: 'An interview.', receivedAt: '2026-01-15T00:00:00.000Z' });
  const e5 = server.addEmail({ from: 'a@acme.test', subject: 'Interview 5', text: 'An interview.', receivedAt: '2026-01-20T00:00:00.000Z' });

  const since = await runBackfill(ctx, { dryRun: true, since: '2026-01-08' });
  assert.equal(since.status, 'done');
  assert.equal(since.summary.since, '2026-01-08T00:00:00.000Z');
  assert.equal(since.report!.totalMatched, 3);
  assert.deepEqual(since.report!.plannedChanges.map((p) => p.emailId), [e5, e4, e3]);

  const limited = await runBackfill(ctx, { dryRun: true, since: '2026-01-08T00:00:00.000Z', limit: 2 });
  assert.equal(limited.report!.totalMatched, 2);
  assert.equal(limited.report!.limit, 2);
  assert.deepEqual(limited.report!.plannedChanges.map((p) => p.emailId), [e5, e4]);

  const all = await runBackfill(ctx, { dryRun: true });
  assert.equal(all.report!.totalMatched, 5);
  assert.deepEqual(sorted(all.report!.plannedChanges.map((p) => p.emailId)), sorted([e1, e2, e3, e4, e5]));

  const runsBefore = ctx.store.listRuns(1000).length;
  await assert.rejects(() => runBackfill(ctx, { dryRun: true, since: 'not-a-date' }), /--since is not a valid date/);
  await assert.rejects(() => runBackfill(ctx, { dryRun: true, limit: 0 }), /--limit must be a positive integer/);
  await assert.rejects(() => runBackfill(ctx, { dryRun: true, limit: 1.5 }), /--limit must be a positive integer/);
  assert.equal(ctx.store.listRuns(1000).length, runsBefore);
  assert.equal(server.mutatingCalls, 0);
});

test('real backfill labels mail, records audit rows, and a second run skips already-classified mail', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview invitation', text: 'We would like to schedule an interview. Please reply with times.', keywords: ['$flagged'] });
  const e2 = server.addEmail({ from: 'ci@other.test', subject: 'Red pipeline', text: 'The build failed in CI.' });
  const e3 = server.addEmail({ from: 'friend@personal.test', subject: 'Hi', text: 'Just saying hi.' });
  const before = new Map([e1, e2, e3].map((id) => [id, server.snapshot(id)]));

  const res = await runBackfill(ctx, { dryRun: false });
  assert.equal(res.status, 'done');
  assert.equal(res.reportPath, null);
  assert.equal(res.report, null);
  const s = res.summary;
  assert.equal(s.dryRun, false);
  assert.equal(s.totalMatched, 3);
  assert.equal(s.emailsScanned, 3);
  assert.equal(s.enqueued, 3);
  assert.equal(s.alreadyClassified, 0);
  assert.equal(s.changesApplied, 2);
  assert.equal(s.emailsChanged, 2);
  assert.equal(s.failedChanges, 0);
  assert.equal(s.deadJobs, 0);
  assert.equal(s.remainingQueued, 0);
  assert.deepEqual(s.labelCounts, { 'career/interviews': 1, 'needs-reply': 1, 'development/ci-failures': 1 });
  assert.equal(s.drain?.processed, 3);
  assert.equal(s.drain?.applied, 2);
  assert.equal(s.drain?.unchanged, 1);

  // Server state: our keywords and mailboxes added, everything existing kept, Inbox kept.
  const s1 = server.snapshot(e1);
  assert.deepEqual(s1.keywords, ['$flagged', '$label:career/interviews', '$label:needs-reply']);
  const mbInterviews = server.findMailboxByPath(['AI', 'Career', 'Interviews'])!;
  const mbNeeds = server.findMailboxByPath(['AI', 'Needs Reply'])!;
  assert.ok(mbInterviews && mbNeeds);
  assert.deepEqual(s1.mailboxIds, sorted([server.inboxId, mbInterviews.id, mbNeeds.id]));
  const s2 = server.snapshot(e2);
  assert.deepEqual(s2.keywords, ['$label:development/ci-failures']);
  const mbCi = server.findMailboxByPath(['AI', 'Development', 'CI Failures'])!;
  assert.ok(mbCi);
  assert.deepEqual(s2.mailboxIds, sorted([server.inboxId, mbCi.id]));
  // Unrelated email untouched.
  assert.deepEqual(server.snapshot(e3), before.get(e3));

  // Audit rows record before/after and the reason.
  const changes = ctx.store.listChangesByRun(res.runId);
  assert.equal(changes.length, 2);
  assert.ok(changes.every((c) => c.op === 'label' && c.status === 'applied' && c.runId === res.runId));
  const c1 = changes.find((c) => c.emailId === e1)!;
  assert.deepEqual(sorted(c1.beforeKeywords), ['$flagged']);
  assert.deepEqual(sorted(c1.beforeMailboxIds), [server.inboxId]);
  assert.deepEqual(sorted(c1.afterKeywords), sorted(s1.keywords));
  assert.deepEqual(sorted(c1.afterMailboxIds), s1.mailboxIds);
  assert.deepEqual(sorted(c1.addedKeywords), ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(sorted(c1.addedMailboxIds), sorted([mbInterviews.id, mbNeeds.id]));
  assert.deepEqual(sorted(c1.addedLabels), ['career/interviews', 'needs-reply']);
  assert.deepEqual(c1.reason.mailboxPaths, ['AI/Career/Interviews', 'AI/Needs Reply']);
  assert.equal((c1.reason.labels as any[]).length, 2);
  assert.equal((c1.reason.labels as any[]).every((l) => l.source === 'model'), true);
  const c2 = changes.find((c) => c.emailId === e2)!;
  assert.deepEqual(c2.addedLabels, ['development/ci-failures']);
  assert.deepEqual(c2.reason.mailboxPaths, ['AI/Development/CI Failures']);

  // Mirrors and jobs.
  for (const id of [e1, e2, e3]) {
    const m = ctx.store.getMirror(id)!;
    assert.ok(m.contentHash.length > 0);
    assert.deepEqual(sorted(m.keywords), server.snapshot(id).keywords);
  }
  const jobs = ctx.store.listJobs();
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every((j) => j.status === 'done' && j.runId === res.runId && j.attempts === 1));
  const run = ctx.store.getRun(res.runId)!;
  assert.equal(run.kind, 'backfill');
  assert.equal(run.dryRun, false);
  assert.equal(run.status, 'done');
  assert.equal(run.reportPath, null);

  // Second run: every email is already classified by content hash, so nothing happens.
  server.resetMutatingCalls();
  const requestsBefore = ctx.provider.requests.length;
  const res2 = await runBackfill(ctx, { dryRun: false });
  assert.notEqual(res2.runId, res.runId);
  assert.equal(res2.status, 'done');
  assert.equal(res2.summary.alreadyClassified, 3);
  assert.equal(res2.summary.enqueued, 0);
  assert.equal(res2.summary.changesApplied, 0);
  assert.equal(res2.summary.emailsChanged, 0);
  assert.deepEqual(res2.summary.labelCounts, {});
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.provider.requests.length, requestsBefore);
  assert.equal(ctx.store.listChangesByRun(res2.runId).length, 0);
  assert.deepEqual(server.snapshot(e1), s1);
});

test('real backfill drains in batches, reports dead jobs, and a re-run revives and finishes them', async (t) => {
  const env = await setupTestEnv({
    fakeRules: RULES,
    mutate: (raw) => {
      raw.backfill.batchSize = 2;
      raw.worker.maxAttempts = 2;
      raw.worker.retryBaseMs = 5;
      raw.worker.retryMaxMs = 10;
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const fake = new FakeProvider({ rules: RULES, model: 'fake-model' });
  const flaky: ClassifierProvider = {
    name: 'fake',
    model: 'fake-model',
    classify(req: ClassifyRequest) {
      if (req.email.subject.includes('BROKEN')) return Promise.reject(new ProviderError('model down'));
      return fake.classify(req);
    },
  };
  ctx.provider = flaky;

  const emails = [
    server.addEmail({ from: 'a@acme.test', subject: 'Interview 1', text: 'An interview.' }),
    server.addEmail({ from: 'a@acme.test', subject: 'Interview 2', text: 'An interview.' }),
    server.addEmail({ from: 'a@acme.test', subject: 'BROKEN interview', text: 'An interview.' }),
    server.addEmail({ from: 'a@acme.test', subject: 'Interview 4', text: 'An interview.' }),
    server.addEmail({ from: 'a@acme.test', subject: 'Interview 5', text: 'An interview.' }),
  ];

  const res = await runBackfill(ctx, { dryRun: false });
  assert.equal(res.status, 'completed_with_errors');
  assert.equal(res.summary.enqueued, 5);
  assert.equal(res.summary.changesApplied, 4);
  assert.equal(res.summary.emailsChanged, 4);
  assert.equal(res.summary.deadJobs, 1);
  assert.equal(res.summary.failedChanges, 0);
  assert.equal(res.summary.remainingQueued, 0);
  assert.equal(res.summary.drain?.dead, 1);
  assert.equal(res.summary.drain?.failed, 2); // maxAttempts = 2
  assert.equal(res.summary.drain?.processed, 6);
  assert.equal(res.summary.drain?.applied, 4);
  const broken = emails[2];
  assert.deepEqual(server.snapshot(broken).keywords, []);
  const deadJob = ctx.store.listJobs({ emailId: broken })[0];
  assert.equal(deadJob.status, 'dead');
  assert.equal(deadJob.attempts, 2);
  assert.equal(deadJob.runId, res.runId);
  assert.match(deadJob.lastError ?? '', /model down/);

  // The model is healthy again: the next run revives the dead job and finishes it.
  ctx.provider = fake;
  const res2 = await runBackfill(ctx, { dryRun: false });
  assert.equal(res2.status, 'done');
  assert.equal(res2.summary.alreadyClassified, 4);
  assert.equal(res2.summary.enqueued, 1);
  assert.equal(res2.summary.changesApplied, 1);
  assert.equal(res2.summary.emailsChanged, 1);
  assert.equal(res2.summary.deadJobs, 0);
  assert.deepEqual(res2.summary.labelCounts, { 'career/interviews': 1 });
  assert.deepEqual(server.snapshot(broken).keywords, ['$label:career/interviews']);
  const revived = ctx.store.getJob(deadJob.id)!;
  assert.equal(revived.status, 'done');
  assert.equal(revived.attempts, 1);
  assert.equal(revived.runId, res2.runId);
  // The change is audited under the new run, not the old one.
  assert.equal(ctx.store.listChangesByRun(res.runId).length, 4);
  assert.equal(ctx.store.listChangesByRun(res2.runId).length, 1);
});

test('undo restores the exact previous state, keeps mailboxes, and records undo rows and suppressions', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const important = server.addMailbox('Important', null);
  const e1 = server.addEmail({
    from: 'talent@acme.test',
    subject: 'Interview invitation',
    text: 'We would like to schedule an interview. Please reply.',
    keywords: ['$flagged'],
    mailboxIds: [server.inboxId, important],
  });
  const e2 = server.addEmail({ from: 'ci@other.test', subject: 'Red pipeline', text: 'The build failed in CI.', keywords: ['$seen'] });
  const e3 = server.addEmail({ from: 'friend@personal.test', subject: 'Hi', text: 'Just saying hi.' });
  const before = new Map([e1, e2, e3].map((id) => [id, server.snapshot(id)]));

  const res = await runBackfill(ctx, { dryRun: false });
  assert.equal(res.summary.changesApplied, 2);
  const afterBackfill = new Map([e1, e2, e3].map((id) => [id, server.snapshot(id)]));
  assert.notDeepEqual(afterBackfill.get(e1), before.get(e1));
  assert.notDeepEqual(afterBackfill.get(e2), before.get(e2));
  const labelChanges = ctx.store.listChangesByRun(res.runId);

  const undo = await undoRun(ctx, res.runId);
  assert.notEqual(undo.runId, res.runId);
  assert.equal(undo.undoOf, res.runId);
  assert.equal(undo.status, 'done');
  assert.equal(undo.restored, 2);
  assert.equal(undo.alreadyUndone, 0);
  assert.deepEqual(undo.skipped, []);
  assert.deepEqual(undo.failed, []);

  // Exact previous state on every email.
  for (const id of [e1, e2, e3]) assert.deepEqual(server.snapshot(id), before.get(id));
  // Mailboxes created by the run still exist.
  assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']));
  assert.ok(server.findMailboxByPath(['AI', 'Needs Reply']));
  assert.ok(server.findMailboxByPath(['AI', 'Development', 'CI Failures']));
  // The user's own mailbox is still there.
  assert.ok(server.mailboxes.has(important));

  // Audit: original changes marked undone, undo rows describe what was removed.
  for (const c of labelChanges) {
    const row = ctx.store.getChange(c.id)!;
    assert.equal(row.status, 'undone');
    assert.equal(row.undoneByRun, undo.runId);
  }
  const undoRows = ctx.store.listChangesByRun(undo.runId);
  assert.equal(undoRows.length, 2);
  for (const row of undoRows) {
    assert.equal(row.op, 'undo');
    assert.equal(row.status, 'applied');
    assert.equal(row.reason.source, 'undo');
    assert.equal(row.reason.undoOf, res.runId);
    assert.equal(row.addedLabels.length, 0);
    const original = labelChanges.find((c) => c.emailId === row.emailId)!;
    assert.equal(row.reason.revertsChangeId, original.id);
    assert.deepEqual(sorted(row.addedKeywords), sorted(original.addedKeywords));
    assert.deepEqual(sorted(row.addedMailboxIds), sorted(original.addedMailboxIds));
    assert.deepEqual(sorted(row.reason.removedLabels as string[]), sorted(original.addedLabels));
    assert.deepEqual(sorted(row.beforeKeywords), sorted(afterBackfill.get(row.emailId)!.keywords));
    assert.deepEqual(sorted(row.afterKeywords), sorted(before.get(row.emailId)!.keywords));
    assert.deepEqual(sorted(row.afterMailboxIds), sorted(before.get(row.emailId)!.mailboxIds));
  }
  const undo1 = undoRows.find((r) => r.emailId === e1)!;
  assert.deepEqual(sorted(undo1.afterKeywords), ['$flagged']);
  assert.deepEqual(sorted(undo1.reason.removedLabels as string[]), ['career/interviews', 'needs-reply']);

  // Undone labels are suppressed for those emails so a later sync does not put them back.
  assert.deepEqual(sorted(ctx.store.getSuppressions(e1)), ['career/interviews', 'needs-reply']);
  assert.deepEqual(ctx.store.getSuppressions(e2), ['development/ci-failures']);
  assert.deepEqual(ctx.store.getSuppressions(e3), []);
  // Mirror reflects the restored state.
  assert.deepEqual(sorted(ctx.store.getMirror(e1)!.keywords), ['$flagged']);
  assert.deepEqual(sorted(ctx.store.getMirror(e2)!.keywords), ['$seen']);

  const run = ctx.store.getRun(undo.runId)!;
  assert.equal(run.kind, 'undo');
  assert.equal(run.status, 'done');
  assert.equal(run.params.undoOf, res.runId);
  assert.equal(run.summary?.restored, 2);

  // Error cases.
  await assert.rejects(() => undoRun(ctx, res.runId), /already been undone/);
  await assert.rejects(() => undoRun(ctx, undo.runId), /is an undo run/);
  await assert.rejects(() => undoRun(ctx, 999_999), /not found/);
  const dry = await runBackfill(ctx, { dryRun: true });
  await assert.rejects(() => undoRun(ctx, dry.runId), /dry run/);
  const emptyRun = ctx.store.createRun({ kind: 'backfill', now: new Date(ctx.now()) });
  await assert.rejects(() => undoRun(ctx, emptyRun), /no applied label changes/);
});

test('undo skips emails the user changed since the run, including unrelated edits, and never deletes mailboxes', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;

  const important = server.addMailbox('Important', null);
  const e1 = server.addEmail({ from: 'talent@acme.test', subject: 'Interview cancelled', text: 'We would like to schedule an interview. Please reply.' });
  const e2 = server.addEmail({ from: 'ci@other.test', subject: 'Red pipeline', text: 'The build failed in CI.' });
  const e3 = server.addEmail({ from: 'friend@personal.test', subject: 'Hi', text: 'Just saying hi.' });
  const e4 = server.addEmail({ from: 'recruiter@acme.test', subject: 'Interview', text: 'An interview.' });
  const e5 = server.addEmail({ from: 'talent@other.test', subject: 'Interview invite', text: 'An interview.' });

  const e6 = server.addEmail({ from: 'team@example.test', subject: 'Digest', text: 'Newsletter' });
  const e7 = server.addEmail({ from: 'team@example.test', subject: 'Invoice', text: 'Receipt' });

  const res = await runBackfill(ctx, { dryRun: false });
  assert.equal(res.status, 'done');
  const applied = ctx.store.listChangesByRun(res.runId);
  const appliedIds = applied.map((c) => c.emailId);
  assert.deepEqual(sorted(appliedIds), sorted([e1, e2, e4, e5, e6, e7]));
  assert.deepEqual(server.snapshot(e3).keywords, []);

  const mbInterviews = server.findMailboxByPath(['AI', 'Career', 'Interviews'])!.id;
  const mbNeeds = server.findMailboxByPath(['AI', 'Needs Reply'])!.id;
  const mbCi = server.findMailboxByPath(['AI', 'Development', 'CI Failures'])!.id;

  // e1: the user removes one of our keywords but leaves the other.
  server.setKeywords(e1, ['$label:needs-reply']);
  // e2: the user removes the email from the AI folder but leaves the keyword.
  server.setMailboxes(e2, [server.inboxId]);
  // e3: not touched by the run.
  // e4: the user deletes the email.
  server.removeEmail(e4);
  // e5: the user adds their own keyword and files the email in their own folder.
  server.setKeywords(e5, ['$label:career/interviews', '$starred']);
  server.setMailboxes(e5, [server.inboxId, important, mbInterviews]);

  // Either kind of edit by itself must also prevent undo.
  server.setKeywords(e6, [...server.snapshot(e6).keywords, '$seen']);
  server.setMailboxes(e7, [...server.snapshot(e7).mailboxIds, important]);
  const e6AfterUser = server.snapshot(e6);
  const e7AfterUser = server.snapshot(e7);
  server.resetMutatingCalls();
  const e1AfterUser = server.snapshot(e1);
  const e2AfterUser = server.snapshot(e2);
  const e5AfterUser = server.snapshot(e5);
  const e3Before = server.snapshot(e3);
  const e1LabelChange = applied.find((c) => c.emailId === e1)!;
  const e2LabelChange = applied.find((c) => c.emailId === e2)!;
  const e4LabelChange = applied.find((c) => c.emailId === e4)!;
  const e5LabelChange = applied.find((c) => c.emailId === e5)!;

  const undo = await undoRun(ctx, res.runId);
  assert.equal(undo.status, 'done');
  assert.equal(undo.restored, 0);
  assert.equal(undo.failed.length, 0);
  assert.equal(undo.skipped.length, 6);
  const skip1 = undo.skipped.find((s) => s.emailId === e1)!;
  assert.equal(skip1.reason, 'changed-since');
  assert.match(skip1.detail ?? '', /\$label:career\/interviews/);
  const skip2 = undo.skipped.find((s) => s.emailId === e2)!;
  assert.equal(skip2.reason, 'changed-since');
  assert.match(skip2.detail ?? '', new RegExp(mbCi));
  const skip4 = undo.skipped.find((s) => s.emailId === e4)!;
  assert.equal(skip4.reason, 'email-gone');

  // Skipped emails are left exactly as the user left them.
  assert.deepEqual(server.snapshot(e1), e1AfterUser);
  assert.deepEqual(server.snapshot(e2), e2AfterUser);
  assert.deepEqual(server.snapshot(e3), e3Before);
  assert.deepEqual(server.snapshot(e5), e5AfterUser);
  assert.deepEqual(server.snapshot(e6), e6AfterUser);
  assert.deepEqual(server.snapshot(e7), e7AfterUser);
  assert.equal(server.mutatingCalls, 0);
  // No mailbox was deleted.
  for (const mb of [mbInterviews, mbNeeds, mbCi, important]) assert.ok(server.mailboxes.has(mb), `mailbox ${mb} still exists`);

  // Audit statuses: skipped changes remain applied, no suppressions for skipped emails.
  assert.equal(ctx.store.getChange(e5LabelChange.id)!.status, 'applied');
  assert.equal(ctx.store.getChange(e4LabelChange.id)!.status, 'applied');
  assert.equal(ctx.store.getChange(e1LabelChange.id)!.status, 'applied');
  assert.equal(ctx.store.getChange(e2LabelChange.id)!.status, 'applied');
  assert.deepEqual(ctx.store.getSuppressions(e5), []);
  assert.deepEqual(ctx.store.getSuppressions(e1), []);
  assert.deepEqual(ctx.store.getSuppressions(e2), []);
  assert.deepEqual(ctx.store.listChangesByRun(undo.runId), []);
});

test('first sync records manual edits made after backfill exactly once', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const id = server.addEmail({ from: 'team@example.test', subject: 'Update', text: 'Newsletter' });
  await runBackfill(ctx, { dryRun: false });
  server.setKeywords(id, ['$label:fyi']);
  const engine = new SyncEngine(ctx);
  assert.equal((await engine.runCycle()).corrections, 2);
  assert.equal((await engine.runCycle()).corrections, 0);
  assert.deepEqual(ctx.store.getSuppressions(id), ['newsletters']);
  assert.deepEqual(ctx.store.correctionsForEmail(id).map(c => [c.action, c.label]).sort(),
    [['added', 'fyi'], ['removed', 'newsletters']]);
});

test('repeat backfill respects unsynced corrections even when content changes', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const engine = new SyncEngine(ctx);
  await engine.runCycle();
  const id = server.addEmail({ from: 'team@example.test', subject: 'Update', text: 'Newsletter' });
  await engine.runCycle();
  server.setKeywords(id, []);
  server.replaceEmailContent(id, { text: 'Newsletter revised' });
  server.resetMutatingCalls();
  const preview = await runBackfill(ctx, { dryRun: true });
  assert.equal(preview.report?.wouldChange, 0);
  assert.deepEqual(ctx.store.correctionsForEmail(id), []);
  const real = await runBackfill(ctx, { dryRun: false });
  assert.equal(real.summary.changesApplied, 0);
  assert.deepEqual(ctx.store.getSuppressions(id), ['newsletters']);
  assert.equal(server.mutatingCalls, 0);
  assert.equal((await engine.runCycle()).corrections, 0);
  assert.equal(ctx.store.correctionsForEmail(id).length, 1);
});

test('dry run and real backfill agree on missing keywords and folder memberships', async (t) => {
  const env = await setupTestEnv({ fakeRules: RULES });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const root = server.addMailbox('AI', null);
  const folder = server.addMailbox('Newsletters', root);
  const mail = { from: 'team@example.test', subject: 'Digest', text: 'Newsletter' };
  const keyword = '$label:newsletters';
  const hasTag = server.addEmail({ ...mail, keywords: [keyword] });
  const hasFolder = server.addEmail({ ...mail, mailboxIds: [server.inboxId, folder] });
  server.resetMutatingCalls();
  const dry = await runBackfill(ctx, { dryRun: true });
  const plan = new Map(dry.report!.plannedChanges.map(p => [p.emailId, p]));
  assert.equal(server.mutatingCalls, 0);
  assert.deepEqual(ctx.store.listMailboxes(), []);
  assert.deepEqual(plan.get(hasTag)?.addKeywords, []);
  assert.deepEqual(plan.get(hasTag)?.addMailboxPaths, ['AI/Newsletters']);
  assert.deepEqual(plan.get(hasFolder)?.addKeywords, [keyword]);
  assert.deepEqual(plan.get(hasFolder)?.addMailboxPaths, []);
  const real = await runBackfill(ctx, { dryRun: false });
  assert.equal(real.summary.changesApplied, 2);
  assert.deepEqual(real.summary.labelCounts, dry.report!.labelCounts);
  for (const row of ctx.store.listChangesByRun(real.runId)) {
    assert.deepEqual(row.addedKeywords, plan.get(row.emailId)?.addKeywords);
    assert.deepEqual(row.addedMailboxIds, row.emailId === hasTag ? [folder] : []);
  }
});
