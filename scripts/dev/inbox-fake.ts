// Dev only: the dashboard and its Inbox against the in-repo fake JMAP server, with made-up mail.
// Nothing here talks to a real mail server or AI service, and it reads no real environment
// variables: the fake mailbox credentials are generated per run and passed in directly.
// Not part of the Docker image (the Dockerfile copies only src/).
//
//   node scripts/dev/inbox-fake.ts [--port 18090]
//
// Data lives in .test-env/inbox-dev/ (gitignored) and is recreated on every start.
// Stop it with Ctrl+C.

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { startDashboard } from '../../src/dashboard/server.ts';
import { Supervisor } from '../../src/dashboard/supervisor.ts';
import { AgentFakeJmapServer } from '../../test/helpers/agent-fake-jmap.ts';
import { agentRawConfig, TEST_JMAP_PASS_ENV, TEST_JMAP_USER_ENV } from '../../test/helpers/agent-fakes.ts';
import type { FakeAgentProvider, FakeRespondContext, FakeTurnSpec } from '../../src/agent/fake-provider.ts';
import type { AgentRuntime } from '../../src/agent/runtime.ts';
import { Store } from '../../src/store/store.ts';
import { workflowStoreFor } from '../../src/workflows/store.ts';

const ADMIN_PASSWORD = 'dev-inbox-password';
const HOST = '127.0.0.1';

