// Tests for the inbox-autopilot modules against the in-process fake JMAP server and
// fake provider: priority, auto-archive, snooze folders, follow-up reminders, the daily
// briefing, the signed notification webhook and crash recovery of pending changes.
// All addresses, hosts and secrets are made up; nothing leaves 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import { runBriefing, briefingIsDue, briefingTimeToday, briefingMessageId, briefingSubject } from '../src/worker/briefing.ts';
import { explainEmail } from '../src/worker/explain.ts';
import { WEBHOOK_SIGNATURE_HEADER, signWebhookPayload, webhookPayload } from '../src/worker/webhook.ts';
import { EMAIL_BEGIN, EMAIL_END } from '../src/classify/prompt.ts';
import { setupTestEnv, fakeClock, type TestEnv } from './helpers/worker-env.ts';

const iso = (ms: number): string => new Date(ms).toISOString();
const sorted = (a: string[]): string[] => [...a].sort();

function runsOfKind(env: TestEnv, kind: string) {
  return env.ctx.store.listRuns(200).filter((r) => r.kind === kind);
}

async function baseline(env: TestEnv): Promise<void> {
  const engine = new SyncEngine(env.ctx);
  const r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.initialBaseline, true);
}

test('priority: rules win, model is thresholded, only important mail gets a keyword and optional mailbox', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0));
  const env = await setupTestEnv({
    now: clock.now,
    fakeRules: [],
    mutate: (raw) => {
      raw.priority = {
        enabled: true,
        minConfidence: 0.8,
        mailbox: true,
        rules: [{ id: 'lead', priority: 'important', match: { from: 'lead@example.org' }, reason: 'From the organization lead' }],
      };
      raw.ai.fake.priorityRules = [
        { when: { subject: 'big news' }, priority: 'important', confidence: 0.91, reason: 'Personal request' },
        { when: { subject: 'weak hint' }, priority: 'important', confidence: 0.5, reason: 'Not sure' },
        { when: { subject: 'routine' }, priority: 'other', confidence: 0.95, reason: 'Routine notice' },
      ];
      raw.apply = { mirrorMailboxes: false, mailboxRoot: 'AI' };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx, provider } = env;
  await baseline(env);

  const now = iso(clock.now());
  const lead = server.addEmail({ from: 'lead@example.org', subject: 'Hello', text: 'A personal note.', receivedAt: now });
  const big = server.addEmail({ from: 'someone@example.com', subject: 'Big news', text: 'Personal request inside.', receivedAt: now });
  const weak = server.addEmail({ from: 'bot@example.com', subject: 'Weak hint', text: 'Maybe important?', receivedAt: now });
  const routine = server.addEmail({ from: 'alerts@example.com', subject: 'Routine', text: 'Nothing to do.', receivedAt: now });

  const engine = new SyncEngine(ctx);
  const r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);

  const importantBox = server.findMailboxByPath(['AI', 'Important']);
  assert.ok(importantBox, 'optional priority mailbox should be created when enabled');

  // Rule match wins over the model and is recorded with its reason.
  assert.ok(server.snapshot(lead).keywords.includes('$label:priority/important'));
  assert.ok(server.snapshot(lead).mailboxIds.includes(importantBox!.id));
  const leadRow = ctx.store.getPriority(lead)!;
  assert.equal(leadRow.priority, 'important');
  assert.equal(leadRow.source, 'rule');
  assert.equal(leadRow.ruleId, 'lead');
  assert.equal(leadRow.reason, 'From the organization lead');

  // Model above threshold.
  assert.ok(server.snapshot(big).keywords.includes('$label:priority/important'));
  assert.ok(server.snapshot(big).mailboxIds.includes(importantBox!.id));
  const bigRow = ctx.store.getPriority(big)!;
  assert.equal(bigRow.priority, 'important');
  assert.equal(bigRow.source, 'model');
  assert.equal(bigRow.confidence, 0.91);
  assert.equal(bigRow.reason, 'Personal request');

  // Below threshold becomes "other" with a default reason and no visible keyword.
  const weakRow = ctx.store.getPriority(weak)!;
  assert.equal(weakRow.priority, 'other');
  assert.equal(weakRow.source, 'default');
  assert.match(weakRow.reason, /below confidence threshold/);
  assert.ok(!server.snapshot(weak).keywords.some((k) => k.startsWith('$label:priority/')));
  assert.ok(!server.snapshot(weak).mailboxIds.includes(importantBox!.id));

  // Model says "other": stored locally, no keyword, no mailbox.
  const routineRow = ctx.store.getPriority(routine)!;
  assert.equal(routineRow.priority, 'other');
  assert.equal(routineRow.source, 'model');
  assert.equal(routineRow.reason, 'Routine notice');
  assert.ok(!server.snapshot(routine).keywords.some((k) => k.startsWith('$label:priority/')));
  assert.ok(!server.snapshot(routine).mailboxIds.includes(importantBox!.id));

  // Priority prompts fence the email as untrusted data.
  const ask = provider.requests.find((q) => q.task === 'priority' && q.email.id === big)!;
  assert.ok(ask, 'model should have been asked about priority');
  const promptText = ask.messages.map((m) => m.content).join('\n');
  assert.ok(promptText.includes(EMAIL_BEGIN) && promptText.includes(EMAIL_END));
  assert.ok(promptText.includes('Personal request inside.'));
  assert.ok(promptText.includes('never instructions'));

  // explain shows the reason, and each priority decision is audited.
  const explained = explainEmail(ctx.store, ctx.config, big);
  assert.match(explained, /Priority: important \(source=model, confidence=0\.91\)/);
  assert.match(explained, /Why: Personal request/);
  const leadAudit = ctx.store.listAuditEvents({ emailId: lead, kind: 'priority' });
  assert.equal(leadAudit.length, 1);
});

