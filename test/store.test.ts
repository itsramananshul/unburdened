import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../src/store/store.ts';
import { cleanupDir, makeTempDir } from './helpers/tmp.ts';

function mem(): Store {
  return new Store(':memory:');
}

test('store: meta and runs', () => {
  const s = mem();
  assert.equal(s.getMeta('emailState'), null);
  s.setMeta('emailState', '12');
  assert.equal(s.getMeta('emailState'), '12');
  s.setMeta('emailState', '13');
  assert.equal(s.getMeta('emailState'), '13');

  const r1 = s.createRun({ kind: 'sync', params: { once: true } });
  const r2 = s.createRun({ kind: 'backfill', dryRun: true, params: { limit: 20 } });
  s.finishRun(r1, 'done', { changed: 2 });
  assert.equal(s.closeInterruptedRuns({ reason: 'crash' }), 1);
  const runs = s.listRuns();
  assert.equal(runs.length, 2);
  const run1 = s.getRun(r1)!;
  assert.equal(run1.status, 'done');
  assert.deepEqual(run1.summary, { changed: 2 });
  const run2 = s.getRun(r2)!;
  assert.equal(run2.dryRun, true);
  assert.equal(run2.status, 'failed');
  assert.equal(run2.summary!.crashRecovered, true);
  assert.equal(run2.finishedAt !== null, true);
  assert.equal(s.getRun(999), null);
  s.close();
});

test('store: jobs dedup, claim, complete, backoff and dead-lettering', () => {
  const s = mem();
  const a = s.enqueueJob({ emailId: 'E1', contentHash: 'h1', runId: 1, maxAttempts: 3, now: 1000 });
  assert.equal(a.created, true);
  const dup = s.enqueueJob({ emailId: 'E1', contentHash: 'h1', runId: 2, maxAttempts: 3, now: 2000 });
  assert.deepEqual([dup.created, dup.revived, dup.id], [false, false, a.id]);
  // Same email, different content hash -> separate job.
  const b = s.enqueueJob({ emailId: 'E1', contentHash: 'h2', runId: 2, maxAttempts: 3, now: 1500 });
  assert.equal(b.created, true);
  // Nothing is due before its time.
  assert.equal(s.claimNextJob(999), null);
  // Claim picks the earliest due job and increments attempts.
  const claimed = s.claimNextJob(1000)!;
  assert.equal(claimed.id, a.id);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.attempts, 1);
  // A running job is not claimed again.
  assert.equal(s.claimNextJob(1000), null);

  // Failures back off exponentially: 100ms, 200ms, then dead after the third attempt.
  const f1 = s.failJob(a.id, 'boom 1', { now: 1100, retryBaseMs: 100, retryMaxMs: 1000 });
  assert.equal(f1.status, 'queued');
  assert.equal(f1.nextAttemptAt, 1200);
  assert.equal(s.claimNextJob(1199), null);
  const c2 = s.claimNextJob(1200)!;
  assert.equal(c2.attempts, 2);
  const f2 = s.failJob(a.id, 'boom 2', { now: 1250, retryBaseMs: 100, retryMaxMs: 1000 });
  assert.equal(f2.nextAttemptAt, 1450);
  const c3 = s.claimNextJob(1450)!;
  assert.equal(c3.attempts, 3);
  const f3 = s.failJob(a.id, 'boom 3', { now: 1500, retryBaseMs: 100, retryMaxMs: 1000 });
  assert.equal(f3.status, 'dead');
  assert.equal(f3.lastError, 'boom 3');
  assert.equal(s.claimNextJob(99999)?.id, b.id);

  // Backoff doubles per attempt and is capped at retryMaxMs.
  const long = s.enqueueJob({ emailId: 'E2', contentHash: 'hx', runId: null, maxAttempts: 10, now: 0 });
  let now = 0;
  const expectedDelays = [100, 200, 300, 300, 300];
  for (const expectedDelay of expectedDelays) {
    const claimed = s.claimNextJob(now);
    assert.equal(claimed?.id, long.id);
    const j = s.failJob(long.id, 'x', { now, retryBaseMs: 100, retryMaxMs: 300 });
    assert.equal(j.status, 'queued');
    assert.equal(j.nextAttemptAt - now, expectedDelay);
    now = j.nextAttemptAt;
  }
  s.close();
});

