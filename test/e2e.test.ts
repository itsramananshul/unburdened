// End-to-end test of the whole worker against the in-process fake JMAP server:
// baseline sync, backfill dry run (no changes), real backfill with the fake provider,
// a user correction, a new email classified with that correction as a few-shot example,
// a content update, undo of the backfill run (restoring the exact previous state), and
// a final sync that stays quiet. All data is made up; nothing leaves 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FakeRuleConfig } from '../src/config.ts';
import { runBackfill, type DryRunReport } from '../src/worker/backfill.ts';
import { explainEmail } from '../src/worker/explain.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import { CORRECTIONS_BEGIN } from '../src/classify/prompt.ts';
import { setupTestEnv } from './helpers/worker-env.ts';

const MODEL_RULES: FakeRuleConfig[] = [
  { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.92, reason: 'mentions an interview' }] },
  { when: { body: 'offer letter' }, labels: [{ label: 'career/offers', confidence: 0.87, reason: 'mentions an offer letter' }] },
  { when: { body: 'build failed' }, labels: [{ label: 'development/ci-failures', confidence: 0.9, reason: 'reports a failed build' }] },
  { when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.85, reason: 'newsletter content' }] },
  { when: { body: 'payment received' }, labels: [{ label: 'finance/receipts', confidence: 0.9, reason: 'payment confirmation' }] },
  { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.88, reason: 'asks for a reply' }] },
  {
    when: { body: 'time sensitive' },
    labels: [
      { label: 'urgent', confidence: 0.86, reason: 'time sensitive' },
      { label: 'needs-reply', confidence: 0.82, reason: 'asks for a reply' },
    ],
  },
  { when: { body: 'no action needed' }, labels: [{ label: 'fyi', confidence: 0.8, reason: 'informational' }] },
  { when: { body: 'unsubscribe here' }, labels: [{ label: 'urgent', confidence: 0.6, reason: 'low confidence guess' }] },
  { when: { body: 'mystery promotion' }, labels: [{ label: 'promotions', confidence: 0.99, reason: 'not a configured label' }] },
];

const CONFIG_RULES = [
  {
    id: 'ci-failure-notification',
    labels: ['development/ci-failures'],
    match: { from: { contains: 'ci@example.org' }, subject: { contains: 'failed' } },
    note: 'CI pipeline failure',
  },
  {
    id: 'listserv-newsletter',
    labels: ['newsletters'],
    match: { header: { name: 'List-Id', value: { contains: 'digest.example.org' } } },
    note: 'Mailing list digest',
  },
];

const sorted = (a: string[]): string[] => [...a].sort();