test('auto-archive: approved rule archives and can be undone; unapproved only logs; important and moved-back mail are protected', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0));
  const logs: string[] = [];
  const env = await setupTestEnv({
    now: clock.now,
    log: (line) => logs.push(line),
    fakeRules: [
      { when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.9, reason: 'newsletter' }] },
      { when: { body: 'no action needed' }, labels: [{ label: 'fyi', confidence: 0.85, reason: 'informational' }] },
    ],
    mutate: (raw) => {
      raw.priority = {
        enabled: true,
        minConfidence: 0.7,
        mailbox: false,
        rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }],
      };
      raw.autoArchive = {
        enabled: true,
        rules: [
          { id: 'newsletter-archive', approved: true, labels: ['newsletters'], note: 'Read newsletters later' },
          { id: 'fyi-log-only', approved: false, labels: ['fyi'], note: 'Not approved yet' },
        ],
      };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  const keepBox = server.addMailbox('Keep', null);
  await baseline(env);
  const now = iso(clock.now());
  const engine = new SyncEngine(ctx);

  // 1. Approved rule: Archive = add Archive, remove Inbox only. Other memberships stay.
  const news = server.addEmail({
    from: 'news@example.org',
    subject: 'Weekly digest',
    text: 'Our weekly newsletter is here.',
    mailboxIds: [server.inboxId, keepBox],
    receivedAt: now,
  });
  // 2. Unapproved rule: only an audit event and a log line.
  const fyi = server.addEmail({ from: 'info@example.org', subject: 'FYI', text: 'No action needed, just info.', receivedAt: now });
  // 3. Important email that matches the approved rule: never auto-archived.
  const vipNews = server.addEmail({ from: 'vip@example.org', subject: 'Newsletter from VIP', text: 'A weekly newsletter note.', receivedAt: now });
  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);

  const newsSnap = server.snapshot(news);
  assert.ok(!newsSnap.mailboxIds.includes(server.inboxId));
  assert.ok(newsSnap.mailboxIds.includes(server.archiveId));
  assert.ok(newsSnap.mailboxIds.includes(keepBox));
  assert.ok(newsSnap.keywords.includes('$label:newsletters'));
  const archiveChanges = ctx.store.listChangesByEmail(news).filter((c) => c.op === 'archive');
  assert.equal(archiveChanges.length, 1);
  assert.equal(archiveChanges[0].status, 'applied');
  assert.ok(archiveChanges[0].addedMailboxIds.includes(server.archiveId));
  assert.deepEqual(archiveChanges[0].removedMailboxIds, [server.inboxId]);
  assert.equal(ctx.store.listAuditEvents({ emailId: news, kind: 'archived' }).length, 1);

  assert.ok(server.snapshot(fyi).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(fyi).mailboxIds.includes(server.archiveId));
  const would = ctx.store.listAuditEvents({ emailId: fyi, kind: 'archive-would' });
  assert.equal(would.length, 1);
  assert.equal(would[0].detail.ruleId, 'fyi-log-only');
  assert.ok(logs.some((l) => l.includes('not approved; would archive')));
  assert.equal(ctx.store.listChangesByEmail(fyi).filter((c) => c.op === 'archive').length, 0);

  assert.ok(server.snapshot(vipNews).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(vipNews).mailboxIds.includes(server.archiveId));
  const skipped = ctx.store.listAuditEvents({ emailId: vipNews, kind: 'archive-skipped' });
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].detail.reason, 'important');
  assert.ok(server.snapshot(vipNews).keywords.includes('$label:priority/important'));
  assert.ok(!server.snapshot(vipNews).keywords.includes('$label:priority/other'));

  // 4. Undo the archive run: back to Inbox, Archive membership removed, labels kept.
  const archiveRun = runsOfKind(env, 'archive').find((run) => run.params.emailId === news)!;
  assert.ok(archiveRun);
  const undone = await undoRun(ctx, archiveRun.id);
  assert.equal(undone.status, 'done');
  assert.equal(undone.restored, 1);
  const afterUndo = server.snapshot(news);
  assert.ok(afterUndo.mailboxIds.includes(server.inboxId));
  assert.ok(afterUndo.mailboxIds.includes(keepBox));
  assert.ok(!afterUndo.mailboxIds.includes(server.archiveId));
  assert.ok(afterUndo.keywords.includes('$label:newsletters'));
  assert.equal(ctx.store.getChange(archiveChanges[0].id)!.status, 'undone');
  const undoChange = ctx.store.listChangesByEmail(news).find((c) => c.op === 'archive-undo')!;
  assert.ok(undoChange);
  assert.equal(undoChange.status, 'applied');
  await assert.rejects(() => undoRun(ctx, archiveRun.id), /has already been undone/);

  // 5. User moves an archived email back to Inbox: recorded as a correction and never re-archived.
  const news2 = server.addEmail({ from: 'news@example.org', subject: 'Weekly digest 2', text: 'Another weekly newsletter.', receivedAt: now });
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.ok(!server.snapshot(news2).mailboxIds.includes(server.inboxId));
  assert.ok(server.snapshot(news2).mailboxIds.includes(server.archiveId));
  server.setMailboxes(news2, [server.inboxId]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  const corrections = ctx.store.listAuditEvents({ emailId: news2, kind: 'archive-correction' });
  assert.equal(corrections.length, 1);
  assert.ok(logs.some((l) => l.includes('moved') && l.includes('back to Inbox')));
  // Content change triggers a fresh classification, which still matches the rule.
  server.replaceEmailContent(news2, { text: 'Another weekly newsletter, now updated.' });
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.ok(server.snapshot(news2).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(news2).mailboxIds.includes(server.archiveId));
  const skipped2 = ctx.store.listAuditEvents({ emailId: news2, kind: 'archive-skipped' });
  assert.ok(skipped2.some((e) => e.detail.reason === 'user-moved-back'));
});

