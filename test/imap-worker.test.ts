// The existing worker flow running on the IMAP backend against the in-process fake server:
// baseline sync, backfill dry run, real backfill, a manual correction, undo, quiet sync.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { parseConfig } from '../src/config.ts';
import { FakeProvider } from '../src/classify/fake.ts';
import { Store } from '../src/store/store.ts';
import { runBackfill } from '../src/worker/backfill.ts';
import { createWorkerContext } from '../src/worker/context.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import type { FakeImapFeatures } from './helpers/fake-imap-server.ts';
import { setupImap } from './helpers/imap-env.ts';
import { baseRawConfig } from './helpers/worker-env.ts';

const RULES = [
  { when: { body: 'interview' }, labels: [{ label: 'career/interviews', confidence: 0.92, reason: 'interview' }] },
  { when: { body: 'build failed' }, labels: [{ label: 'development/ci-failures', confidence: 0.9, reason: 'build' }] },
  { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.88, reason: 'reply' }] },
];

const MAILS = [
  { id: '<one@example.org>', subject: 'Interview invitation', text: 'An interview. Please reply.', flags: ['\\Flagged'] },
  { id: '<two@example.org>', subject: 'Build broke', text: 'The build failed on main.', flags: [] },
  { id: '<three@example.org>', subject: 'Lunch', text: 'Lunch tomorrow?', flags: ['\\Seen'] },
];

async function flow(t: TestContext, features: FakeImapFeatures): Promise<void> {
  let folderFor = (_keyword: string): string[] | null => null;
  const env = await setupImap(t, features, { keywordFolder: (kw) => folderFor(kw) });
  const { server, mail, dir } = env;
  const inbox = features.gmail ? '[Gmail]/All Mail' : 'INBOX';
  for (const m of MAILS) {
    server.addMessage(inbox, {
      from: 'someone@example.org',
      subject: m.subject,
      text: m.text,
      messageId: m.id,
      flags: m.flags,
      ...(features.gmail ? { labels: ['\\Inbox'] } : {}),
    });
  }
  const state = (): Record<string, string[]>[] => MAILS.map((m) => server.copies(m.id));
  const before = state();

  const raw = baseRawConfig({ baseUrl: 'http://127.0.0.1:9' } as any, dir, RULES);
  const config = parseConfig(raw, { configPath: join(dir, 'config.json'), baseDir: dir });
  folderFor = (kw) => [...config.labelIndex.defs.values()].find((d) => d.keyword === kw)?.mailboxPath ?? null;
  const provider = new FakeProvider({ rules: config.ai.fake?.rules ?? [], model: config.ai.model });
  const store = new Store(config.worker.dbPath);
  env.defer(() => store.close());
  const ctx = createWorkerContext({ config, mail, store, provider });
  const engine = new SyncEngine(ctx);

  const base = await engine.runCycle();
  assert.equal(base.status, 'done', base.error);
  assert.equal(base.initialBaseline, true);
  assert.equal(base.enqueued, 0);

  const dry = await runBackfill(ctx, { dryRun: true });
  assert.equal(dry.status, 'done');
  assert.equal(dry.report?.wouldChange, 2);
  assert.deepEqual(state(), before);
  assert.ok(!server.commands.some((c) => ['UID STORE', 'UID COPY', 'CREATE'].includes(c)), 'the dry run wrote something');

  const real = await runBackfill(ctx, { dryRun: false });
  assert.equal(real.status, 'done');
  assert.equal(real.summary.changesApplied, 2);
  assert.equal(real.summary.failedChanges, 0);
  const rows = store.listChangesByRun(real.runId);
  assert.ok(rows.every((r) => r.status === 'applied'));
  const after = state();
  assert.notDeepEqual(after[0], before[0]);
  assert.deepEqual(after[2], before[2]);

  const c1 = await engine.runCycle();
  assert.equal(c1.status, 'done', c1.error);
  assert.equal(c1.created, 0, 'our own copies must not look like new mail');
  assert.equal(c1.corrections, 0);
  assert.equal(c1.enqueued, 0);

  // The user takes the "needs reply" label off the first email by hand.
  if (features.customKeywords === false) {
    const folder = 'AI/Needs Reply';
    server.remove(folder, server.uids(folder)[0]!);
  } else {
    const uid = server.uids(inbox)[0]!;
    const label = `${config.labels.keywordPrefix}needs-reply`;
    assert.ok(server.flags(inbox, uid).includes(label));
    server.setFlags(inbox, uid, server.flags(inbox, uid).filter((f) => f !== label));
  }
  const c2 = await engine.runCycle();
  assert.equal(c2.status, 'done', c2.error);
  assert.equal(c2.corrections, 1);
  assert.equal(c2.enqueued, 0);

  const corrected = server.copies(MAILS[0]!.id);
  const undo = await undoRun(ctx, real.runId);
  assert.equal(undo.status, 'done', JSON.stringify(undo.failed));
  assert.deepEqual(undo.failed, []);
  assert.equal(undo.restored, 1);
  assert.deepEqual(undo.skipped.map((s) => s.reason), ['changed-since']);
  assert.deepEqual(server.copies(MAILS[0]!.id), corrected, 'the corrected email is left as the user left it');
  assert.deepEqual(server.copies(MAILS[1]!.id), before[1], 'undo restores the exact previous state');
  assert.deepEqual(server.copies(MAILS[2]!.id), before[2]);

  const quiet = await engine.runCycle();
  assert.equal(quiet.status, 'done', quiet.error);
  assert.equal(quiet.corrections, 0);
  assert.equal(quiet.enqueued, 0);
  const last = await engine.runCycle();
  assert.equal(last.updated, 0);
  assert.ok(!server.commands.includes('EXPUNGE') && !server.commands.includes('CLOSE'));
}

test('worker flow on IMAP', (t) => flow(t, {}));
test('worker flow on IMAP without CONDSTORE', (t) => flow(t, { condstore: false }));
test('worker flow on IMAP without custom keywords', (t) => flow(t, { customKeywords: false }));
test('worker flow on Gmail labels', (t) => flow(t, { gmail: true }));
