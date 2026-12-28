// CLI tests for the autopilot commands: snoozes, followups, briefing, archive-rules
// and the expanded check-config/explain output. Uses the in-process fake JMAP server
// and the fake provider only; nothing leaves 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, type CliIO } from '../src/cli.ts';
import { parseConfig, type AppConfig, type EnvMap, type FakeRuleConfig } from '../src/config.ts';
import { SyncEngine } from '../src/worker/sync.ts';
import { undoRun } from '../src/worker/undo.ts';
import type { WorkerContext } from '../src/worker/context.ts';
import { FakeJmapServer } from './helpers/fake-jmap-server.ts';
import {
  baseRawConfig,
  fakeClock,
  fakeProviderFor,
  makeContext,
  TEST_JMAP_PASS_ENV,
  TEST_JMAP_USER_ENV,
} from './helpers/worker-env.ts';
import { cleanupDir, makeTempDir, randomSecret } from './helpers/tmp.ts';

const iso = (ms: number): string => new Date(ms).toISOString();
const SECRET = 'fake-webhook-secret-cli-test';

interface Captured {
  io: CliIO;
  out: string;
  err: string;
}

function fakeIo(env: EnvMap = {}): Captured {
  const c: Captured = {
    out: '',
    err: '',
    io: {
      stdout: (s) => {
        c.out += s;
      },
      stderr: (s) => {
        c.err += s;
      },
      env: { ...env },
    },
  };
  return c;
}

interface CliEnv {
  dir: string;
  server: FakeJmapServer;
  configPath: string;
  config: AppConfig;
  ctx: WorkerContext;
  clock: ReturnType<typeof fakeClock>;
  envMap: EnvMap;
  close(): Promise<void>;
}

async function setupCli(opts: {
  fakeRules?: FakeRuleConfig[];
  mutate?: (raw: Record<string, any>, server: FakeJmapServer) => void;
  start?: number;
  extraEnv?: EnvMap;
  fetch?: typeof fetch;
  logs?: string[];
} = {}): Promise<CliEnv> {
  const dir = makeTempDir('autopilot-cli');
  const creds = { username: 'worker@example.test', password: randomSecret() };
  const server = new FakeJmapServer(creds);
  await server.start();
  try {
    const raw = baseRawConfig(server, dir, opts.fakeRules ?? []);
    opts.mutate?.(raw, server);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(raw, null, 2), 'utf8');
    const config = parseConfig(raw, { configPath, baseDir: dir });
    const clock = fakeClock(opts.start ?? Date.UTC(2026, 2, 4, 10, 0, 0));
    const envMap: EnvMap = {
      ...opts.extraEnv,
      [TEST_JMAP_USER_ENV]: creds.username,
      [TEST_JMAP_PASS_ENV]: creds.password,
    };
    const ctx = makeContext(config, creds, {
      provider: fakeProviderFor(config),
      env: envMap,
      now: clock.now,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.logs ? { log: (line: string) => opts.logs!.push(line) } : {}),
    });
    return {
      dir,
      server,
      configPath,
      config,
      ctx,
      clock,
      envMap,
      async close() {
        ctx.store.close();
        await server.stop();
        cleanupDir(dir);
      },
    };
  } catch (err) {
    await server.stop();
    cleanupDir(dir);
    throw err;
  }
}

async function runCycle(ctx: WorkerContext): Promise<void> {
  const r = await new SyncEngine(ctx).runCycle();
  assert.equal(r.status, 'done', r.error);
}

async function baseline(ctx: WorkerContext): Promise<void> {
  await runCycle(ctx);
}