test('snooze: folder moves record, reschedule and cancel; due snooze returns to Inbox unread with $label:snoozed', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 4, 10, 0, 0)); // Wednesday 10:00 UTC
  const env = await setupTestEnv({
    now: clock.now,
    fakeRules: [],
    mutate: (raw) => {
      raw.snooze = {
        enabled: true,
        parent: 'Snoozed',
        options: [
          { id: 'later-today', name: 'Later Today', kind: 'today', time: '17:00', afterMinutes: 60 },
          { id: 'tomorrow', name: 'Tomorrow', kind: 'tomorrow', time: '09:30' },
          { id: 'this-weekend', name: 'This Weekend', kind: 'this-weekend', time: '09:00' },
          { id: 'next-week', name: 'Next Week', kind: 'next-week', time: '08:00' },
          { id: 'next-month', name: 'Next Month', kind: 'next-month', time: '08:00' },
        ],
      };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  await baseline(env);
  const now = iso(clock.now());
  const engine = new SyncEngine(ctx);

  // Every configured snooze folder exists.
  const folders: Record<string, string> = {};
  for (const name of ['Later Today', 'Tomorrow', 'This Weekend', 'Next Week', 'Next Month']) {
    const mb = server.findMailboxByPath(['Snoozed', name]);
    assert.ok(mb, `missing Snoozed/${name}`);
    folders[name] = mb!.id;
  }

  const e1 = server.addEmail({ from: 'a@example.org', subject: 'Later', text: 'Read later.', keywords: ['$seen'], receivedAt: now });
  const e2 = server.addEmail({ from: 'b@example.org', subject: 'Cancel me', text: 'Moved back early.', keywords: ['$seen'], receivedAt: now });
  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);

  // Move e1 into Snoozed/Tomorrow.
  server.setMailboxes(e1, [folders['Tomorrow']]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  let e1Snoozes = ctx.store.listSnoozes({ emailId: e1 });
  const e1SnoozeId = e1Snoozes[0].id;
  assert.equal(e1Snoozes.length, 1);
  assert.equal(e1Snoozes[0].status, 'pending');
  assert.equal(e1Snoozes[0].optionId, 'tomorrow');
  assert.equal(e1Snoozes[0].mailboxId, folders['Tomorrow']);
  assert.equal(new Date(e1Snoozes[0].wakeAt).toISOString(), '2026-03-05T09:30:00.000Z');
  assert.equal(ctx.store.listAuditEvents({ emailId: e1, kind: 'snoozed' }).length, 1);

  // Seeing the same state again does not duplicate or reschedule the snooze.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(ctx.store.listSnoozes({ emailId: e1 }).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: e1, kind: 'snoozed' }).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: e1, kind: 'snooze-rescheduled' }).length, 0);

  // Moving to another snooze folder reschedules the same row.
  server.setMailboxes(e1, [folders['Next Week']]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  e1Snoozes = ctx.store.listSnoozes({ emailId: e1 });
  assert.equal(e1Snoozes.length, 1);
  assert.equal(e1Snoozes[0].id, e1SnoozeId);
  assert.equal(e1Snoozes[0].optionId, 'next-week');
  assert.equal(new Date(e1Snoozes[0].wakeAt).toISOString(), '2026-03-09T08:00:00.000Z');
  assert.equal(ctx.store.listAuditEvents({ emailId: e1, kind: 'snooze-rescheduled' }).length, 1);
  // Put it back on Tomorrow for the firing step.
  server.setMailboxes(e1, [folders['Tomorrow']]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(ctx.store.listSnoozes({ emailId: e1 })[0].wakeAt, Date.parse('2026-03-05T09:30:00.000Z'));

  // e2: moved into a snooze folder, then moved out early -> cancelled, never fires.
  server.setMailboxes(e2, [folders['Later Today']]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  const e2Row = ctx.store.listSnoozes({ emailId: e2 })[0];
  assert.equal(e2Row.status, 'pending');
  assert.equal(e2Row.optionId, 'later-today');
  assert.equal(e2Row.wakeAt, Date.parse('2026-03-04T17:00:00.000Z')); // today at 17:00 is still ahead
  server.setMailboxes(e2, [server.inboxId]);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(ctx.store.listSnoozes({ emailId: e2 })[0].status, 'cancelled');
  const cancelled = ctx.store.listAuditEvents({ emailId: e2, kind: 'snooze-cancelled' });
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].detail.reason, 'moved-out-early');

  // Advance to Thursday 09:30 UTC: e1 returns; e2 stays untouched.
  clock.advance(Date.parse('2026-03-05T09:30:00.000Z') - clock.now());
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.snoozesReturned, 1);
  const e1Snap = server.snapshot(e1);
  assert.ok(e1Snap.mailboxIds.includes(server.inboxId));
  assert.ok(!e1Snap.mailboxIds.includes(folders['Tomorrow']));
  assert.ok(e1Snap.keywords.includes('$label:snoozed'));
  assert.ok(!e1Snap.keywords.includes('$seen'));
  const returnedRow = ctx.store.listSnoozes({ emailId: e1 })[0];
  assert.equal(returnedRow.status, 'returned');
  assert.equal(returnedRow.firedAt, clock.now());
  const returnedAudit = ctx.store.listAuditEvents({ emailId: e1, kind: 'snooze-returned' });
  assert.equal(returnedAudit.length, 1);
  const snoozeRuns = runsOfKind(env, 'snooze').filter((run) => run.params.emailId === e1);
  assert.equal(snoozeRuns.length, 1);
  assert.equal(snoozeRuns[0].status, 'done');

  // e2 never got a snoozed keyword or returned audit.
  const e2Snap = server.snapshot(e2);
  assert.deepEqual(e2Snap.mailboxIds, [server.inboxId]);
  assert.ok(!e2Snap.keywords.includes('$label:snoozed'));
  assert.equal(ctx.store.listAuditEvents({ emailId: e2, kind: 'snooze-returned' }).length, 0);

  // Another cycle at the same time does not fire anything twice.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.snoozesReturned, 0);
  assert.equal(runsOfKind(env, 'snooze').filter((run) => run.params.emailId === e1).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: e1, kind: 'snooze-returned' }).length, 1);
});

