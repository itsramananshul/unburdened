// End-to-end test for the inbox autopilot with a fake clock, the in-process fake JMAP
// server and the fake provider. Covers priority labels, approved auto-archive plus undo,
// an unapproved archive rule that only logs, snooze folders (one fires, one cancelled
// early), follow-up reminders (one fires, one cancelled by a reply), exactly one daily
// briefing per local day, a signed webhook that never carries the email body, and two
// simulated restarts in the middle that must neither lose nor duplicate anything.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import { WEBHOOK_SIGNATURE_HEADER } from '../src/worker/webhook.ts';
import { briefingMessageId, briefingSubject } from '../src/worker/briefing.ts';
import { setupTestEnv, fakeClock } from './helpers/worker-env.ts';

const iso = (ms: number): string => new Date(ms).toISOString();
const sorted = (a: string[]): string[] => [...a].sort();

const SECRET = 'fake-webhook-secret-for-e2e-tests';

test('autopilot end-to-end with fake clock and restarts', async (t) => {
  const clock = fakeClock(Date.UTC(2026, 2, 2, 7, 0, 0)); // Monday 07:00 UTC
  const logs: string[] = [];
  const webhookCalls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k] = String(v);
    webhookCalls.push({ url: String(url), headers, body: String(init?.body ?? '') });
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  const env = await setupTestEnv({
    now: clock.now,
    fetch: fakeFetch,
    env: { TEST_WEBHOOK_SECRET: SECRET },
    log: (line) => logs.push(line),
    fakeRules: [
      { when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.9, reason: 'newsletter' }] },
      { when: { body: 'no action needed' }, labels: [{ label: 'fyi', confidence: 0.9, reason: 'informational' }] },
      { when: { body: 'please reply' }, labels: [{ label: 'needs-reply', confidence: 0.9, reason: 'asks for a reply' }] },
      { when: { body: 'deadline soon' }, labels: [{ label: 'deadline', confidence: 0.9, reason: 'mentions a deadline' }] },
    ],
    mutate: (raw) => {
      raw.apply = { mirrorMailboxes: false, mailboxRoot: 'AI' };
      raw.timezone = 'UTC';
      raw.labels.crossCutting.push({ id: 'deadline', name: 'Deadline', description: 'Contains a due date or deadline.' });
      raw.ai.fake.priorityRules = [{ when: { subject: 'Urgent' }, priority: 'important', confidence: 0.9, reason: 'Urgent request' }];
      raw.ai.fake.followUpRules = [
        { when: { body: 'send the report' }, asks: true, confidence: 0.9, reason: 'Asks for the report' },
        { when: { body: 'thank you' }, asks: false, confidence: 0.9, reason: 'Thank-you note' },
      ];
      raw.ai.fake.briefing = 'Summary: see [offer](https://evil.example/offer) <script>alert(1)</script> and https://evil.example/raw';
      raw.priority = {
        enabled: true,
        minConfidence: 0.75,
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
      raw.followUps = {
        enabled: true,
        businessDays: 3,
        minConfidence: 0.75,
        rules: [{ id: 'explicit-request', asks: true, match: { body: { regex: 'please confirm', flags: 'i' } }, reason: 'Asks for confirmation' }],
      };
      raw.briefing = {
        enabled: true,
        time: '08:00',
        from: 'briefing@example.com',
        to: 'owner@example.com',
        needsReplyLabel: 'needs-reply',
        deadlineLabel: 'deadline',
        maxItems: 10,
      };
      raw.webhook = { enabled: true, url: 'https://hooks.example.org/unburdened', secretEnv: 'TEST_WEBHOOK_SECRET', timeoutMs: 5000 };
    },
  });
  t.after(async () => {
    try {
      env.ctx.store.close();
    } catch {
      /* already closed */
    }
    await env.dispose();
  });

  const { server } = env;
  let ctx = env.ctx;
  const sentId = server.addMailbox('Sent', null, 'sent');

  const runCycle = async () => {
    const r = await new SyncEngine(ctx).runCycle();
    assert.equal(r.status, 'done', r.error);
    return r;
  };
  const auditCount = (emailId: string, kind: string) => ctx.store.listAuditEvents({ emailId, kind }).length;
  const briefingMails = () => [...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com');

  // Baseline starts with an empty mailbox.
  let r = await runCycle();
  assert.equal(r.initialBaseline, true);

  const now = iso(clock.now());
  const A = server.addEmail({ from: 'news@example.org', subject: 'Weekly digest A', text: 'Our weekly newsletter with tips.', receivedAt: now });
  const B = server.addEmail({ from: 'info@example.org', subject: 'FYI B', text: 'No action needed here.', receivedAt: now });
  const C = server.addEmail({ from: 'vip@example.org', subject: 'Contract', text: 'Please reply about the contract.', receivedAt: now });
  const D = server.addEmail({ from: 'vip@example.org', subject: 'Weekly update', text: 'Our weekly newsletter, please reply soon.', receivedAt: now });
  const E = server.addEmail({ from: 'user@example.org', subject: 'Read later E', text: 'Material for later.', keywords: ['$seen'], receivedAt: now });
  const F = server.addEmail({ from: 'user@example.org', subject: 'Cancel later F', text: 'Other material.', keywords: ['$seen'], receivedAt: now });
  const G = server.addEmail({ from: 'news@example.org', subject: 'Weekly digest G', text: 'Our weekly newsletter number two.', receivedAt: now });
  const H = server.addEmail({ from: 'boss@example.org', subject: 'Filing deadline', text: 'Deadline soon: please reply about the filing.', receivedAt: now });
  const S1 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'client@example.org',
    subject: 'Report request',
    text: 'Could you send the report by Friday?',
    sentAt: now,
    receivedAt: now,
    threadId: 'T-s1',
  });
  const S2 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'billing@example.org',
    subject: 'Invoice check',
    text: 'Please confirm the invoice amount.',
    sentAt: now,
    receivedAt: now,
    threadId: 'T-s2',
  });
  const S3 = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'friend@example.org',
    subject: 'Thanks',
    text: 'Thank you for the update.',
    sentAt: now,
    receivedAt: now,
    threadId: 'T-s3',
  });

  // ---- Monday 07:00: classification, priority, archive, follow-up scheduling ----
  r = await runCycle();

  // Approved auto-archive: archived (Archive added, Inbox removed, labels kept).
  let snapA = server.snapshot(A);
  assert.ok(!snapA.mailboxIds.includes(server.inboxId));
  assert.ok(snapA.mailboxIds.includes(server.archiveId));
  assert.ok(snapA.keywords.includes('$label:newsletters'));
  assert.equal(auditCount(A, 'archived'), 1);
  const archiveRunA = ctx.store.listRuns(200).find((run) => run.kind === 'archive' && run.params.emailId === A)!;
  assert.ok(archiveRunA);
  // Undo the archive: A returns to Inbox and leaves Archive.
  const undone = await undoRun(ctx, archiveRunA.id);
  assert.equal(undone.status, 'done');
  assert.equal(undone.restored, 1);
  snapA = server.snapshot(A);
  assert.ok(snapA.mailboxIds.includes(server.inboxId));
  assert.ok(!snapA.mailboxIds.includes(server.archiveId));
  assert.ok(snapA.keywords.includes('$label:newsletters'));
  assert.equal(ctx.store.listChangesByEmail(A).find((c) => c.op === 'archive')!.status, 'undone');
  assert.equal(ctx.store.listChangesByEmail(A).find((c) => c.op === 'archive-undo')!.status, 'applied');

  // Unapproved rule only logs and audits; B stays in Inbox.
  assert.ok(server.snapshot(B).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(B).mailboxIds.includes(server.archiveId));
  assert.equal(auditCount(B, 'archive-would'), 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: B, kind: 'archive-would' })[0].detail.ruleId, 'fyi-log-only');
  assert.ok(logs.some((line) => line.includes('not approved; would archive')));
  assert.equal(ctx.store.listChangesByEmail(B).filter((c) => c.op === 'archive').length, 0);

  // Priority: important mail gets the keyword and stored reason; "other" never gets a keyword.
  const snapC = server.snapshot(C);
  assert.ok(snapC.mailboxIds.includes(server.inboxId));
  assert.ok(snapC.keywords.includes('$label:priority/important'));
  assert.ok(snapC.keywords.includes('$label:needs-reply'));
  const prioC = ctx.store.getPriority(C)!;
  assert.equal(prioC.priority, 'important');
  assert.equal(prioC.source, 'rule');
  assert.equal(prioC.reason, 'VIP sender');
  const snapD = server.snapshot(D);
  assert.ok(snapD.mailboxIds.includes(server.inboxId));
  assert.ok(!snapD.mailboxIds.includes(server.archiveId));
  assert.ok(snapD.keywords.includes('$label:priority/important'));
  assert.ok(snapD.keywords.includes('$label:newsletters'));
  assert.ok(snapD.keywords.includes('$label:needs-reply'));
  assert.equal(auditCount(D, 'archive-skipped'), 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: D, kind: 'archive-skipped' })[0].detail.reason, 'important');
  const snapH = server.snapshot(H);
  assert.ok(snapH.mailboxIds.includes(server.inboxId));
  assert.ok(snapH.keywords.includes('$label:needs-reply'));
  assert.ok(snapH.keywords.includes('$label:deadline'));
  assert.ok(!snapH.keywords.some((k) => k.startsWith('$label:priority/')));
  assert.equal(ctx.store.getPriority(H)!.priority, 'other');
  const snapG = server.snapshot(G);
  assert.ok(!snapG.mailboxIds.includes(server.inboxId));
  assert.ok(snapG.mailboxIds.includes(server.archiveId));
  assert.equal(auditCount(G, 'archived'), 1);

  // Follow-ups scheduled for the sent questions; non-ask not scheduled.
  const f1 = ctx.store.getFollowUpByEmail(S1)!;
  assert.equal(f1.status, 'pending');
  assert.equal(f1.asks, true);
  assert.equal(f1.confidence, 0.9);
  assert.equal(f1.reason, 'Asks for the report');
  assert.equal(f1.toText, 'client@example.org');
  assert.equal(f1.dueAt, Date.parse('2026-03-05T07:00:00.000Z')); // Monday + 3 business days = Thursday
  assert.equal(auditCount(S1, 'followup-scheduled'), 1);
  const f2 = ctx.store.getFollowUpByEmail(S2)!;
  assert.equal(f2.status, 'pending');
  assert.equal(f2.asks, true);
  assert.equal(f2.reason, 'Asks for confirmation');
  assert.equal(f2.dueAt, Date.parse('2026-03-05T07:00:00.000Z'));
  assert.equal(ctx.store.getFollowUpByEmail(S3), null);
  assert.equal(ctx.store.listAuditEvents({ emailId: S3, kind: 'followup-evaluated' })[0].detail.asks, false);
  assert.deepEqual(server.snapshot(S1).mailboxIds, [sentId]);
  assert.deepEqual(server.snapshot(S2).mailboxIds, [sentId]);

  // Webhook: exactly two calls (C and D), valid HMAC signatures, small payloads with no body.
  assert.equal(webhookCalls.length, 2);
  const payloads = webhookCalls.map((call) => {
    assert.equal(call.url, 'https://hooks.example.org/unburdened');
    assert.equal(call.headers['Content-Type'], 'application/json');
    const expected = 'sha256=' + createHmac('sha256', SECRET).update(call.body, 'utf8').digest('hex');
    assert.equal(call.headers[WEBHOOK_SIGNATURE_HEADER], expected);
    const parsed = JSON.parse(call.body);
    assert.deepEqual(Object.keys(parsed).sort(), ['from', 'labels', 'reason', 'subject']);
    assert.equal(parsed.reason, 'VIP sender');
    assert.equal(parsed.from, 'vip@example.org');
    return parsed;
  });
  const bySubject = new Map(payloads.map((p) => [p.subject, p]));
  assert.ok(bySubject.has('Contract'));
  assert.ok(bySubject.has('Weekly update'));
  assert.deepEqual(sorted(bySubject.get('Contract').labels), ['needs-reply']);
  assert.deepEqual(sorted(bySubject.get('Weekly update').labels), ['needs-reply', 'newsletters']);
  for (const call of webhookCalls) {
    assert.ok(!call.body.includes('Please reply about the contract'));
    assert.ok(!call.body.includes('Our weekly newsletter'));
    assert.ok(!call.body.includes('please reply soon'));
  }

  // Nothing scheduled for later has fired yet.
  assert.equal(ctx.store.getBriefing('2026-03-02'), null);
  assert.equal(briefingMails().length, 0);
  assert.equal(ctx.store.listSnoozes().length, 0);

  // ---- Monday 07:05: user moves archived G back to Inbox -> correction ----
  clock.advance(5 * 60_000);
  server.setMailboxes(G, [server.inboxId]);
  await runCycle();
  assert.equal(auditCount(G, 'archive-correction'), 1);
  assert.ok(server.snapshot(G).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(G).mailboxIds.includes(server.archiveId));

  // A content change reclassifies G but still never re-archives it.
  clock.advance(5 * 60_000);
  server.replaceEmailContent(G, { text: 'Our weekly newsletter number two, updated.' });
  await runCycle();
  assert.ok(server.snapshot(G).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(G).mailboxIds.includes(server.archiveId));
  assert.ok(ctx.store.listAuditEvents({ emailId: G, kind: 'archive-skipped' }).some((e) => e.detail.reason === 'user-moved-back'));
  assert.equal(ctx.store.listRuns(200).filter((run) => run.kind === 'archive' && run.params.emailId === G).length, 1);

  // ---- Monday 07:15: move E and F into Snoozed folders ----
  clock.advance(5 * 60_000);
  for (const name of ['Later Today', 'Tomorrow', 'This Weekend', 'Next Week', 'Next Month']) {
    assert.ok(server.findMailboxByPath(['Snoozed', name]), `Snoozed/${name} should exist`);
  }
  const tomorrowId = server.findMailboxByPath(['Snoozed', 'Tomorrow'])!.id;
  const laterTodayId = server.findMailboxByPath(['Snoozed', 'Later Today'])!.id;
  server.setMailboxes(E, [tomorrowId]);
  server.setMailboxes(F, [laterTodayId]);
  await runCycle();
  let eSnooze = ctx.store.listSnoozes({ emailId: E })[0];
  assert.equal(eSnooze.status, 'pending');
  assert.equal(eSnooze.optionId, 'tomorrow');
  assert.equal(eSnooze.mailboxId, tomorrowId);
  assert.equal(eSnooze.wakeAt, Date.parse('2026-03-03T09:30:00.000Z'));
  assert.equal(auditCount(E, 'snoozed'), 1);
  const fSnooze = ctx.store.listSnoozes({ emailId: F })[0];
  assert.equal(fSnooze.status, 'pending');
  assert.equal(fSnooze.optionId, 'later-today');
  assert.equal(fSnooze.wakeAt, Date.parse('2026-03-02T17:00:00.000Z'));

  // ---- Monday 07:20: user moves F out early -> snooze cancelled ----
  clock.advance(5 * 60_000);
  server.setMailboxes(F, [server.inboxId]);
  await runCycle();
  assert.equal(ctx.store.listSnoozes({ emailId: F })[0].status, 'cancelled');
  assert.equal(auditCount(F, 'snooze-cancelled'), 1);
  assert.equal(ctx.store.listSnoozes({ emailId: F })[0].firedAt, null);
  assert.equal(ctx.store.listSnoozes({ emailId: E })[0].status, 'pending');

  // ---- Monday 08:00: daily briefing is created exactly once ----
  clock.advance(40 * 60_000);
  r = await runCycle();
  assert.equal(r.scheduler.briefing, 'created');
  let monBrief = ctx.store.getBriefing('2026-03-02')!;
  assert.equal(monBrief.status, 'created');
  assert.ok(monBrief.emailId);
  let mails = briefingMails();
  assert.equal(mails.length, 1);
  const monMail = mails[0];
  assert.equal(monMail.id, monBrief.emailId);
  assert.ok(monMail.mailboxIds[server.inboxId]);
  assert.equal(monMail.subject, briefingSubject('2026-03-02'));
  assert.ok(monMail.messageId.includes(briefingMessageId('2026-03-02')));
  assert.equal(monMail.extraHeaders['x-unburdened-briefing']?.values[0], '2026-03-02');
  assert.equal(monMail.to[0]?.email, 'owner@example.com');
  const text = monMail.text;
  assert.ok(text.includes('Summary: see offer [link removed]'));
  assert.ok(text.includes('and [link removed]'));
  assert.ok(!text.includes('https://'));
  assert.ok(!text.includes('evil.example'));
  assert.ok(!text.includes('<script'));
  assert.ok(!text.includes('[offer]('));
  assert.ok(text.includes('Important emails (2)'));
  assert.ok(text.includes('"Contract" from vip@example.org'));
  assert.ok(text.includes('"Weekly update" from vip@example.org'));
  assert.ok(text.includes('Needs a reply (3)'));
  assert.ok(text.includes('"Filing deadline" from boss@example.org'));
  assert.ok(text.includes('Upcoming deadlines (1)'));
  assert.ok(text.includes('- newsletters: 3'));
  assert.ok(text.includes('- fyi: 1'));
  assert.ok(text.includes('- needs-reply: 3'));
  assert.ok(text.includes('- deadline: 1'));
  assert.ok(text.includes('Auto-archived (2)'));
  assert.ok(text.includes('"Weekly digest A"') && text.includes('"Weekly digest G"'));
  assert.ok(text.includes('(rule newsletter-archive)'));
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 1);
  assert.equal(webhookCalls.length, 2);

  // ---- Restart 1 (Monday 08:05): nothing lost, nothing duplicated ----
  env.ctx.store.close();
  ctx = env.newContext({ now: clock.now, log: (line) => logs.push(line) });
  env.ctx = ctx;
  clock.advance(5 * 60_000);
  r = await runCycle();
  assert.equal(r.scheduler.briefing, null, 'existing briefing must not be created again');
  assert.equal(briefingMails().length, 1);
  assert.equal(ctx.store.getBriefing('2026-03-02')!.emailId, monMail.id);
  assert.equal(webhookCalls.length, 2, 'webhook deliveries must not repeat after restart');
  assert.ok(server.snapshot(A).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(A).mailboxIds.includes(server.archiveId));
  assert.ok(server.snapshot(G).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(G).mailboxIds.includes(server.archiveId));
  assert.equal(auditCount(B, 'archive-would'), 1);
  assert.equal(ctx.store.listSnoozes({ emailId: E })[0].status, 'pending');
  assert.equal(ctx.store.listSnoozes({ emailId: F })[0].status, 'cancelled');
  assert.equal(ctx.store.getFollowUpByEmail(S1)!.status, 'pending');
  assert.equal(ctx.store.getFollowUpByEmail(S2)!.status, 'pending');
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 1);
  // The briefing email itself must not have been archived or labeled by our rules.
  assert.ok(server.snapshot(monMail.id).mailboxIds.includes(server.inboxId));
  assert.ok(!server.snapshot(monMail.id).mailboxIds.includes(server.archiveId));
  assert.ok(!server.snapshot(monMail.id).keywords.some((k) => k.startsWith('$label:') && !k.startsWith('$label:priority/')));

  // ---- Tuesday 09:30: snooze E returns and Tuesday's briefing is created ----
  clock.advance(Date.parse('2026-03-03T09:30:00.000Z') - clock.now());
  r = await runCycle();
  assert.equal(r.scheduler.snoozesReturned, 1);
  assert.equal(r.scheduler.briefing, 'created');
  const snapE = server.snapshot(E);
  assert.ok(snapE.mailboxIds.includes(server.inboxId));
  assert.ok(!snapE.mailboxIds.includes(tomorrowId));
  assert.ok(snapE.keywords.includes('$label:snoozed'));
  assert.ok(!snapE.keywords.includes('$seen'));
  eSnooze = ctx.store.listSnoozes({ emailId: E })[0];
  assert.equal(eSnooze.status, 'returned');
  assert.equal(eSnooze.firedAt, Date.parse('2026-03-03T09:30:00.000Z'));
  assert.equal(auditCount(E, 'snooze-returned'), 1);
  const snoozeRunsE = ctx.store.listRuns(200).filter((run) => run.kind === 'snooze' && run.params.emailId === E);
  assert.equal(snoozeRunsE.length, 1);
  assert.equal(snoozeRunsE[0].status, 'done');
  // F stays as it was: cancelled early, never marked snoozed.
  const snapF = server.snapshot(F);
  assert.ok(snapF.mailboxIds.includes(server.inboxId));
  assert.ok(!snapF.keywords.includes('$label:snoozed'));
  assert.ok(snapF.keywords.includes('$seen'));
  assert.equal(ctx.store.listSnoozes({ emailId: F })[0].status, 'cancelled');
  // Second briefing exists once for its date.
  assert.equal(ctx.store.getBriefing('2026-03-03')!.status, 'created');
  mails = briefingMails();
  assert.equal(mails.length, 2);
  assert.deepEqual(sorted(mails.map((m) => m.subject)), ['Daily briefing for 2026-03-02', 'Daily briefing for 2026-03-03']);
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 2);
  assert.equal(webhookCalls.length, 2);

  // ---- Tuesday 09:35: reply arrives in S2's thread -> cancels that follow-up only ----
  clock.advance(5 * 60_000);
  const replyS2 = server.addEmail({
    from: 'billing@example.org',
    to: 'owner@example.com',
    subject: 'Re: Invoice check',
    text: 'Confirmed, thank you.',
    receivedAt: iso(clock.now()),
    threadId: 'T-s2',
  });
  r = await runCycle();
  assert.equal(r.scheduler.snoozesReturned, 0);
  assert.equal(r.scheduler.followUpsNotified, 0);
  assert.equal(r.scheduler.briefing, null);
  assert.equal(ctx.store.getFollowUpByEmail(S2)!.status, 'cancelled-reply');
  assert.equal(ctx.store.getFollowUpByEmail(S1)!.status, 'pending');
  const cancelAudits = ctx.store.listAuditEvents({ kind: 'followup-cancelled' }).filter((e) => e.threadId === 'T-s2');
  assert.equal(cancelAudits.length, 1);
  assert.equal(cancelAudits[0].emailId, replyS2);
  assert.equal(cancelAudits[0].detail.reason, 'reply-received');
  assert.ok(!server.snapshot(S2).keywords.includes('$label:follow-up'));
  assert.ok(!server.snapshot(S2).mailboxIds.includes(server.inboxId));
  assert.equal(briefingMails().length, 2);
  assert.equal(webhookCalls.length, 2);

  // ---- Restart 2 (Tuesday 09:35), then Thursday 08:00: follow-up fires, briefing 3 ----
  env.ctx.store.close();
  ctx = env.newContext({ now: clock.now, log: (line) => logs.push(line) });
  env.ctx = ctx;
  clock.advance(Date.parse('2026-03-05T08:00:00.000Z') - clock.now());
  r = await runCycle();
  assert.equal(r.scheduler.followUpsNotified, 1);
  assert.equal(r.scheduler.snoozesReturned, 0);
  assert.equal(r.scheduler.briefing, 'created');
  const snapS1 = server.snapshot(S1);
  assert.ok(snapS1.mailboxIds.includes(sentId));
  assert.ok(snapS1.mailboxIds.includes(server.inboxId));
  assert.ok(snapS1.keywords.includes('$label:follow-up'));
  const f1After = ctx.store.getFollowUpByEmail(S1)!;
  assert.equal(f1After.status, 'notified');
  assert.equal(f1After.firedAt, Date.parse('2026-03-05T08:00:00.000Z'));
  assert.equal(auditCount(S1, 'followup-notified'), 1);
  const followUpRuns = ctx.store.listRuns(200).filter((run) => run.kind === 'followup' && run.params.emailId === S1);
  assert.equal(followUpRuns.length, 1);
  assert.equal(followUpRuns[0].status, 'done');
  // S2 remains cancelled and untouched on the server.
  assert.deepEqual(server.snapshot(S2).mailboxIds, [sentId]);
  assert.ok(!server.snapshot(S2).keywords.includes('$label:follow-up'));
  // Thursday briefing created, one per local date.
  assert.equal(ctx.store.getBriefing('2026-03-05')!.status, 'created');
  mails = briefingMails();
  assert.equal(mails.length, 3);
  assert.deepEqual(sorted(mails.map((m) => m.subject)), [
    'Daily briefing for 2026-03-02',
    'Daily briefing for 2026-03-03',
    'Daily briefing for 2026-03-05',
  ]);
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 3);
  assert.equal(webhookCalls.length, 2);

  // ---- Another cycle at Thursday 08:00: nothing fires or duplicates ----
  r = await runCycle();
  assert.equal(r.scheduler.snoozesReturned, 0);
  assert.equal(r.scheduler.followUpsNotified, 0);
  assert.equal(r.scheduler.briefing, null);
  assert.equal(briefingMails().length, 3);
  assert.equal(ctx.store.listRuns(200).filter((run) => run.kind === 'followup' && run.params.emailId === S1).length, 1);
  assert.equal(ctx.store.listRuns(200).filter((run) => run.kind === 'snooze' && run.params.emailId === E).length, 1);
  assert.equal(ctx.store.listRuns(200).filter((run) => run.kind === 'archive' && run.params.emailId === G).length, 1);
  assert.equal(ctx.store.listAuditEvents({ kind: 'briefing-created' }).length, 3);
  assert.equal(auditCount(S1, 'followup-notified'), 1);
  assert.equal(auditCount(E, 'snooze-returned'), 1);
  assert.equal(webhookCalls.length, 2);
  for (const call of webhookCalls) {
    const expected = 'sha256=' + createHmac('sha256', SECRET).update(call.body, 'utf8').digest('hex');
    assert.equal(call.headers[WEBHOOK_SIGNATURE_HEADER], expected);
  }
  // No email was deleted from the fake server during the whole run: the 11 seeded
  // emails, the one reply and the three briefings are all still present.
  assert.equal(server.emails.size, 15);
});