test('cli snoozes/followups: list recorded rows, filter by status and validate flags', async (t) => {
  const env = await setupCli({
    mutate: (raw) => {
      raw.apply.mirrorMailboxes = false;
      raw.snooze = {
        enabled: true,
        parent: 'Snoozed',
        options: [
          { id: 'later-today', name: 'Later Today', kind: 'today', time: '17:00', afterMinutes: 60 },
          { id: 'tomorrow', name: 'Tomorrow', kind: 'tomorrow', time: '09:30' },
        ],
      };
      raw.followUps = { enabled: true, businessDays: 3, minConfidence: 0.75, rules: [] };
      raw.ai.fake.followUpRules = [{ when: { body: 'could you send' }, asks: true, confidence: 0.9, reason: 'Asks for a document' }];
    },
  });
  t.after(() => env.close());
  const { server, ctx, configPath, envMap, clock } = env;
  const sentId = server.addMailbox('Sent', null, 'sent');
  await baseline(ctx);
  const now = iso(clock.now());
  const inboxMail = server.addEmail({ from: 'someone@example.org', subject: 'Read later', text: 'Nothing urgent.', receivedAt: now });
  const sentMail = server.addEmail({
    mailboxId: sentId,
    from: 'owner@example.com',
    to: 'client@example.org',
    subject: 'Timeline request',
    text: 'Could you send the timeline?',
    sentAt: now,
    receivedAt: now,
  });
  await runCycle(ctx);

  const tomorrowId = server.findMailboxByPath(['Snoozed', 'Tomorrow'])!.id;
  server.setMailboxes(inboxMail, [tomorrowId]);
  await runCycle(ctx);
  ctx.store.close();

  const snoozes = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'snoozes'], snoozes.io), 0);
  assert.equal(snoozes.err, '');
  assert.match(snoozes.out, /^Snoozes \(1\):\n/);
  assert.ok(snoozes.out.includes(`pending email=${inboxMail} option=tomorrow wakeAt=2026-03-05T09:30:00.000Z mailbox=${tomorrowId} subject="Read later"`));

  const none = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'snoozes', '--status', 'returned'], none.io), 0);
  assert.equal(none.out, 'No snoozes recorded.\n');

  const badStatus = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'snoozes', '--status', 'bogus'], badStatus.io), 2);
  assert.match(badStatus.err, /error: --status must be one of pending, firing, returned, cancelled, gone/);

  const badLimit = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'snoozes', '--limit', '0'], badLimit.io), 2);
  assert.match(badLimit.err, /error: --limit must be a positive integer/);

  const followups = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'followups'], followups.io), 0);
  assert.equal(followups.err, '');
  assert.match(followups.out, /^Follow-ups \(1\):\n/);
  assert.ok(
    followups.out.includes(
      `pending email=${sentMail} dueAt=2026-03-09T10:00:00.000Z asks=yes confidence=0.9 to=client@example.org subject="Timeline request" reason="Asks for a document"`,
    ),
  );

  const noFollowups = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'followups', '--status', 'notified'], noFollowups.io), 0);
  assert.equal(noFollowups.out, 'No follow-ups recorded.\n');

  const badFollowupStatus = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'followups', '--status', 'nope'], badFollowupStatus.io), 2);
  assert.match(badFollowupStatus.err, /error: --status must be one of pending, firing, notified/);

  const badFollowupLimit = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'followups', '--limit', 'x'], badFollowupLimit.io), 2);
  assert.match(badFollowupLimit.err, /error: --limit must be a positive integer/);

  const extraArg = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'followups', 'extra'], extraArg.io), 2);
  assert.match(extraArg.err, /error: unexpected argument "extra"/);
});

test('cli briefing: requires --now, dry-run previews without saving, --now creates once, disabled skips', async (t) => {
  const env = await setupCli({
    start: Date.UTC(2026, 2, 2, 7, 0, 0),
    mutate: (raw) => {
      raw.apply.mirrorMailboxes = false;
      raw.ai.fake.briefing = 'Summary text [link](https://evil.example/x) <b>bold</b> and mailto:bad@example.org';
      raw.briefing = {
        enabled: true,
        time: '08:00',
        from: 'briefing@example.com',
        to: 'owner@example.com',
        needsReplyLabel: 'needs-reply',
        deadlineLabel: 'urgent',
        maxItems: 5,
      };
    },
  });
  t.after(() => env.close());
  const { server, ctx, configPath, envMap } = env;
  await baseline(ctx);
  ctx.store.close();
  const seeded = server.emails.size;

  const missingNow = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'briefing'], missingNow.io), 2);
  assert.match(missingNow.err, /usage: unburdened briefing --now \[--dry-run\]/);

  const dry = fakeIo(envMap);
  const dryCode = await runCli(['--config', configPath, 'briefing', '--now', '--dry-run'], dry.io);
  assert.equal(dryCode, 0, `stderr: ${dry.err}\nstdout: ${dry.out}`);
  assert.equal(dry.err, '');
  assert.match(dry.out, /Briefing for \d{4}-\d{2}-\d{2} \(dry run; nothing was created\)/);
  assert.ok(dry.out.includes('Subject: Daily briefing for '));
  assert.ok(dry.out.includes('Summary text link [link removed]  bold  and [link removed]'));
  assert.ok(!dry.out.includes('https://'));
  assert.ok(!dry.out.includes('<b>'));
  assert.equal(server.emails.size, seeded, 'dry run must not create an email');
  assert.equal([...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com').length, 0);

  const created = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'briefing', '--now'], created.io), 0);
  assert.equal(created.err, '');
  assert.match(created.out, /Briefing for \d{4}-\d{2}-\d{2} \[created\]/);
  assert.match(created.out, /email: M\d+/);
  const briefingMails = [...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com');
  assert.equal(briefingMails.length, 1);
  assert.equal(Object.keys(briefingMails[0].mailboxIds)[0], server.inboxId);
  assert.ok(briefingMails[0].subject.startsWith('Daily briefing for '));
  assert.ok(briefingMails[0].text.includes('Summary text link [link removed]'));

  const again = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'briefing', '--now'], again.io), 0);
  assert.match(again.out, /Briefing for \d{4}-\d{2}-\d{2} \[exists\]/);
  assert.equal([...server.emails.values()].filter((e) => e.from[0]?.email === 'briefing@example.com').length, 1);

  // Disabled briefing: skipped, exit 0, nothing built.
  const disabled = await setupCli({ mutate: (raw) => { raw.apply.mirrorMailboxes = false; } });
  t.after(() => disabled.close());
  await baseline(disabled.ctx);
  disabled.ctx.store.close();
  const skipped = fakeIo(disabled.envMap);
  assert.equal(await runCli(['--config', disabled.configPath, 'briefing', '--now'], skipped.io), 0);
  assert.match(skipped.out, /Briefing skipped for \d{4}-\d{2}-\d{2}: .*disabled/);
  assert.equal(disabled.server.emails.size, 0);
});