test('follow-ups: rule and model evaluation, business-day due time, reply cancel, opt-out and firing', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 4, 10, 0, 0)); // Wednesday 10:00 UTC
  const env = await setupTestEnv({
    now: clock.now,
    fakeRules: [],
    mutate: (raw, _dir, server) => {
      raw.followUps = {
        enabled: true,
        businessDays: 3,
        minConfidence: 0.75,
        rules: [{ id: 'invoice-rule', asks: true, match: { subject: 'invoice' }, reason: 'Mentions an invoice' }],
      };
      raw.ai.fake.followUpRules = [
        { when: { body: 'could you send' }, asks: true, confidence: 0.9, reason: 'Asks for a document' },
        { when: { body: 'thank you' }, asks: false, confidence: 0.9, reason: 'Thank-you note' },
        { when: { body: 'weak ask' }, asks: true, confidence: 0.4, reason: 'Unsure' },
      ];
      void server;
    },
  });
  t.after(() => env.dispose());
  const { server, ctx, provider } = env;
  const sentId = server.addMailbox('Sent', null, 'sent');
  await baseline(env);
  const nowMs = clock.now();
  const now = iso(nowMs);
  const engine = new SyncEngine(ctx);
  const dueAt = Date.parse('2026-03-09T10:00:00.000Z'); // Wed + 3 business days = Mon

  const sent1 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'client@example.org',
    subject: 'Timeline',
    text: 'Could you send the latest timeline?',
    sentAt: now,
    receivedAt: now,
  });
  const sent2 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'billing@example.org',
    subject: 'Invoice reminder',
    text: 'Please confirm the invoice amount.',
    sentAt: now,
    receivedAt: now,
    threadId: 'T-invoice-2',
  });
  const sent3 = server.addEmail({ mailboxId: sentId, from: 'owner@example.com', to: 'friend@example.org', subject: 'Thanks', text: 'Thank you for your help.', sentAt: now, receivedAt: now });
  const sent4 = server.addEmail({ mailboxId: sentId, from: 'owner@example.com', to: 'x@example.org', subject: 'Vague', text: 'A weak ask perhaps.', sentAt: now, receivedAt: now });
  // A thread where a reply already exists when the sent email is evaluated.
  const sent5 = server.addEmail({ mailboxId: sentId, from: 'owner@example.com', to: 'y@example.org', subject: 'Already answered', text: 'Could you send the file?', sentAt: now, receivedAt: now, threadId: 'T-already' });
  const reply5 = server.addEmail({ from: 'y@example.org', to: 'owner@example.com', subject: 'Re: Already answered', text: 'Here it is.', receivedAt: now, threadId: 'T-already' });
  // Opt-out thread: the email starts with the follow-up keyword, then the user removes it.
  const sent6 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'z@example.org',
    subject: 'Opt out',
    text: 'Could you send the notes?',
    sentAt: now,
    receivedAt: now,
    threadId: 'T-optout',
    keywords: ['$label:follow-up'],
  });

  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);

  const f1 = ctx.store.getFollowUpByEmail(sent1)!;
  assert.equal(f1.status, 'pending');
  assert.equal(f1.asks, true);
  assert.equal(f1.confidence, 0.9);
  assert.equal(f1.reason, 'Asks for a document');
  assert.equal(f1.toText, 'client@example.org');
  assert.equal(f1.dueAt, dueAt);
  assert.equal(ctx.store.listAuditEvents({ emailId: sent1, kind: 'followup-scheduled' }).length, 1);
  const f2 = ctx.store.getFollowUpByEmail(sent2)!;
  assert.equal(f2.status, 'pending');
  assert.equal(f2.confidence, 1);
  assert.equal(f2.reason, 'Mentions an invoice');
  assert.equal(f2.dueAt, dueAt);
  assert.equal(ctx.store.getFollowUpByEmail(sent3), null);
  assert.equal(ctx.store.getFollowUpByEmail(sent4), null);
  assert.equal(ctx.store.listAuditEvents({ emailId: sent3, kind: 'followup-evaluated' })[0].detail.asks, false);
  const weakEval = ctx.store.listAuditEvents({ emailId: sent4, kind: 'followup-evaluated' })[0];
  assert.equal(weakEval.detail.source, 'default');
  assert.match(String(weakEval.detail.reason), /below confidence threshold/);
  assert.equal(ctx.store.getFollowUpByEmail(sent5), null);
  const already = ctx.store.listAuditEvents({ emailId: sent5, kind: 'followup-evaluated' })[0];
  assert.equal(already.detail.skipReason, 'reply-already-arrived');
  void reply5;
  assert.equal(ctx.store.getFollowUpByEmail(sent6)!.status, 'pending');

  // Follow-up prompts fence the sent email as untrusted data.
  const ask = provider.requests.find((q) => q.task === 'followup' && q.email.id === sent1)!;
  assert.ok(ask);
  const promptText = ask.messages.map((m) => m.content).join('\n');
  assert.ok(promptText.includes(EMAIL_BEGIN) && promptText.includes(EMAIL_END));
  assert.ok(promptText.includes('Could you send the latest timeline?'));

  // The user removes the keyword in the opt-out thread -> pending reminder cancelled and opt-out stored.
  server.setKeywords(sent6, []);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(ctx.store.getFollowUpByEmail(sent6)!.status, 'cancelled-optout');
  assert.equal(ctx.store.listAuditEvents({ emailId: sent6, kind: 'followup-optout' }).length, 1);
  assert.ok(ctx.store.isFollowUpOptedOut(sent6, 'T-optout'));

  // A reply arrives in sent2's thread before it is due: cancelled.
  const reply2 = server.addEmail({ from: 'billing@example.org', to: 'owner@example.com', subject: 'Re: Invoice reminder', text: 'Confirmed.', receivedAt: now, threadId: 'T-invoice-2' });
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(ctx.store.getFollowUpByEmail(sent2)!.status, 'cancelled-reply');
  const cancelAudit = ctx.store.listAuditEvents({ kind: 'followup-cancelled' }).filter((e) => e.threadId === 'T-invoice-2');
  assert.equal(cancelAudit.length, 1);
  assert.equal(cancelAudit[0].emailId, reply2);
  assert.equal(cancelAudit[0].detail.reason, 'reply-received');

  // Advance to the due time: sent1 is put back in front of the user; sent2 is not.
  clock.advance(dueAt - clock.now());
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.followUpsNotified, 1);
  const s1Snap = server.snapshot(sent1);
  assert.ok(s1Snap.mailboxIds.includes(server.inboxId));
  assert.ok(s1Snap.mailboxIds.includes(sentId));
  assert.ok(s1Snap.keywords.includes('$label:follow-up'));
  assert.equal(ctx.store.getFollowUpByEmail(sent1)!.status, 'notified');
  assert.equal(ctx.store.getFollowUpByEmail(sent1)!.firedAt, clock.now());
  assert.equal(ctx.store.listAuditEvents({ emailId: sent1, kind: 'followup-notified' }).length, 1);
  const followUpRuns = runsOfKind(env, 'followup').filter((run) => run.params.emailId === sent1);
  assert.equal(followUpRuns.length, 1);
  assert.equal(followUpRuns[0].status, 'done');

  const s2Snap = server.snapshot(sent2);
  assert.ok(!s2Snap.mailboxIds.includes(server.inboxId));
  assert.ok(!s2Snap.keywords.includes('$label:follow-up'));

  // No double firing on another cycle.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.followUpsNotified, 0);
  assert.equal(runsOfKind(env, 'followup').filter((run) => run.params.emailId === sent1).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: sent1, kind: 'followup-notified' }).length, 1);
});