test('store: dead jobs are revived by a new run; content hash can be retargeted once', () => {
  const s = mem();
  const j = s.enqueueJob({ emailId: 'E1', contentHash: 'h1', runId: 1, maxAttempts: 1, now: 0 });
  s.claimNextJob(0);
  const dead = s.failJob(j.id, 'nope', { now: 1, retryBaseMs: 10, retryMaxMs: 10 });
  assert.equal(dead.status, 'dead');
  const revived = s.enqueueJob({ emailId: 'E1', contentHash: 'h1', runId: 5, maxAttempts: 2, now: 2 });
  assert.equal(revived.created, false);
  assert.equal(revived.revived, true);
  const after = s.getJob(j.id)!;
  assert.equal(after.status, 'queued');
  assert.equal(after.attempts, 0);
  assert.equal(after.runId, 5);
  assert.equal(after.maxAttempts, 2);

  const j2 = s.enqueueJob({ emailId: 'E1', contentHash: 'h2', runId: 5, maxAttempts: 2, now: 3 });
  assert.equal(s.retargetJobHash(j2.id, 'h3'), true);
  assert.equal(s.getJob(j2.id)!.contentHash, 'h3');
  assert.equal(s.retargetJobHash(j2.id, 'h1'), false);
  assert.equal(s.getJob(j2.id)!.contentHash, 'h3');
  assert.equal(s.findJob('E1', 'h3')!.id, j2.id);
  s.close();
});

test('store: crash recovery resets running jobs to queued (dead if attempts exhausted)', () => {
  const s = mem();
  const a = s.enqueueJob({ emailId: 'E1', contentHash: 'h1', runId: null, maxAttempts: 3, now: 0 });
  const b = s.enqueueJob({ emailId: 'E2', contentHash: 'h2', runId: null, maxAttempts: 1, now: 0 });
  assert.equal(s.claimNextJob(0)!.id, a.id);
  assert.equal(s.claimNextJob(0)!.id, b.id);
  assert.equal(s.recoverRunningJobs(50), 2);
  const ra = s.getJob(a.id)!;
  assert.equal(ra.status, 'queued');
  assert.equal(ra.nextAttemptAt, 50);
  assert.equal(ra.attempts, 1);
  assert.equal(s.getJob(b.id)!.status, 'dead');
  assert.equal(s.earliestQueuedJobTime(), 50);
  s.close();
});

test('store: email mirror keeps content hash when metadata-only updates arrive', () => {
  const s = mem();
  s.upsertMirror({ emailId: 'E1', keywords: ['$seen', '$ai/urgent', '$seen'], mailboxIds: ['mb1'], now: 10 });
  let m = s.getMirror('E1')!;
  assert.deepEqual(m.keywords, ['$ai/urgent', '$seen']);
  assert.equal(m.contentHash, '');
  s.upsertMirror({ emailId: 'E1', contentHash: 'abc', blobId: 'b1', size: 100, subject: 'Hi', fromText: 'a@b.c', receivedAt: '2026-01-01T00:00:00Z', keywords: ['$seen'], mailboxIds: ['mb1'], now: 20 });
  s.upsertMirror({ emailId: 'E1', keywords: ['$seen', '$ai/x'], mailboxIds: ['mb1', 'mb2'], now: 30 });
  m = s.getMirror('E1')!;
  assert.equal(m.contentHash, 'abc');
  assert.equal(m.blobId, 'b1');
  assert.equal(m.subject, 'Hi');
  assert.deepEqual(m.keywords, ['$ai/x', '$seen']);
  assert.deepEqual(m.mailboxIds, ['mb1', 'mb2']);
  assert.equal(s.listMirrors().length, 1);
  s.deleteMirror('E1');
  assert.equal(s.getMirror('E1'), null);
  s.close();
});

test('store: audit log rows go pending -> applied -> undone with full before/after data', () => {
  const s = mem();
  const id = s.insertPendingChange({
    runId: 7,
    emailId: 'E1',
    beforeKeywords: ['$seen'],
    beforeMailboxIds: ['mb1'],
    afterKeywords: ['$seen', '$ai/urgent'],
    afterMailboxIds: ['mb1', 'mbai'],
    addedLabels: ['urgent'],
    addedKeywords: ['$ai/urgent'],
    addedMailboxIds: ['mbai'],
    reason: { source: 'model', model: 'm', promptVersion: '1', labels: [{ label: 'urgent', confidence: 0.9, source: 'model' }] },
    now: 100,
  });
  let row = s.getChange(id)!;
  assert.equal(row.status, 'pending');
  assert.deepEqual(row.addedKeywords, ['$ai/urgent']);
  assert.equal(row.reason.source, 'model');
  assert.equal(s.listPendingChanges().length, 1);
  s.markChangeApplied(id, { keywords: ['$seen', '$ai/urgent'], mailboxIds: ['mb1', 'mbai'] }, null, 200);
  row = s.getChange(id)!;
  assert.equal(row.status, 'applied');
  assert.equal(row.appliedAt, 200);
  assert.deepEqual(s.listChangesByRun(7).map((r) => r.id), [id]);
  assert.deepEqual(s.listChangesByEmail('E1').map((r) => r.id), [id]);
  s.markChangeUndone(id, 8, 300);
  row = s.getChange(id)!;
  assert.equal(row.status, 'undone');
  assert.equal(row.undoneByRun, 8);
  assert.equal(s.listPendingChanges().length, 0);

  const conflict = s.insertPendingChange({ runId: 7, emailId: 'E2', beforeKeywords: [], beforeMailboxIds: ['mb1'], afterKeywords: [], afterMailboxIds: ['mb1'], reason: {} });
  s.markChangeStatus(conflict, 'conflict', 'user changed it');
  assert.equal(s.getChange(conflict)!.status, 'conflict');
  assert.equal(s.getChange(conflict)!.notes, 'user changed it');
  s.close();
});