test('cli archive-rules/explain/check-config: shows approved and log-only rules, skips protected mail, shows priority reason', async (t) => {
  const logs: string[] = [];
  const webhookCalls: string[] = [];
  const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    webhookCalls.push(String(url));
    void init;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const env = await setupCli({
    start: Date.UTC(2026, 2, 2, 7, 0, 0),
    logs,
    fetch: fakeFetch,
    extraEnv: { TEST_WEBHOOK_SECRET: SECRET },
    fakeRules: [
      { when: { body: 'weekly newsletter' }, labels: [{ label: 'newsletters', confidence: 0.9, reason: 'newsletter' }] },
      { when: { body: 'no action needed' }, labels: [{ label: 'fyi', confidence: 0.9, reason: 'informational' }] },
    ],
    mutate: (raw) => {
      raw.apply.mirrorMailboxes = false;
      raw.priority = {
        enabled: true,
        minConfidence: 0.75,
        mailbox: false,
        rules: [{ id: 'vip', priority: 'important', match: { from: 'vip@example.org' }, reason: 'VIP sender' }],
      };
      raw.autoArchive = {
        enabled: true,
        rules: [
          { id: 'newsletter-archive', approved: true, labels: ['newsletters'], note: 'Read later' },
          { id: 'fyi-archive', approved: false, labels: ['fyi'], note: 'Not approved yet' },
        ],
      };
      raw.snooze = { enabled: true, parent: 'Snoozed', options: [{ id: 'tomorrow', name: 'Tomorrow', kind: 'tomorrow', time: '09:30' }] };
      raw.followUps = { enabled: true, businessDays: 3, minConfidence: 0.75, rules: [] };
      raw.briefing = {
        enabled: true,
        time: '08:00',
        from: 'briefing@example.com',
        to: 'owner@example.com',
        needsReplyLabel: 'needs-reply',
        deadlineLabel: 'urgent',
        maxItems: 5,
      };
      raw.webhook = { enabled: true, url: 'https://hooks.example.org/unburdened', secretEnv: 'TEST_WEBHOOK_SECRET', timeoutMs: 5000 };
    },
  });
  t.after(() => env.close());
  const { server, ctx, configPath, envMap, clock } = env;
  await baseline(ctx);
  const now = iso(clock.now());
  const restored = server.addEmail({ from: 'news@example.org', subject: 'Digest one', text: 'Our weekly newsletter.', receivedAt: now });
  const important = server.addEmail({ from: 'vip@example.org', subject: 'Digest VIP', text: 'Our weekly newsletter from the lead.', receivedAt: now });
  const movedBack = server.addEmail({ from: 'news@example.org', subject: 'Digest moved back', text: 'Another weekly newsletter.', receivedAt: now });
  const fyiMail = server.addEmail({ from: 'info@example.org', subject: 'Info only', text: 'No action needed here.', receivedAt: now });
  await runCycle(ctx);

  assert.ok(!server.snapshot(restored).mailboxIds.includes(server.inboxId));
  const restoredRun = ctx.store.listRuns(100).find((r) => r.kind === 'archive' && r.params.emailId === restored)!;
  assert.ok(restoredRun);
  const undone = await undoRun(ctx, restoredRun.id);
  assert.equal(undone.status, 'done');
  assert.ok(server.snapshot(restored).mailboxIds.includes(server.inboxId));

  // User moves an archived newsletter back to Inbox -> correction recorded.
  assert.ok(!server.snapshot(movedBack).mailboxIds.includes(server.inboxId));
  server.setMailboxes(movedBack, [server.inboxId]);
  await runCycle(ctx);
  assert.equal(ctx.store.listAuditEvents({ emailId: movedBack, kind: 'archive-correction' }).length, 1);
  assert.equal(ctx.store.listAuditEvents({ emailId: important, kind: 'archive-skipped' })[0].detail.reason, 'important');
  ctx.store.close();

  const rules = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'archive-rules'], rules.io), 0);
  assert.equal(rules.err, '');
  assert.ok(rules.out.includes('Auto-archive: enabled'));
  assert.ok(rules.out.includes('Rule "newsletter-archive" [APPROVED] labels=newsletters note="Read later"'));
  assert.ok(rules.out.includes('would archive 1 email(s):'));
  const approvedBlock = rules.out.slice(rules.out.indexOf('Rule "newsletter-archive"'), rules.out.indexOf('Rule "fyi-archive"'));
  assert.ok(approvedBlock.includes(`[${restored}] "Digest one"`), 'restored newsletter should be listed as would-archive');
  assert.ok(approvedBlock.includes(`[${important}] "Digest VIP": important`));
  assert.ok(approvedBlock.includes(`[${movedBack}] "Digest moved back": moved back to Inbox by user after auto-archive`));
  assert.ok(!approvedBlock.includes(`[${fyiMail}]`));
  assert.ok(rules.out.includes('Rule "fyi-archive" [NOT APPROVED - logs only] labels=fyi note="Not approved yet"'));
  const logOnlyBlock = rules.out.slice(rules.out.indexOf('Rule "fyi-archive"'));
  assert.ok(logOnlyBlock.includes('would archive (log only) 1 email(s):'));
  assert.ok(logOnlyBlock.includes(`[${fyiMail}] "Info only"`));
  // archive-rules is local only: no webhook or JMAP calls beyond what sync made.
  assert.equal(webhookCalls.length, 1, 'only the important email should have triggered one webhook during sync');

  const explained = fakeIo(envMap);
  assert.equal(await runCli(['--config', configPath, 'explain', important], explained.io), 0);
  assert.ok(explained.out.includes('Priority: important (source=rule, confidence=1, rule=vip)'));
  assert.ok(explained.out.includes('Why: VIP sender'));

  const check = fakeIo({ ...envMap, TEST_WEBHOOK_SECRET: SECRET });
  assert.equal(await runCli(['--config', configPath, 'check-config'], check.io), 0);
  assert.equal(check.err, '');
  assert.ok(check.out.includes('Mailboxes: mirroring disabled; keywords "$label:<label>" only'));
  assert.ok(check.out.includes('Priority: enabled (min confidence 0.75, rules: 1, important mailbox: off; keyword $label:priority/important)'));
  assert.ok(check.out.includes('Auto-archive: enabled, rules: 2 (1 approved, 1 log-only)'));
  assert.ok(check.out.includes('Snooze: enabled, folder "Snoozed", options: 1, timezone UTC'));
  assert.ok(check.out.includes('Follow-ups: enabled, 3 business day(s), min confidence 0.75, rules: 0'));
  assert.ok(check.out.includes('Briefing: enabled daily at 08:00 (UTC), from briefing@example.com to owner@example.com'));
  assert.ok(check.out.includes('Webhook: enabled, url https://hooks.example.org/unburdened, secret env TEST_WEBHOOK_SECRET'));
  assert.ok(check.out.includes('Env TEST_WEBHOOK_SECRET (Webhook HMAC signing secret): set'));
  assert.ok(!check.out.includes(SECRET), 'secret value must never be printed');
  assert.ok(!check.err.includes(SECRET));

  const envNoSecret = { ...envMap };
  delete envNoSecret.TEST_WEBHOOK_SECRET;
  const noSecret = fakeIo(envNoSecret);
  assert.equal(await runCli(['--config', configPath, 'check-config'], noSecret.io), 1);
  assert.ok(noSecret.out.includes('Env TEST_WEBHOOK_SECRET (Webhook HMAC signing secret): MISSING'));
});