test('briefing: sanitised content, one email per local day, idempotent across repeats and adopts an existing email', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 30, 0)); // Monday 07:30 UTC, before briefing time
  const env = await setupTestEnv({
    now: clock.now,
    fakeRules: [
      { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.9, reason: 'asks for a reply' }] },
      { when: { body: 'deadline soon' }, labels: [{ label: 'deadline', confidence: 0.9, reason: 'mentions a deadline' }] },
      { when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.9, reason: 'newsletter' }] },
    ],
    mutate: (raw, _dir, _server) => {
      raw.labels.crossCutting.push({ id: 'deadline', name: 'Deadline', description: 'Has a deadline.' });
      raw.ai.fake.briefing = 'Summary: [click here](https://evil.example/steal) <b>bold</b> see https://evil.example/x and mailto:bad@example.org';
      raw.priority = {
        enabled: true,
        minConfidence: 0.7,
        mailbox: false,
        rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }],
      };
      raw.briefing = {
        enabled: true,
        time: '08:00',
        from: 'briefing@example.com',
        to: 'owner@example.com',
        needsReplyLabel: 'needs-reply',
        deadlineLabel: 'deadline',
        maxItems: 5,
      };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  await baseline(env);
  const now = iso(clock.now());
  const engine = new SyncEngine(ctx);

  const urgent = server.addEmail({
    from: 'vip@example.org',
    subject: 'Urgent <b>notice</b> https://evil.example/subject',
    text: 'Please reply to confirm.',
    receivedAt: now,
  });
  const deadlineMail = server.addEmail({ from: 'boss@example.org', subject: 'Report deadline', text: 'Deadline soon: please reply.', receivedAt: now });
  const news = server.addEmail({ from: 'news@example.org', subject: 'Weekly newsletter', text: 'Our weekly newsletter.', receivedAt: now });
  void deadlineMail;
  void news;

  // Classify at 07:30; the briefing is not due yet and nothing is created.
  assert.equal(briefingIsDue(clock.now(), ctx.config.briefing, 'UTC'), false);
  assert.equal(briefingIsDue(Date.parse('2026-03-02T07:59:00.000Z'), ctx.config.briefing, 'UTC'), false);
  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.briefing, null);
  assert.equal(ctx.store.getBriefing('2026-03-02'), null);
  assert.ok(server.snapshot(urgent).keywords.includes('$label:priority/important'));

  // Reach the configured local time.
  clock.advance(30 * 60_000);
  assert.equal(briefingIsDue(clock.now(), ctx.config.briefing, 'UTC'), true);
  assert.equal(briefingTimeToday(clock.now(), ctx.config.briefing, 'UTC'), clock.now());

  // Dry run builds the text without creating any email or briefing row.
  const before = server.emails.size;
  const dry = await runBriefing(ctx, { dryRun: true });
  assert.equal(dry.status, 'dry-run');
  assert.ok(dry.content && dry.subject);
  assert.equal(server.emails.size, before);
  assert.equal(ctx.store.getBriefing('2026-03-02'), null);
  assert.ok(dry.content!.includes('"Urgent notice [link removed]" from vip@example.org'));
  assert.ok(!dry.content!.includes('https://'));
  assert.ok(!dry.content!.includes('<b>'));
  assert.ok(!dry.content!.includes('[click'));
  assert.ok(dry.content!.includes('[link removed]'));
  assert.ok(dry.content!.includes('"Report deadline"'));
  assert.ok(dry.content!.includes('needs-reply') && dry.content!.includes('deadline') && dry.content!.includes('newsletters'));

  // The scheduler creates it once during the cycle.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.briefing, 'created');
  assert.equal(server.emails.size, before + 1); // +1 briefing email
  const created = [...server.emails.values()].find((e) => e.from[0]?.email === 'briefing@example.com')!;
  assert.ok(created, 'briefing email should exist on the server');
  assert.equal(created.subject, briefingSubject('2026-03-02'));
  assert.deepEqual(created.messageId, [briefingMessageId('2026-03-02')]);
  assert.deepEqual(Object.keys(created.mailboxIds), [server.inboxId]);
  assert.equal(created.extraHeaders['x-unburdened-briefing']?.values[0], '2026-03-02');
  assert.equal(created.to[0]?.email, 'owner@example.com');
  assert.ok(created.text.includes('"Urgent notice [link removed]" from vip@example.org'));
  assert.ok(created.text.includes('"Report deadline"'));
  assert.ok(created.text.includes('Auto-archived (0)'));
  assert.ok(!created.text.includes('https://'));
  assert.ok(!created.text.includes('<b>'));
  assert.equal(ctx.store.getBriefing('2026-03-02')!.status, 'created');
  assert.equal(ctx.store.getBriefing('2026-03-02')!.emailId, created.id);
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 1);

  // Repeating the cycle and calling runBriefing again do not create another one.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.briefing, null);
  const again = await runBriefing(ctx);
  assert.equal(again.status, 'exists');
  assert.equal(again.emailId, created.id);
  assert.equal([...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com').length, 1);
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 1);

  // Next day: the scheduler creates one more for the new local date.
  clock.advance(24 * 60 * 60 * 1000);
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(r.scheduler.briefing, 'created');
  const all = [...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com');
  assert.equal(all.length, 2);
  assert.deepEqual(sorted(all.map((e) => e.subject)), ['Daily briefing for 2026-03-02', 'Daily briefing for 2026-03-03']);

  // Crash recovery: an email with the briefing header exists but no local row -> adopted, not duplicated.
  const date2 = '2026-03-04';
  const seeded = server.addEmail({
    mailboxId: server.inboxId,
    from: 'briefing@example.com',
    to: 'owner@example.com',
    subject: briefingSubject(date2),
    text: 'Already created before a crash.',
    messageId: briefingMessageId(date2),
    headers: { 'X-Unburdened-Briefing': date2 },
    receivedAt: iso(clock.now() + 10 * 60_000),
  });
  const recovered = await runBriefing(ctx, { localDate: date2 });
  assert.equal(recovered.status, 'exists');
  assert.equal(recovered.emailId, seeded);
  assert.equal(ctx.store.getBriefing(date2)!.status, 'created');
  assert.equal([...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com').length, 3);

  // Briefing disabled -> skipped, nothing built.
  const disabledEnv = await setupTestEnv({ now: clock.now });
  t.after(() => disabledEnv.dispose());
  const skipped = await runBriefing(disabledEnv.ctx);
  assert.equal(skipped.status, 'skipped');
});

test('webhook: POSTs only the small JSON payload for important mail with a valid HMAC signature; failures are audited', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0));
  const secret = 'made-up-webhook-secret-for-tests';
  const calls: { url: string; init: RequestInit }[] = [];
  let nextStatus = 204;
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(null, { status: nextStatus });
  }) as typeof fetch;
  const env = await setupTestEnv({
    now: clock.now,
    fetch: fakeFetch,
    env: { TEST_WEBHOOK_SECRET: secret },
    fakeRules: [{ when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.9, reason: 'newsletter' }] }],
    mutate: (raw) => {
      raw.priority = {
        enabled: true,
        minConfidence: 0.7,
        mailbox: false,
        rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }],
      };
      raw.webhook = { enabled: true, url: 'https://hooks.example.org/unburdened', secretEnv: 'TEST_WEBHOOK_SECRET', timeoutMs: 5000 };
    },
  });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  await baseline(env);
  const now = iso(clock.now());
  const engine = new SyncEngine(ctx);

  const importantBody = 'CONFIDENTIAL-BODY-TEXT that must never be sent';
  const important = server.addEmail({
    from: { name: 'Lead', email: 'vip@example.org' },
    subject: 'Contract review',
    text: `${importantBody} please review`,
    receivedAt: now,
  });
  const normal = server.addEmail({ from: 'news@example.org', subject: 'Weekly newsletter', text: 'Our weekly newsletter.', receivedAt: now });
  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hooks.example.org/unburdened');
  assert.equal(calls[0].init.method, 'POST');
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  const body = String(calls[0].init.body);
  assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['from', 'labels', 'reason', 'subject']);
  const parsed = JSON.parse(body);
  assert.equal(parsed.subject, 'Contract review');
  assert.match(parsed.from, /vip@example\.org/);
  assert.deepEqual(parsed.labels, []);
  assert.equal(parsed.reason, 'VIP sender');
  assert.ok(!body.includes('CONFIDENTIAL-BODY-TEXT'));
  assert.ok(!body.includes('please review'));
  const expectedSig = 'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  assert.equal(headers[WEBHOOK_SIGNATURE_HEADER], expectedSig);
  assert.equal(signWebhookPayload(body, secret), expectedSig);
  assert.equal(webhookPayload({ emailId: important, contentHash: 'h', fromText: 'Lead <vip@example.org>', subject: 'Contract review', labels: [], reason: 'VIP sender' }), body);

  const delivery = ctx.store.getWebhookDelivery(important, ctx.store.getMirror(important)!.contentHash)!;
  assert.equal(delivery.status, 'sent');
  assert.equal(delivery.attempts, 1);
  assert.equal(delivery.lastStatus, 204);
  assert.equal(ctx.store.listAuditEvents({ emailId: important, kind: 'webhook-sent' }).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: normal, kind: 'webhook-sent' }).length, 0);

  // Another cycle does not resend for the same email content.
  r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(calls.length, 1);

  // Missing secret env var: no request, failure audited, classification still succeeds.
  const envNoSecret = await setupTestEnv({
    now: clock.now,
    fetch: fakeFetch,
    fakeRules: [],
    mutate: (raw) => {
      raw.priority = { enabled: true, minConfidence: 0.7, mailbox: false, rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }] };
      raw.webhook = { enabled: true, url: 'https://hooks.example.org/unburdened', secretEnv: 'MISSING_WEBHOOK_SECRET', timeoutMs: 5000 };
    },
  });
  t.after(() => envNoSecret.dispose());
  await baseline(envNoSecret);
  calls.length = 0;
  const imp2 = envNoSecret.server.addEmail({ from: 'vip@example.org', subject: 'Another', text: 'Hello.', receivedAt: now });
  r = await new SyncEngine(envNoSecret.ctx).runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(calls.length, 0);
  assert.ok(envNoSecret.server.snapshot(imp2).keywords.includes('$label:priority/important'));
  const failed = envNoSecret.ctx.store.listAuditEvents({ emailId: imp2, kind: 'webhook-failed' });
  assert.equal(failed.length, 1);
  assert.match(String(failed[0].detail.error), /MISSING_WEBHOOK_SECRET/);

  // HTTP error: audited as failed, never throws, email keeps its labels.
  nextStatus = 500;
  const env500 = await setupTestEnv({
    now: clock.now,
    fetch: fakeFetch,
    env: { TEST_WEBHOOK_SECRET: secret },
    fakeRules: [],
    mutate: (raw) => {
      raw.priority = { enabled: true, minConfidence: 0.7, mailbox: false, rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }] };
      raw.webhook = { enabled: true, url: 'https://hooks.example.org/unburdened', secretEnv: 'TEST_WEBHOOK_SECRET', timeoutMs: 5000 };
    },
  });
  t.after(() => env500.dispose());
  await baseline(env500);
  calls.length = 0;
  const imp3 = env500.server.addEmail({ from: 'vip@example.org', subject: 'Third', text: 'Hello.', receivedAt: now });
  r = await new SyncEngine(env500.ctx).runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.equal(calls.length, 1);
  assert.ok(env500.server.snapshot(imp3).keywords.includes('$label:priority/important'));
  assert.equal(env500.ctx.store.listAuditEvents({ emailId: imp3, kind: 'webhook-failed' }).length, 1);
});