test('end to end: baseline, dry run, backfill, correction, undo, quiet sync', async (t) => {
  const env = await setupTestEnv({
    fakeRules: MODEL_RULES,
    rules: CONFIG_RULES,
    mutate: (raw) => {
      raw.backfill.batchSize = 4;
      raw.backfill.sampleSize = 2;
    },
  });
  t.after(() => env.dispose());
  const { server, ctx, provider } = env;

  const importantId = server.addMailbox('Important', null);

  // ---- 20 made-up emails -----------------------------------------------------------------
  const e1 = server.addEmail({
    from: 'talent@acme.example.org',
    subject: 'Interview invitation',
    text: 'We would like to schedule an interview. Please reply with your availability.',
    keywords: ['$flagged'],
  });
  const e2 = server.addEmail({
    from: 'recruiter@acme.example.org',
    subject: 'Interview follow-up',
    text: 'Thanks for the interview; the panel enjoyed meeting you.',
    mailboxIds: [server.inboxId, importantId],
  });
  const e3 = server.addEmail({
    from: 'hiring@acme.example.org',
    subject: 'Interview panel schedule',
    text: 'Here is the interview panel schedule for next week.',
  });
  const e4 = server.addEmail({
    from: 'hr@acme.example.org',
    subject: 'Your offer letter',
    text: 'Please find your offer letter attached. Please reply to confirm.',
  });
  const e5 = server.addEmail({
    from: 'founder@acme.example.org',
    subject: 'Offer letter questions',
    text: 'Happy to answer questions about the offer letter.',
  });
  const e6 = server.addEmail({
    from: 'ci@example.org',
    subject: 'Pipeline failed on main',
    text: 'The nightly pipeline failed. See the logs.',
  });
  const e7 = server.addEmail({
    from: 'ci@example.org',
    subject: 'Pipeline failed on nightly',
    text: 'The build failed in nightly; unit tests failed after the latest merge.',
  });
  const e8 = server.addEmail({
    from: 'dev@example.org',
    subject: 'Local build broke',
    text: 'My build failed after pulling main; can you take a look?',
  });
  const e9 = server.addEmail({
    from: 'digest@lists.example.org',
    subject: 'Weekly newsletter',
    text: 'Your weekly newsletter is here. Unsubscribe here if you like.',
    headers: { 'List-Id': '<digest.example.org>' },
  });
  const e10 = server.addEmail({
    from: 'news@blog.example.org',
    subject: 'Weekly newsletter: new posts',
    text: 'Our weekly newsletter with the latest posts.',
  });
  const e11 = server.addEmail({
    from: 'digest@lists.example.org',
    subject: 'Monthly digest',
    text: 'Another weekly newsletter edition. Unsubscribe here.',
    headers: { 'List-Id': '<digest.example.org>' },
  });
  const e12 = server.addEmail({
    from: 'news@shop.example.org',
    subject: 'Weekly newsletter and sale',
    text: 'Weekly newsletter with a sale on socks.',
  });
  const e13 = server.addEmail({
    from: 'billing@shop.example.org',
    subject: 'Payment received',
    text: 'Payment received for order 1001. Thank you.',
  });
  const e14 = server.addEmail({
    from: 'billing@shop.example.org',
    subject: 'Your receipt',
    text: 'Payment received for order 1002.',
  });
  const e15 = server.addEmail({
    from: 'boss@example.org',
    subject: 'Time sensitive: review by Friday',
    text: 'This is time sensitive and I need your input. Please reply before Friday.',
  });
  const e16 = server.addEmail({
    from: 'colleague@example.org',
    subject: 'Can you check this?',
    text: 'Please reply when you get a chance.',
  });
  const e17 = server.addEmail({
    from: 'friend@example.org',
    subject: 'Lunch tomorrow?',
    text: 'Want to grab lunch tomorrow?',
  });
  const e18 = server.addEmail({
    from: 'info@example.org',
    subject: 'Office update',
    text: 'This is for your information, no action needed.',
  });
  const e19 = server.addEmail({
    from: 'deals@promo.example.org',
    subject: 'Big sale',
    text: 'A mystery promotion inside.',
  });
  const e20 = server.addEmail({
    from: 'notify@example.org',
    subject: 'Reminder',
    text: 'Time sensitive: the server room door is open. Please reply if you can help. No action needed if it is already closed.',
  });
  const ids = [e1, e2, e3, e4, e5, e6, e7, e8, e9, e10, e11, e12, e13, e14, e15, e16, e17, e18, e19, e20];
  const before = new Map(ids.map((id) => [id, server.snapshot(id)]));
  assert.equal(before.get(e1)!.keywords.join(','), '$flagged');
  assert.deepEqual(before.get(e2)!.mailboxIds, sorted([server.inboxId, importantId]));

  // ---- 1. Initial sync: baseline only ----------------------------------------------------
  const engine = new SyncEngine(ctx);
  server.resetMutatingCalls();
  const base = await engine.runCycle();
  assert.equal(base.status, 'done');
  assert.equal(base.initialBaseline, true);
  assert.equal(base.enqueued, 0);
  assert.equal(base.drain.processed, 0);
  assert.equal(provider.requests.length, 0);
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.store.listJobs().length, 0);
  assert.equal(ctx.store.listMirrors().length, 20);
  for (const id of ids) assert.deepEqual(server.snapshot(id), before.get(id));

  // ---- 2. Backfill dry run: report only, nothing changes ---------------------------------
  const dry = await runBackfill(ctx, { dryRun: true });
  assert.equal(dry.status, 'done');
  assert.ok(dry.report && dry.reportPath);
  const report: DryRunReport = dry.report;
  assert.equal(report.runId, dry.runId);
  assert.equal(report.dryRun, true);
  assert.equal(report.totalMatched, 20);
  assert.equal(report.emailsScanned, 20);
  assert.equal(report.alreadyClassified, 0);
  assert.equal(report.wouldChange, 18);
  assert.equal(report.noLabels, 2); // E17 has no labels; E19 only suggests an unknown label
  assert.equal(report.errors, 0);
  assert.deepEqual(report.labelCounts, {
    'career/interviews': 3,
    'career/offers': 2,
    'development/ci-failures': 3,
    newsletters: 4,
    'finance/receipts': 2,
    urgent: 2,
    'needs-reply': 5,
    fyi: 2,
  });
  assert.equal(report.plannedChanges.length, 18);
  assert.ok(!report.plannedChanges.some((p) => p.emailId === e17 || p.emailId === e19));

  // Samples are capped at sampleSize and taken newest first.
  assert.equal(report.samples['career/interviews'].length, 2);
  assert.deepEqual(report.samples['career/interviews'].map((s) => s.emailId), [e3, e2]);
  assert.equal(report.samples['career/interviews'][0].mailboxPaths[0], 'AI/Career/Interviews');
  assert.equal(report.samples['career/interviews'][0].subject, 'Interview panel schedule');
  assert.equal(report.samples['needs-reply'].length, 2);

  // Rule labels win over the model; unknown and low-confidence labels are rejected.
  const plan = new Map(report.plannedChanges.map((p) => [p.emailId, p]));
  const e6Plan = plan.get(e6)!;
  assert.deepEqual(e6Plan.addLabels, [
    { label: 'development/ci-failures', source: 'rule', confidence: 1, ruleId: 'ci-failure-notification', reason: 'CI pipeline failure' },
  ]);
  assert.deepEqual(e6Plan.addKeywords, ['$label:development/ci-failures']);
  assert.deepEqual(e6Plan.addMailboxPaths, ['AI/Development/CI Failures']);
  assert.deepEqual(plan.get(e7)!.addLabels, e6Plan.addLabels); // the rule overrides the model
  assert.deepEqual(plan.get(e8)!.addLabels, [
    { label: 'development/ci-failures', source: 'model', confidence: 0.9, reason: 'reports a failed build' },
  ]);
  assert.deepEqual(plan.get(e9)!.addLabels, [
    { label: 'newsletters', source: 'rule', confidence: 1, ruleId: 'listserv-newsletter', reason: 'Mailing list digest' },
  ]);
  assert.deepEqual(plan.get(e10)!.addLabels, [{ label: 'newsletters', source: 'model', confidence: 0.85, reason: 'newsletter content' }]);
  assert.deepEqual(plan.get(e11)!.addLabels, plan.get(e9)!.addLabels);
  assert.deepEqual(plan.get(e1)!.addLabels.map((l) => l.label).sort(), ['career/interviews', 'needs-reply']);
  assert.deepEqual(plan.get(e15)!.addLabels.map((l) => l.label).sort(), ['needs-reply', 'urgent']);
  assert.deepEqual(plan.get(e20)!.addLabels.map((l) => l.label).sort(), ['fyi', 'needs-reply', 'urgent']);

  // Model output is stored for every call, with run id, provider, model and prompt version.
  const e19Out = ctx.store.listModelOutputs(e19)[0];
  assert.equal(e19Out.runId, dry.runId);
  assert.equal(e19Out.provider, 'fake');
  assert.equal(e19Out.model, 'fake-model');
  assert.equal(e19Out.promptVersion, 'test-1');
  assert.deepEqual(e19Out.acceptedLabels, []);
  assert.deepEqual(e19Out.rejectedLabels, [
    { label: 'promotions', confidence: 0.99, source: 'model', rejectReason: 'unknown-label' },
  ]);
  const e9Out = ctx.store.listModelOutputs(e9)[0];
  assert.deepEqual(e9Out.acceptedLabels, ['newsletters']); // the rule's label
  assert.ok(
    e9Out.rejectedLabels.some((r) => r.label === 'newsletters' && r.rejectReason === 'rule-overrides'),
  );
  assert.ok(e9Out.rejectedLabels.some((r) => r.label === 'urgent' && r.rejectReason === 'below-threshold'));

  // The dry run changed nothing on the server or locally.
  assert.equal(server.mutatingCalls, 0);
  for (const [id, snap] of before) assert.deepEqual(server.snapshot(id), snap);
  assert.equal(server.mailboxes.size, 4);
  assert.equal(ctx.store.listJobs().length, 0);
  assert.equal(ctx.store.listPendingChanges().length, 0);
  assert.equal(ctx.store.listChangesByRun(dry.runId).length, 0);
  const dryRunRow = ctx.store.getRun(dry.runId)!;
  assert.equal(dryRunRow.kind, 'backfill');
  assert.equal(dryRunRow.dryRun, true);
  assert.equal(dryRunRow.status, 'done');

  // ---- 3. Real backfill -------------------------------------------------------------------
  const real = await runBackfill(ctx, { dryRun: false });
  assert.equal(real.status, 'done');
  assert.equal(real.report, null);
  assert.equal(real.summary.dryRun, false);
  assert.equal(real.summary.totalMatched, 20);
  assert.equal(real.summary.emailsScanned, 20);
  assert.equal(real.summary.enqueued, 20);
  assert.equal(real.summary.changesApplied, 18);
  assert.equal(real.summary.emailsChanged, 18);
  assert.equal(real.summary.failedChanges, 0);
  assert.equal(real.summary.deadJobs, 0);
  assert.equal(real.summary.remainingQueued, 0);
  assert.deepEqual(real.summary.labelCounts, report.labelCounts);
  assert.equal(real.summary.drain?.processed, 20);
  assert.equal(real.summary.drain?.applied, 18);
  assert.equal(real.summary.drain?.unchanged, 2);
  assert.equal(ctx.store.listJobs({ status: 'queued' }).length, 0);
  assert.equal(ctx.store.listPendingChanges().length, 0);

  const interviewsBox = server.findMailboxByPath(['AI', 'Career', 'Interviews']);
  const offersBox = server.findMailboxByPath(['AI', 'Career', 'Offers']);
  const ciBox = server.findMailboxByPath(['AI', 'Development', 'CI Failures']);
  const receiptsBox = server.findMailboxByPath(['AI', 'Finance', 'Receipts']);
  const newslettersBox = server.findMailboxByPath(['AI', 'Newsletters']);
  const urgentBox = server.findMailboxByPath(['AI', 'Urgent']);
  const needsReplyBox = server.findMailboxByPath(['AI', 'Needs Reply']);
  const fyiBox = server.findMailboxByPath(['AI', 'FYI']);
  for (const box of [interviewsBox, offersBox, ciBox, receiptsBox, newslettersBox, urgentBox, needsReplyBox, fyiBox]) {
    assert.ok(box, 'expected AI mailbox to exist');
  }

  // Exact final state of every seeded email.
  const expectedLabels: Record<string, { keywords: string[]; mailboxes: string[] }> = {
    [e1]: { keywords: ['$label:career/interviews', '$label:needs-reply'], mailboxes: [interviewsBox!.id, needsReplyBox!.id] },
    [e2]: { keywords: ['$label:career/interviews'], mailboxes: [interviewsBox!.id] },
    [e3]: { keywords: ['$label:career/interviews'], mailboxes: [interviewsBox!.id] },
    [e4]: { keywords: ['$label:career/offers', '$label:needs-reply'], mailboxes: [offersBox!.id, needsReplyBox!.id] },
    [e5]: { keywords: ['$label:career/offers'], mailboxes: [offersBox!.id] },
    [e6]: { keywords: ['$label:development/ci-failures'], mailboxes: [ciBox!.id] },
    [e7]: { keywords: ['$label:development/ci-failures'], mailboxes: [ciBox!.id] },
    [e8]: { keywords: ['$label:development/ci-failures'], mailboxes: [ciBox!.id] },
    [e9]: { keywords: ['$label:newsletters'], mailboxes: [newslettersBox!.id] },
    [e10]: { keywords: ['$label:newsletters'], mailboxes: [newslettersBox!.id] },
    [e11]: { keywords: ['$label:newsletters'], mailboxes: [newslettersBox!.id] },
    [e12]: { keywords: ['$label:newsletters'], mailboxes: [newslettersBox!.id] },
    [e13]: { keywords: ['$label:finance/receipts'], mailboxes: [receiptsBox!.id] },
    [e14]: { keywords: ['$label:finance/receipts'], mailboxes: [receiptsBox!.id] },
    [e15]: { keywords: ['$label:needs-reply', '$label:urgent'], mailboxes: [needsReplyBox!.id, urgentBox!.id] },
    [e16]: { keywords: ['$label:needs-reply'], mailboxes: [needsReplyBox!.id] },
    [e18]: { keywords: ['$label:fyi'], mailboxes: [fyiBox!.id] },
    [e20]: { keywords: ['$label:fyi', '$label:needs-reply', '$label:urgent'], mailboxes: [fyiBox!.id, needsReplyBox!.id, urgentBox!.id] },
  };
  for (const id of ids) {
    const after = server.snapshot(id);
    const want = expectedLabels[id];
    if (!want) {
      assert.deepEqual(after.keywords, before.get(id)!.keywords, `email ${id} should keep its keywords`);
      assert.deepEqual(after.mailboxIds, before.get(id)!.mailboxIds, `email ${id} should keep its mailboxes`);
      continue;
    }
    // Original keywords and mailbox memberships are always kept; nothing is exclusive.
    assert.deepEqual(sorted([...before.get(id)!.keywords, ...want.keywords]), sorted(after.keywords));
    assert.deepEqual(sorted([...before.get(id)!.mailboxIds, ...want.mailboxes]), sorted(after.mailboxIds));
    assert.ok(after.mailboxIds.includes(server.inboxId), `email ${id} must stay in Inbox`);
    assert.equal(after.keywords.filter((k) => k.startsWith('$label:')).length, want.keywords.length);
  }
  // Original mailboxes are still there.
  assert.ok(server.mailboxes.has(server.inboxId));
  assert.ok(server.mailboxes.has(server.archiveId));
  assert.ok(server.mailboxes.has(server.trashId));
  assert.ok(server.mailboxes.has(importantId));

  // Audit log: one applied label change per changed email.
  const realRows = ctx.store.listChangesByRun(real.runId);
  assert.equal(realRows.length, 18);
  assert.ok(realRows.every((r) => r.op === 'label' && r.status === 'applied'));
  const e9Row = realRows.find((r) => r.emailId === e9)!;
  assert.deepEqual(e9Row.beforeKeywords, []);
  assert.deepEqual(e9Row.afterKeywords, ['$label:newsletters']);
  assert.deepEqual(e9Row.beforeMailboxIds, [server.inboxId]);
  assert.deepEqual(e9Row.afterMailboxIds, sorted([server.inboxId, newslettersBox!.id]));
  assert.deepEqual(e9Row.addedLabels, ['newsletters']);
  assert.equal(e9Row.reason.source, 'rule');
  assert.deepEqual(
    (e9Row.reason.labels as { label: string; ruleId?: string }[]).map((l) => [l.label, l.ruleId]),
    [['newsletters', 'listserv-newsletter']],
  );
  const e1Row = realRows.find((r) => r.emailId === e1)!;
  assert.equal(e1Row.reason.source, 'model');
  assert.deepEqual(e1Row.reason.model, { provider: 'fake', model: 'fake-model', promptVersion: 'test-1' });
  assert.deepEqual(
    (e1Row.reason.labels as { label: string; source: string; confidence: number }[]).map((l) => [l.label, l.source, l.confidence]),
    [
      ['career/interviews', 'model', 0.92],
      ['needs-reply', 'model', 0.88],
    ],
  );

  // A second real backfill has nothing to do and does not touch the server.
  server.resetMutatingCalls();
  const real2 = await runBackfill(ctx, { dryRun: false });
  assert.equal(real2.status, 'done');
  assert.equal(real2.summary.alreadyClassified, 20);
  assert.equal(real2.summary.enqueued, 0);
  assert.equal(real2.summary.changesApplied, 0);
  assert.equal(real2.summary.drain?.processed, 0);
  assert.equal(server.mutatingCalls, 0);

  // ---- 4. Correction: the user removes a label by hand ------------------------------------
  server.setKeywords(e1, ['$flagged', '$label:needs-reply']);
  const c1 = await engine.runCycle();
  assert.equal(c1.status, 'done');
  assert.equal(c1.mailboxesChanged, 12); // the AI mailboxes created by the backfill
  assert.equal(c1.updated, 18); // the 18 backfill patches (seen for the first time) incl. E1's removal
  assert.equal(c1.contentChanges, 0);
  assert.equal(c1.corrections, 1);
  assert.equal(c1.enqueued, 0);
  assert.equal(c1.drain.processed, 0);
  assert.equal(server.mutatingCalls, 0);
  assert.deepEqual(
    ctx.store.correctionsForEmail(e1).map((c) => [c.label, c.action]),
    [['career/interviews', 'removed']],
  );
  assert.deepEqual(ctx.store.getSuppressions(e1), ['career/interviews']);
  // The worker never removes mailbox membership on its own.
  assert.ok(server.snapshot(e1).mailboxIds.includes(interviewsBox!.id));

  // ---- 5. A new email is classified with the correction as a few-shot example -------------
  const e21 = server.addEmail({
    from: 'talent@acme.example.org',
    subject: 'Interview invitation (rescheduled)',
    text: 'We would like to schedule an interview. Please reply with a new time that works for you.',
  });
  const c2 = await engine.runCycle();
  assert.equal(c2.status, 'done');
  assert.equal(c2.created, 1);
  assert.equal(c2.enqueued, 1);
  assert.equal(c2.corrections, 0);
  assert.equal(c2.mailboxesChanged, 0);
  assert.equal(c2.drain.processed, 1);
  assert.equal(c2.drain.applied, 1);
  const e21Request = provider.requests.find((r) => r.email.id === e21)!;
  assert.ok(e21Request, 'model should have been asked about the new email');
  const promptText = e21Request.messages.map((m) => m.content).join('\n');
  assert.ok(promptText.includes(CORRECTIONS_BEGIN));
  assert.ok(promptText.includes('the owner removed the label "career/interviews" by hand.'));
  assert.ok(promptText.includes('"Interview invitation"'));
  assert.ok(promptText.includes('Interview invitation (rescheduled)'));
  // Suppression is per email: the new email still gets the label the user removed from E1.
  assert.deepEqual(server.snapshot(e21).keywords, ['$label:career/interviews', '$label:needs-reply']);
  assert.deepEqual(server.snapshot(e21).mailboxIds, sorted([server.inboxId, interviewsBox!.id, needsReplyBox!.id]));
  // E1 is left exactly as the user left it.
  assert.deepEqual(server.snapshot(e1).keywords, ['$flagged', '$label:needs-reply']);

  // ---- 6. E1's content changes: it is reclassified, the suppressed label is not re-added ---
  server.replaceEmailContent(e1, { text: 'Updated: we would like to schedule an interview. Please reply with times.' });
  const c3 = await engine.runCycle();
  assert.equal(c3.status, 'done');
  assert.equal(c3.contentChanges, 1);
  assert.equal(c3.enqueued, 1);
  assert.equal(c3.corrections, 0);
  assert.equal(c3.drain.processed, 1);
  assert.equal(c3.drain.applied, 0);
  assert.equal(c3.drain.unchanged, 1);
  assert.deepEqual(server.snapshot(e1).keywords, ['$flagged', '$label:needs-reply']);
  assert.ok(server.snapshot(e1).mailboxIds.includes(interviewsBox!.id));
  const e1Decision = ctx.store.getDecision(e1)!;
  assert.deepEqual(
    (e1Decision.payload.accepted as { label: string }[]).map((a) => a.label),
    ['needs-reply'],
  );
  assert.ok(
    (e1Decision.payload.rejected as { label: string; rejectReason: string }[]).some(
      (r) => r.label === 'career/interviews' && r.rejectReason === 'suppressed',
    ),
  );
  assert.equal(ctx.store.listModelOutputs(e1).length, 3); // dry run, real backfill, reclassification

  // ---- 7. Undo the backfill run: restores the exact previous state -----------------------
  const preUndo = new Map([...ids, e21].map((id) => [id, server.snapshot(id)]));
  const mailboxesBeforeUndo = sorted([...server.mailboxes.keys()]);
  server.resetMutatingCalls();
  const undo = await undoRun(ctx, real.runId);
  assert.equal(undo.status, 'done');
  assert.equal(undo.undoOf, real.runId);
  assert.equal(undo.restored, 17);
  assert.equal(undo.alreadyUndone, 0);
  assert.deepEqual(undo.failed, []);
  assert.deepEqual(
    undo.skipped.map((s) => [s.emailId, s.reason]),
    [[e1, 'changed-since']],
  );
  for (const id of ids) {
    if (id === e1) assert.deepEqual(server.snapshot(id), preUndo.get(id), 'E1 changed since the run, so undo must skip it');
    else assert.deepEqual(server.snapshot(id), before.get(id), `email ${id} should be back to its exact previous state`);
  }
  assert.deepEqual(server.snapshot(e21), preUndo.get(e21), 'emails labeled outside the run are untouched');
  // Mailboxes are never deleted, even when undo leaves them empty.
  assert.deepEqual(sorted([...server.mailboxes.keys()]), mailboxesBeforeUndo);
  assert.ok(server.findMailboxByPath(['AI', 'Career', 'Interviews']));
  assert.ok(server.mailboxes.has(importantId));

  // Audit: 17 undo rows; the original rows are marked undone except E1's; the undo run is recorded.
  const undoRows = ctx.store.listChangesByRun(undo.runId);
  assert.equal(undoRows.length, 17);
  assert.ok(undoRows.every((r) => r.op === 'undo' && r.status === 'applied'));
  assert.ok(undoRows.every((r) => r.reason.undoOf === real.runId && typeof r.reason.revertsChangeId === 'number'));
  const realRowsAfter = ctx.store.listChangesByRun(real.runId);
  assert.equal(realRowsAfter.length, 18);
  const undone = realRowsAfter.filter((r) => r.status === 'undone');
  assert.equal(undone.length, 17);
  assert.ok(undone.every((r) => r.undoneByRun === undo.runId && r.undoneAt !== null));
  const e1RowAfter = realRowsAfter.find((r) => r.emailId === e1)!;
  assert.equal(e1RowAfter.status, 'applied');
  assert.equal(e1RowAfter.undoneByRun, null);
  const undoRunRow = ctx.store.getRun(undo.runId)!;
  assert.equal(undoRunRow.kind, 'undo');
  assert.equal(undoRunRow.status, 'done');
  assert.equal(undoRunRow.params.undoOf, real.runId);

  // Undo suppresses the labels it removed from each email (reason: undo).
  assert.deepEqual(ctx.store.getSuppressions(e2), ['career/interviews']);
  assert.deepEqual(sorted(ctx.store.getSuppressions(e4)), ['career/offers', 'needs-reply']);
  assert.equal(ctx.store.listPendingChanges().length, 0);

  // explain shows both sides of the story.
  const explainE2 = explainEmail(ctx.store, ctx.config, e2);
  assert.ok(explainE2.includes(`undoneByRun=${undo.runId}`));
  assert.ok(explainE2.includes(`undoOf=run ${real.runId}`));
  assert.ok(explainE2.includes('Suppressed labels (never re-added to this email): career/interviews'));
  const explainE1 = explainEmail(ctx.store, ctx.config, e1);
  assert.ok(explainE1.includes('user removed label "career/interviews"'));
  assert.ok(explainE1.includes('status=applied'));
  assert.ok(!explainE1.includes('undoneByRun='));
  assert.ok(explainE1.includes('- career/interviews (model, confidence=0.92): suppressed'));
  const explainE21 = explainEmail(ctx.store, ctx.config, e21);
  assert.ok(explainE21.includes('- career/interviews source=model confidence=0.92 reason="mentions an interview"'));
  assert.ok(explainE21.includes('- needs-reply source=model confidence=0.88 reason="asks for a reply"'));

  // Undo guards: a dry run and an undo run cannot be undone.
  await assert.rejects(() => undoRun(ctx, dry.runId), /dry run/);
  await assert.rejects(() => undoRun(ctx, undo.runId), /undo run/);

  // ---- 8. Sync catches up on the undo patches and then stays quiet ------------------------
  server.resetMutatingCalls();
  const c4 = await engine.runCycle();
  assert.equal(c4.status, 'done');
  assert.equal(c4.created, 0);
  assert.equal(c4.updated, 17);
  assert.equal(c4.destroyed, 0);
  assert.equal(c4.contentChanges, 0);
  assert.equal(c4.corrections, 0);
  assert.equal(c4.enqueued, 0);
  assert.equal(c4.mailboxesChanged, 0);
  assert.equal(c4.drain.processed, 0);
  assert.equal(server.mutatingCalls, 0);
  assert.equal(ctx.store.getMeta('emailState'), server.emailState);
  // The undo did not cause labels to be re-added.
  for (const id of ids) {
    if (id === e1) assert.deepEqual(server.snapshot(id), preUndo.get(id));
    else assert.deepEqual(server.snapshot(id), before.get(id));
  }
  assert.deepEqual(server.snapshot(e21), preUndo.get(e21));

  const c5 = await engine.runCycle();
  assert.equal(c5.status, 'done');
  assert.equal(c5.created, 0);
  assert.equal(c5.updated, 0);
  assert.equal(c5.destroyed, 0);
  assert.equal(c5.contentChanges, 0);
  assert.equal(c5.corrections, 0);
  assert.equal(c5.enqueued, 0);
  assert.equal(c5.mailboxesChanged, 0);
  assert.equal(c5.drain.processed, 0);
  assert.equal(server.mutatingCalls, 0);
});