test('store: model outputs, decisions, corrections and suppressions', () => {
  const s = mem();
  const mo = s.insertModelOutput({
    emailId: 'E1',
    contentHash: 'h',
    runId: 3,
    provider: 'openai-compatible',
    model: 'vendor/model-a',
    promptVersion: '1',
    rawOutput: '{"labels":[]}',
    parsedOutput: { labels: [] },
    acceptedLabels: [],
    rejectedLabels: [{ label: 'x', rejectReason: 'unknown-label' }],
  });
  assert.ok(mo > 0);
  const outs = s.listModelOutputs('E1');
  assert.equal(outs.length, 1);
  assert.equal(outs[0].model, 'vendor/model-a');
  assert.equal(outs[0].promptVersion, '1');
  assert.equal(outs[0].rawOutput, '{"labels":[]}');
  assert.deepEqual(outs[0].parsedOutput, { labels: [] });
  assert.deepEqual(outs[0].rejectedLabels, [{ label: 'x', rejectReason: 'unknown-label' }]);

  s.saveDecision({ emailId: 'E1', contentHash: 'h', runId: 3, applied: false, payload: { accepted: [] } });
  s.saveDecision({ emailId: 'E1', contentHash: 'h2', runId: 4, applied: true, payload: { accepted: ['urgent'] } });
  const d = s.getDecision('E1')!;
  assert.equal(d.applied, true);
  assert.deepEqual(d.payload, { accepted: ['urgent'] });
  assert.equal(s.getDecision('E2'), null);

  s.insertCorrection({ emailId: 'E1', label: 'career/interviews', action: 'removed', subject: 'Interview', fromText: 'r@example.test', runId: null });
  s.insertCorrection({ emailId: 'E2', label: 'finance/receipts', action: 'added', subject: 'Receipt', fromText: 'shop@example.test', runId: null });
  const recent = s.recentCorrections(5);
  assert.deepEqual(recent.map((c) => c.label), ['finance/receipts', 'career/interviews']);
  assert.equal(s.recentCorrections(0).length, 0);
  assert.deepEqual(s.correctionsForEmail('E1').map((c) => c.label), ['career/interviews']);

  s.addSuppression('E1', 'career/interviews', 'user-removed');
  assert.equal(s.isSuppressed('E1', 'career/interviews'), true);
  assert.equal(s.isSuppressed('E2', 'career/interviews'), false);
  assert.deepEqual(s.getSuppressions('E1'), ['career/interviews']);
  s.removeSuppression('E1', 'career/interviews');
  assert.equal(s.isSuppressed('E1', 'career/interviews'), false);
  s.close();
});

test('store: mailboxes cache and persistence across reopen', () => {
  const dir = makeTempDir('store');
  try {
    const dbPath = join(dir, 'state.db');
    const s = new Store(dbPath);
    s.replaceMailboxes([{ id: 'mb1', name: 'Inbox', parentId: null, role: 'inbox', sortOrder: 1 }]);
    s.upsertMailbox({ id: 'mb2', name: 'AI', parentId: null, role: null, sortOrder: 2 });
    s.upsertMailbox({ id: 'mb2', name: 'AI', parentId: null, role: null, sortOrder: 3 });
    s.setMeta('emailState', '42');
    const runId = s.createRun({ kind: 'backfill', params: {} });
    s.enqueueJob({ emailId: 'E1', contentHash: 'h', runId, maxAttempts: 3 });
    s.close();

    const s2 = new Store(dbPath);
    assert.equal(s2.getMeta('emailState'), '42');
    assert.deepEqual(s2.listMailboxes().map((m) => [m.id, m.sortOrder]), [
      ['mb1', 1],
      ['mb2', 3],
    ]);
    assert.equal(s2.listJobs().length, 1);
    assert.equal(s2.getRun(runId)!.kind, 'backfill');
    s2.close();
  } finally {
    cleanupDir(dir);
  }
});