function portArg(): number {
  const i = process.argv.indexOf('--port');
  const p = i >= 0 ? Number(process.argv[i + 1]) : 18090;
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('--port must be 1024..65535');
  return p;
}

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = join(repo, '.test-env', 'inbox-dev');
if (!dir.startsWith(join(repo, '.test-env') + sep)) throw new Error('refusing to use a data dir outside .test-env');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const ZONE = 'Europe/Berlin';
/** Today + n days in ZONE, as YYYY-MM-DD. */
const dayIn = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + n * 86_400_000));
const icsUtc = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** Made-up calendars, events (one weekly, one all-day, one with guests) and an invitation. */
function seedCalendar(s: AgentFakeJmapServer): void {
  s.addCalendar({ id: 'cal2', name: 'Work', color: '#16a34a' });
  s.addCalendar({ id: 'cal3', name: 'Holidays', color: '#d97706', readOnly: true });
  s.addPrincipal({ id: 'p-ann', name: 'Ann Able', email: 'ann@example.test', busy: [{ utcStart: `${dayIn(1)}T09:00:00Z`, utcEnd: `${dayIn(1)}T11:00:00Z` }] });
  const ev = (title: string, day: number, start: string, minutes: number, extra: Record<string, unknown> = {}, calendarId = 'cal1') =>
    s.addEvent({ title, calendarId, js: { start: `${dayIn(day)}T${start}:00`, timeZone: ZONE, duration: `PT${Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)}H` : ''}${minutes % 60 ? `${minutes % 60}M` : ''}`, ...extra } });
  const owner = { '@type': 'Participant', email: s.username, sendTo: { imip: `mailto:${s.username}` }, roles: { owner: true, attendee: true }, participationStatus: 'accepted' };
  ev('Team standup', -7, '09:30', 15, { recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly', byDay: ['mo', 'tu', 'we', 'th', 'fr'].map((d) => ({ '@type': 'NDay', day: d })) }], replyTo: { imip: `mailto:${s.username}` }, participants: { o: owner } }, 'cal2');
  ev('Design review', 0, '11:00', 60, { locations: { l1: { '@type': 'Location', name: 'Room 2' } }, replyTo: { imip: `mailto:${s.username}` }, participants: { o: owner, a: { '@type': 'Participant', name: 'Ann Able', email: 'ann@example.test', sendTo: { imip: 'mailto:ann@example.test' }, roles: { attendee: true }, participationStatus: 'accepted' }, b: { '@type': 'Participant', name: 'Bo Baker', email: 'bo@example.test', sendTo: { imip: 'mailto:bo@example.test' }, roles: { attendee: true }, participationStatus: 'needs-action' } } }, 'cal2');
  ev('Lunch', 0, '12:30', 45);
  ev('Overlapping call', 0, '11:30', 30, {}, 'cal2');
  ev('Dentist', 2, '16:00', 30, { description: 'Made-up appointment.' });
  ev('Late call', 3, '18:00', 60);
  s.addEvent({ title: 'Sample holiday', calendarId: 'cal3', js: { start: `${dayIn(4)}T00:00:00`, duration: 'P1D', showWithoutTime: true } });
  s.addEvent({ title: 'Conference (made up)', js: { start: `${dayIn(8)}T00:00:00`, duration: 'P3D', showWithoutTime: true } });
  const start = new Date(`${dayIn(1)}T13:00:00Z`).toISOString();
  const end = new Date(`${dayIn(1)}T13:30:00Z`).toISOString();
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sample//EN', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:dev-invite-1@sample.example', 'DTSTAMP:20270101T000000Z', `DTSTART:${icsUtc(start)}`, `DTEND:${icsUtc(end)}`, 'SUMMARY:Chat about the sample role', 'LOCATION:https://meet.example/sample', 'SEQUENCE:0', 'ORGANIZER;CN=Recruiting at Sample Co:mailto:jobs@sample.example', `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${s.username}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  s.addEmail({
    subject: 'Invitation: Chat about the sample role',
    from: { name: 'Recruiting at Sample Co', email: 'jobs@sample.example' },
    to: [s.username],
    text: 'You are invited to a made-up chat. The invitation is attached.',
    messageId: '<dev-invite-1@sample.example>',
    attachments: [{ name: 'invite.ics', type: 'text/calendar', content: ics }],
    receivedAt: ago(1),
  });
}

function seed(s: AgentFakeJmapServer): void {
  const receipts = s.addMailbox('Receipts');
  s.addContact({ name: 'Ann Able', emails: ['ann@example.test'] });
  s.addContact({ name: 'Bo Baker', emails: ['bo@example.test'] });
  s.addContact({ name: 'Cy Carter', emails: ['cy@sample.example'] });

  s.addEmail({
    subject: 'Project kickoff',
    from: { name: 'Ann Able', email: 'ann@example.test' },
    to: [s.username],
    text: 'Hi,\n\nCan we meet Monday at 10 to plan the kickoff?\n\nAnn',
    messageId: '<kickoff@example.test>',
    receivedAt: ago(30),
    keywords: ['$seen', '$label:needs-reply'],
  });
  s.addEmail({
    subject: 'Re: Project kickoff',
    from: { name: 'Ann Able', email: 'ann@example.test' },
    to: [s.username],
    cc: [{ name: 'Bo Baker', email: 'bo@example.test' }],
    text: 'Following up on this. Bo can join too.\n\nOn Monday, Owner wrote:\n> Monday works for me.\n> See you then.',
    inReplyTo: ['<kickoff@example.test>'],
    references: ['<kickoff@example.test>'],
    receivedAt: ago(2),
    keywords: ['$label:needs-reply'],
  });
  s.addEmail({
    subject: 'Intro: Cy, meet Owner',
    from: { name: 'Bo Baker', email: 'bo@example.test' },
    to: [s.username, { name: 'Cy Carter', email: 'cy@sample.example' }],
    text: 'Cy, meet Owner. Owner, meet Cy. You two should talk about the fake project.\n\nBo',
    receivedAt: ago(5),
  });
  s.addEmail({
    subject: 'Weekly digest: 5 made-up stories',
    from: { name: 'Sample Weekly', email: 'digest@news.example' },
    to: [s.username],
    text: 'This week: five stories that never happened.',
    html:
      '<h2>Sample Weekly</h2><p>This week: <b>five stories</b> that never happened.</p>' +
      '<p><img src="https://images.news.example/banner.png" alt="Banner"> A remote image, blocked until you show it.</p>' +
      '<p><a href="https://news.example/story/1">Read story one</a></p>',
    headers: { 'List-Unsubscribe': '<mailto:unsubscribe@news.example?subject=unsubscribe>' },
    receivedAt: ago(8),
    keywords: ['$label:newsletters'],
  });
  s.addEmail({
    subject: 'Interview slot for the sample role',
    from: { name: 'Recruiting at Sample Co', email: 'jobs@sample.example' },
    to: [s.username],
    text: 'Would Thursday 14:00 work for a first chat?',
    receivedAt: ago(20),
    keywords: ['$label:career', '$label:interviews', '$flagged'],
  });
  s.addEmail({
    subject: 'Invoice 42',
    from: { email: 'billing@vendor.example' },
    to: [s.username],
    // In the Inbox and copied to Receipts, like a copy filing rule does; shows in the Receipts tab.
    mailboxIds: [s.inboxId, receipts],
    text: 'Your invoice is attached.',
    attachments: [
      { name: 'invoice-42.txt', type: 'text/plain', content: 'Invoice 42\nFake service: 10.00 EUR\n' },
      { name: 'logo.svg', type: 'image/svg+xml', content: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#888"/></svg>' },
    ],
    receivedAt: ago(48),
    keywords: ['$seen'],
  });
  s.addEmail({ subject: 'Old receipt', from: { email: 'shop@vendor.example' }, mailboxId: receipts, text: 'Thanks for your fake order.', receivedAt: ago(200), keywords: ['$seen'] });
  s.addEmail({ subject: 'You won a prize', from: { email: 'winner@spam.example' }, mailboxId: s.junkId, text: 'Not real.', receivedAt: ago(3) });
  for (let i = 1; i <= 60; i++) {
    s.addEmail({
      subject: `Sample notification ${i}`,
      from: { name: 'Sample Alerts', email: 'alerts@sample.example' },
      to: [s.username],
      text: `Made-up notification number ${i}, for scrolling.`,
      receivedAt: ago(50 + i * 6),
      keywords: i % 3 === 0 ? [] : ['$seen'],
    });
  }
}

/**
 * A stand-in AI for the dev server. Every answer says it is fake, so nobody mistakes it for a
 * real model. It looks at the prompt to tell the AI features apart.
 */
function fakeAi(ctx: FakeRespondContext): FakeTurnSpec {
  const text = ctx.messages.map((m) => m.content ?? '').join('\n');
  const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  if (ctx.tools.length > 0) {
    // Ask AI. "demo action" shows a pending action with Allow / Decline.
    const last = ctx.messages[ctx.messages.length - 1];
    if (/demo action/i.test(lastUser) && last.role === 'user') return { content: null, toolCalls: [{ name: 'archive', arguments: { email_id: 'M1' } }] };
    if (last.role === 'tool') return '[Fake AI] I would archive "Project kickoff" for you. Allow or decline it below.';
    return `[Fake AI] This dev server has no real model. You asked: "${lastUser.slice(0, 120)}". Type "demo action" to see an action that waits for your OK.`;
  }
  if (text.includes('You propose one calendar event')) {
    return JSON.stringify({ title: '[Fake AI] Kickoff planning', date: dayIn(3), start: '10:00', durationMinutes: 45, allDay: false, location: '', description: '[Fake AI] Proposed from the conversation; check it.', attendees: ['ann@example.test', 'bo@example.test'] });
  }
  if (text.includes('messages the owner sent')) return '- [Fake AI] Short, friendly sentences\n- [Fake AI] Signs off with "Cheers"';
  if (text.includes('Suggest 3 different short replies')) return JSON.stringify(['[Fake AI] Sounds good, thanks!', '[Fake AI] Let me check and get back to you.', '[Fake AI] Can we talk tomorrow?']);
  if (text.includes('Summarize it as JSON')) return JSON.stringify({ asked: ['[Fake AI] A made-up request from the thread'], decisions: ['[Fake AI] A made-up decision'], deadlines: ['[Fake AI] Friday (made up)'] });
  if (text.includes('The next few words')) return 'and I will follow up (fake)';
  if (text.includes('You edit email text')) return '[Fake AI rewrite] This is placeholder text from the fake model, not a real rewrite.';
  if (text.includes('You write email for the mailbox owner')) {
    const ask = /that does this: ([\s\S]*)$/.exec(text)?.[1]?.trim() ?? '';
    return `Hi,\n\n[Fake AI draft: this dev server has no real model.] You asked for: ${ask.slice(0, 200)}\n\nCheers`;
  }
  return '[Fake AI] Done.';
}

const password = randomBytes(18).toString('base64url');
const server = new AgentFakeJmapServer({ username: 'owner@example.test', password, mdn: true, maxDelayedSend: 7 * 86_400 });
await server.start();
seed(server);
seedCalendar(server);
// Something "sent" for the style guide, and a reply draft the worker "wrote" for Project kickoff.
server.addEmail({ mailboxId: server.sentId, subject: 'Lunch', from: { email: 'owner@example.test' }, to: [{ email: 'bo@example.test' }], text: 'Hey Bo, lunch Tuesday? Cheers, O.', keywords: ['$seen'] });
const devDraftId = server.addEmail({
  mailboxId: server.draftsId,
  keywords: ['$draft', '$seen'],
  subject: 'Re: Project kickoff',
  from: { email: 'owner@example.test' },
  to: [{ email: 'ann@example.test' }],
  text: 'Hi Ann,\n\nMonday works for me. (Made-up draft from the fake worker.)\n\nCheers',
  threadId: 'T1',
});

const raw = agentRawConfig(server, dir);
raw.worker.enabled = false;
raw.timezone = ZONE;
raw.snooze = { enabled: true };
raw.inbox = {
  ai: { autocomplete: true },
  calendar: { meetingLinks: [{ name: 'Zoom', url: 'https://zoom.example/j/123' }], jitsi: { enabled: true } },
  splitTabs: [
    { id: 'inbox', name: 'Inbox', type: 'other' },
    { id: 'needs-reply', name: 'Needs Reply', type: 'label', label: 'needs-reply' },
    { id: 'newsletters', name: 'Newsletters', type: 'label', label: 'newsletters' },
    { id: 'receipts', name: 'Receipts', type: 'folder', folder: ['Receipts'] },
  ],
};
writeFileSync(join(dir, 'config.json'), JSON.stringify(raw, null, 2), 'utf8');

const log = (line: string) => console.log(line);
const sup = new Supervisor({
  configPath: join(dir, 'config.json'),
  baseEnv: { [TEST_JMAP_USER_ENV]: server.username, [TEST_JMAP_PASS_ENV]: password },
  secrets: null,
  log,
});
const dash = await startDashboard({ supervisor: sup, adminPassword: ADMIN_PASSWORD, host: HOST, port: portArg(), log });
await sup.start();

// The fake worker's summary and draft for Project kickoff (the real worker is off here).
{
  const store = new Store(raw.worker.dbPath);
  try {
    store.saveSummary({ emailId: 'M2', contentHash: 'dev', summary: '[Fake AI] Ann is following up on the kickoff and wants a time on Monday.', provider: 'fake', model: 'fake' });
    const runId = store.createRun({ kind: 'sync' });
    const claim = store.claimAutoDraft({ sourceEmailId: 'M2', threadKey: 'thread:T1', messageId: '<dev-draft@example.test>', toText: 'ann@example.test', subject: 'Re: Project kickoff', runId });
    if (claim) store.markAutoDraft(claim.id, { status: 'created', draftEmailId: devDraftId });
    // One sample workflow, not approved: it only logs what it would do.
    const wf = workflowStoreFor(store);
    if (wf.list().length === 0) {
      wf.insert(
        {
          name: 'Newsletters out of the way',
          trigger: { labels: ['newsletters'], rules: [] },
          steps: [{ type: 'mark_read' }, { type: 'archive' }, { type: 'forward', to: ['reading-list@example.test'], note: 'For later.' }],
        },
        Date.now(),
      );
    }
  } finally {
    store.close();
  }
}

// Give every runtime the supervisor makes (it makes a new one when settings change) the fake AI.
const attachFakeAi = () => {
  const mail = (sup as unknown as { mail: { runtime: AgentRuntime } | null }).mail;
  const provider = mail?.runtime.provider as FakeAgentProvider | undefined;
  if (provider && provider.name === 'fake' && !provider.respond) provider.respond = fakeAi;
};
attachFakeAi();
setInterval(attachFakeAi, 500).unref();

console.log('');
console.log(`Fake inbox: ${dash.url}/#/inbox`);
console.log(`Sign in with the dev password: ${ADMIN_PASSWORD}`);
console.log(`Data: ${dir}`);
console.log('All mail is made up. Ctrl+C to stop.');

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await sup.stop().catch(() => undefined);
  await dash.close().catch(() => undefined);
  await server.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