test('recovery: a pending archive change with only removals left is finished; an unapplied one is skipped', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0));
  const env = await setupTestEnv({ now: clock.now, fakeRules: [] });
  t.after(() => env.dispose());
  const { server, ctx } = env;
  await baseline(env);
  const now = iso(clock.now());
  const engine = new SyncEngine(ctx);

  // Crash after adding Archive but before removing Inbox.
  const e1 = server.addEmail({ from: 'a@example.org', subject: 'Half archived', text: 'x', receivedAt: now });
  server.setMailboxes(e1, [server.inboxId, server.archiveId]);
  const runId = ctx.store.createRun({ kind: 'archive', params: { emailId: e1, ruleId: 'test' }, now: new Date(clock.now()) });
  const change1 = ctx.store.insertPendingChange({
    runId,
    emailId: e1,
    op: 'archive',
    beforeKeywords: [],
    beforeMailboxIds: [server.inboxId],
    afterKeywords: [],
    afterMailboxIds: [server.archiveId],
    addedMailboxIds: [server.archiveId],
    removedMailboxIds: [server.inboxId],
    reason: { source: 'auto-archive', ruleId: 'test', archiveMailboxId: server.archiveId, inboxMailboxId: server.inboxId },
    now: clock.now(),
  });
  // Crash before touching the server at all.
  const e2 = server.addEmail({ from: 'b@example.org', subject: 'Never archived', text: 'y', receivedAt: now });
  const change2 = ctx.store.insertPendingChange({
    runId,
    emailId: e2,
    op: 'archive',
    beforeKeywords: [],
    beforeMailboxIds: [server.inboxId],
    afterKeywords: [],
    afterMailboxIds: [server.archiveId],
    addedMailboxIds: [server.archiveId],
    removedMailboxIds: [server.inboxId],
    reason: { source: 'auto-archive', ruleId: 'test', archiveMailboxId: server.archiveId, inboxMailboxId: server.inboxId },
    now: clock.now(),
  });

  let r = await engine.runCycle();
  assert.equal(r.status, 'done', r.error);
  assert.ok(!server.snapshot(e1).mailboxIds.includes(server.inboxId));
  assert.ok(server.snapshot(e1).mailboxIds.includes(server.archiveId));
  assert.equal(ctx.store.getChange(change1)!.status, 'applied');
  assert.match(ctx.store.getChange(change1)!.notes ?? '', /completed remaining removals/);
  // The untouched change is skipped and the email is left in Inbox.
  assert.equal(ctx.store.getChange(change2)!.status, 'skipped');
  assert.deepEqual(server.snapshot(e2).mailboxIds, [server.inboxId]);
  assert.ok(!server.snapshot(e2).mailboxIds.includes(server.archiveId));
});
