// Unit tests for the calendar core: time zones, recurrence, JSCalendar views, availability,
// iCalendar and the settings. No network, no server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { availabilityText, freeRanges, slotsIn, workWindows } from '../src/calendar/availability.ts';
import { defaultCalendarConfig, parseCalendarConfig } from '../src/calendar/config.ts';
import { buildItip, foldLine, parseIcs } from '../src/calendar/ical.ts';
import { eventViews, isOwnEvent, jscalFromInput, parseEventInput, repeatPresetOf, rulesForPreset } from '../src/calendar/jscal.ts';
import { expandRule } from '../src/calendar/recurrence.ts';
import { jitsiUrl } from '../src/calendar/service.ts';
import { localMsToUtc, parseLocal, utcToLocalMs, formatLocal } from '../src/calendar/time.ts';

const BERLIN = 'Europe/Berlin';
const owner = (zone = BERLIN) => ({ emails: new Set(['owner@example.test']), zone });
const at = (iso: string) => Date.parse(iso);

test('time: local wall clock to UTC and back across the spring DST change', () => {
  const before = localMsToUtc(parseLocal('2027-03-27T09:00')!, BERLIN);
  const after = localMsToUtc(parseLocal('2027-03-29T09:00')!, BERLIN);
  assert.equal(new Date(before).toISOString(), '2027-03-27T08:00:00.000Z');
  assert.equal(new Date(after).toISOString(), '2027-03-29T07:00:00.000Z');
  assert.equal(formatLocal(utcToLocalMs(after, BERLIN)), '2027-03-29T09:00:00');
});

test('recurrence: a weekly 09:00 event stays at 09:00 local across a DST change', () => {
  const ev = { id: 'e1', title: 'Standup', start: '2027-03-22T09:00:00', timeZone: BERLIN, duration: 'PT30M', recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly' }] };
  const views = eventViews(ev, owner(), new Map(), at('2027-03-20T00:00:00Z'), at('2027-04-10T00:00:00Z'));
  assert.deepEqual(views.map((v) => v.startLocal), ['2027-03-22T09:00', '2027-03-29T09:00', '2027-04-05T09:00']);
  // The instant moves by an hour in UTC when summer time starts.
  assert.deepEqual(views.map((v) => v.start), ['2027-03-22T08:00:00.000Z', '2027-03-29T07:00:00.000Z', '2027-04-05T07:00:00.000Z']);
  assert.ok(views.every((v) => Date.parse(v.end) - Date.parse(v.start) === 30 * 60_000));
  // Seen from New York the same instances are shown at the right local times there.
  const ny = eventViews(ev, owner('America/New_York'), new Map(), at('2027-03-20T00:00:00Z'), at('2027-04-10T00:00:00Z'));
  assert.deepEqual(ny.map((v) => v.startLocal), ['2027-03-22T04:00', '2027-03-29T03:00', '2027-04-05T03:00']);
});

test('recurrence: count, until, byDay, the 31st of short months, exclusions and overrides', () => {
  const start = parseLocal('2027-01-31T10:00')!;
  const monthly = expandRule(start, { frequency: 'monthly', interval: 1 } as never, { from: start, to: parseLocal('2027-08-01')!, limit: 100 });
  // February, April and June have no 31st: those months are skipped (RFC 5545).
  assert.deepEqual(monthly.map((m) => formatLocal(m).slice(0, 10)), ['2027-01-31', '2027-03-31', '2027-05-31', '2027-07-31']);
  const weekdays = expandRule(parseLocal('2027-01-15T09:00')!, { frequency: 'weekly', byDay: [{ day: 'mo' }, { day: 'we' }], count: 4 } as never, { from: parseLocal('2027-01-01')!, to: parseLocal('2027-12-31')!, limit: 100 });
  // The start always counts as the first instance.
  assert.deepEqual(weekdays.map((m) => formatLocal(m).slice(0, 10)), ['2027-01-15', '2027-01-18', '2027-01-20', '2027-01-25']);
  const until = expandRule(parseLocal('2027-01-01T09:00')!, { frequency: 'daily', until: '2027-01-03T09:00:00' } as never, { from: parseLocal('2027-01-01')!, to: parseLocal('2027-02-01')!, limit: 100 });
  assert.equal(until.length, 3);

  const ev = {
    id: 'e2',
    title: 'Daily',
    start: '2027-01-18T09:00:00',
    timeZone: BERLIN,
    duration: 'PT1H',
    recurrenceRules: [{ frequency: 'daily', count: 5 }],
    recurrenceOverrides: { '2027-01-19T09:00:00': { excluded: true }, '2027-01-20T09:00:00': { start: '2027-01-20T14:00:00', title: 'Daily (moved)' } },
  };
  const v = eventViews(ev, owner(), new Map(), at('2027-01-17T00:00:00Z'), at('2027-01-30T00:00:00Z'));
  assert.deepEqual(v.map((x) => `${x.startLocal} ${x.title}`), ['2027-01-18T09:00 Daily', '2027-01-20T14:00 Daily (moved)', '2027-01-21T09:00 Daily', '2027-01-22T09:00 Daily']);
  assert.equal(v[1].recurrenceId, '2027-01-20T09:00:00');
});

test('all-day events keep their date in every time zone', () => {
  const ev = { id: 'h', title: 'Holiday', start: '2027-03-29T00:00:00', showWithoutTime: true, duration: 'P1D' };
  for (const zone of ['America/Los_Angeles', 'Asia/Tokyo', 'Europe/Berlin', 'Pacific/Kiritimati']) {
    const [v] = eventViews(ev, owner(zone), new Map(), at('2027-03-20T00:00:00Z'), at('2027-04-10T00:00:00Z'));
    assert.equal(v.startLocal, '2027-03-29', zone);
    assert.equal(v.endLocal, '2027-03-30', zone);
    assert.equal(v.allDay, true);
    // The instants are midnight to midnight in that zone.
    assert.equal(formatLocal(utcToLocalMs(Date.parse(v.start), zone)), '2027-03-29T00:00:00', zone);
  }
  // A timeZone on an all-day event is ignored for its dates.
  const odd = { ...ev, timeZone: 'Asia/Tokyo' };
  assert.equal(eventViews(odd, owner('America/Los_Angeles'), new Map(), at('2027-03-20T00:00:00Z'), at('2027-04-10T00:00:00Z'))[0].startLocal, '2027-03-29');
  // An all-day input becomes a floating date with a day count.
  const input = parseEventInput({ title: 'Trip', allDay: true, start: '2027-05-03', end: '2027-05-05' });
  const js = jscalFromInput(input, 'America/Los_Angeles', { email: 'owner@example.test', name: null }, null, 0);
  assert.equal(js.start, '2027-05-03T00:00:00');
  assert.equal(js.duration, 'P3D');
  assert.equal(js.showWithoutTime, true);
  assert.equal(js.timeZone, null);
});

test('editor input: validation, presets, alerts, participants and sequence', () => {
  assert.throws(() => parseEventInput({ title: '', start: '2027-01-20T09:00', end: '2027-01-20T10:00' }), /title/);
  assert.throws(() => parseEventInput({ title: 'x', start: '2027-01-20T10:00', end: '2027-01-20T09:00' }), /after the start/);
  assert.throws(() => parseEventInput({ title: 'x', start: '2027-01-20T09:00', end: '2027-01-20T10:00', attendees: ['not-an-address'] }), /not an email/);
  assert.throws(() => parseEventInput({ title: 'x', start: '2027-01-20T09:00', end: '2027-01-20T10:00', repeat: 'hourly' }), /repeat/);
  const input = parseEventInput({ title: 'Review', start: '2027-01-20T09:00', end: '2027-01-20T10:30', attendees: ['Bob@Example.test', 'bob@example.test'], alerts: [15, 0], repeat: 'weekdays', location: 'Room 1' });
  assert.deepEqual(input.attendees.map((a) => a.email), ['bob@example.test']);
  const js = jscalFromInput(input, BERLIN, { email: 'owner@example.test', name: 'Owner' }, null, 0);
  assert.equal(js.start, '2027-01-20T09:00:00');
  assert.equal(js.timeZone, BERLIN);
  assert.equal(js.duration, 'PT1H30M');
  assert.deepEqual(Object.values(js.alerts).map((a: any) => a.trigger.offset).sort(), ['-PT15M', 'PT0S']);
  assert.equal(js.replyTo.imip, 'mailto:owner@example.test');
  const parts = Object.values(js.participants) as any[];
  assert.equal(parts.find((p) => p.email === 'owner@example.test').roles.owner, true);
  assert.equal(parts.find((p) => p.email === 'bob@example.test').participationStatus, 'needs-action');
  assert.equal(repeatPresetOf(js, parseLocal(js.start)!), 'weekdays');
  assert.equal(isOwnEvent(js, owner()), true);
  assert.equal(isOwnEvent({ ...js, replyTo: { imip: 'mailto:boss@example.test' } }, owner()), false);
  // Changing the time bumps the sequence; changing only the title does not.
  const moved = jscalFromInput({ ...input, start: '2027-01-20T11:00', end: '2027-01-20T12:00' }, BERLIN, { email: 'owner@example.test', name: null }, { ...js, sequence: 2 }, 0);
  assert.equal(moved.sequence, 3);
  const renamed = jscalFromInput({ ...input, title: 'Review 2' }, BERLIN, { email: 'owner@example.test', name: null }, { ...js, sequence: 2 }, 0);
  assert.equal(renamed.sequence, 2);
  for (const p of ['daily', 'weekly', 'biweekly', 'monthly', 'yearly'] as const) {
    const s = parseLocal('2027-01-20T09:00')!;
    assert.equal(repeatPresetOf({ recurrenceRules: rulesForPreset(p, s) }, s), p);
  }
});

test('availability: working hours, buffer around busy events, and the share text', () => {
  const cfg = { ...defaultCalendarConfig(), workDays: [1, 2, 3, 4, 5], workStart: '09:00', workEnd: '17:00' };
  // Friday 2027-01-15 08:00 UTC = 09:00 Berlin.
  const now = at('2027-01-15T08:00:00Z');
  const windows = workWindows(cfg, BERLIN, now, 2);
  // Friday and Monday (the weekend is skipped).
  assert.deepEqual(windows.map((w) => new Date(w.start).toISOString()), ['2027-01-15T08:00:00.000Z', '2027-01-18T08:00:00.000Z']);
  const busy = [{ start: at('2027-01-15T09:00:00Z'), end: at('2027-01-15T10:00:00Z') }]; // 10:00-11:00 Berlin
  const ranges = freeRanges(windows, busy, 30, 15);
  const fmt = (ms: number) => formatLocal(utcToLocalMs(ms, BERLIN)).slice(11, 16);
  assert.deepEqual(ranges.slice(0, 2).map((r) => `${fmt(r.start)}-${fmt(r.end)}`), ['09:00-09:45', '11:15-17:00']);
  // A gap smaller than the meeting is not offered.
  const tight = freeRanges(windows.slice(0, 1), [{ start: at('2027-01-15T08:20:00Z'), end: at('2027-01-15T16:00:00Z') }], 30, 0);
  assert.equal(tight.length, 0);
  const text = availabilityText(ranges, BERLIN, { maxSlots: 3, minutes: 30, link: 'https://meet.jit.si/abc' });
  assert.match(text, /Friday, January 15: 9:00 AM - 9:45 AM, 11:15 AM - 5:00 PM/);
  assert.match(text, /Monday, January 18: 9:00 AM - 5:00 PM/);
  assert.match(text, /Meeting link: https:\/\/meet\.jit\.si\/abc/);
  assert.match(text, /Europe\/Berlin/);
  assert.match(availabilityText([], BERLIN, { maxSlots: 3, minutes: 30 }), /no free time/);
  const slots = slotsIn(ranges, 30, 3);
  assert.deepEqual(slots.map((s) => fmt(s.start)), ['09:00', '11:15', '11:30']);
});

test('jitsi: a random, hard to guess room on the configured server', () => {
  const a = jitsiUrl('https://meet.jit.si');
  const b = jitsiUrl('https://jitsi.example.test/');
  assert.match(a, /^https:\/\/meet\.jit\.si\/[a-z0-9]{20}$/);
  assert.match(b, /^https:\/\/jitsi\.example\.test\/[a-z0-9]{20}$/);
  assert.notEqual(jitsiUrl('https://meet.jit.si'), jitsiUrl('https://meet.jit.si'));
});

test('ical: REQUEST with TZID and VTIMEZONE for repeating events, UTC times otherwise, REPLY with one attendee', () => {
  const base = {
    uid: 'u-1@example.test',
    title: 'Planning; Q1, draft',
    start: '2027-03-22T09:00:00',
    timeZone: BERLIN,
    duration: 'PT1H',
    participants: {
      o: { email: 'owner@example.test', roles: { owner: true, attendee: true }, participationStatus: 'accepted' },
      b: { email: 'bob@example.test', name: 'Bob, B.', roles: { attendee: true }, participationStatus: 'needs-action' },
    },
    replyTo: { imip: 'mailto:owner@example.test' },
  };
  const once = buildItip(base, { method: 'REQUEST', ownerZone: BERLIN, now: 0 });
  assert.match(once, /METHOD:REQUEST\r\n/);
  assert.match(once, /DTSTART:20270322T080000Z\r\n/);
  assert.match(once, /DTEND:20270322T090000Z\r\n/);
  assert.match(once, /SUMMARY:Planning\\; Q1\\, draft\r\n/);
  assert.match(once, /ORGANIZER:mailto:owner@example.test/);
  assert.match(once.replace(/\r\n /g, ''), /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN="Bob, B.":mailto:bob@example.test/);
  assert.ok(once.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
  const weekly = buildItip({ ...base, recurrenceRules: [{ frequency: 'weekly', byDay: [{ day: 'mo' }] }] }, { method: 'REQUEST', ownerZone: BERLIN, now: 0 });
  assert.match(weekly, /BEGIN:VTIMEZONE\r\nTZID:Europe\/Berlin/);
  assert.match(weekly, /DTSTART;TZID=Europe\/Berlin:20270322T090000/);
  assert.match(weekly, /RRULE:FREQ=WEEKLY;BYDAY=MO/);
  const back = parseIcs(weekly, BERLIN)!;
  assert.equal(back.method, 'request');
  assert.equal(back.title, 'Planning; Q1, draft');
  assert.equal(back.start, '2027-03-22T09:00:00');
  assert.equal(back.timeZone, BERLIN);
  assert.equal(back.duration, 'PT1H');
  const reply = buildItip(base, { method: 'REPLY', ownerZone: BERLIN, now: 0, replyFrom: { email: 'bob@example.test', name: null, status: 'accepted' } });
  assert.match(reply, /METHOD:REPLY/);
  assert.equal(reply.match(/^ATTENDEE/gm)?.length, 1);
  assert.match(reply, /ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@example.test/);
  const allDay = buildItip({ uid: 'd', title: 'Off', start: '2027-05-03T00:00:00', showWithoutTime: true, duration: 'P2D' }, { method: 'REQUEST', ownerZone: BERLIN, now: 0 });
  assert.match(allDay, /DTSTART;VALUE=DATE:20270503\r\nDTEND;VALUE=DATE:20270505/);
  assert.equal(foldLine('x'.repeat(80)), `${'x'.repeat(75)}\r\n ${'x'.repeat(5)}`);
});

test('ical: reading an invitation from another program', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:abc@other.test', 'SUMMARY:Lunch', 'DTSTART;TZID=America/New_York:20270120T120000', 'DTEND;TZID=America/New_York:20270120T130000',
    'ORGANIZER;CN=Alice:mailto:alice@other.test', 'ATTENDEE;PARTSTAT=NEEDS-ACTION;CN="Owner":mailto:owner@example.test', 'LOCATION:Cafe\\, Main St', 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n');
  const ev = parseIcs(ics, BERLIN)!;
  assert.equal(ev.uid, 'abc@other.test');
  assert.equal(ev.duration, 'PT1H');
  assert.equal(ev.replyTo.imip, 'mailto:alice@other.test');
  const [v] = eventViews({ ...ev, id: 'x' }, owner(), new Map(), at('2027-01-01T00:00:00Z'), at('2027-02-01T00:00:00Z'));
  assert.equal(v.startLocal, '2027-01-20T18:00');
  assert.equal(v.location, 'Cafe, Main St');
  assert.equal(v.organizer?.email, 'alice@other.test');
  assert.equal(v.myStatus, 'needs-action');
  assert.equal(v.own, false);
  assert.equal(parseIcs('not a calendar', BERLIN), null);
});

test('config: inbox.calendar settings are checked', () => {
  const errors: string[] = [];
  const warnings: string[] = [];
  const cfg = parseCalendarConfig(
    { workDays: [5, 1, 1], workStart: '08:30', workEnd: '16:00', meetingMinutes: 45, meetingLinks: [{ name: 'Zoom', url: 'https://zoom.example.test/j/1' }], jitsi: { enabled: true, serverUrl: 'https://jitsi.example.test/' }, extra: 1 },
    errors,
    warnings,
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(cfg.workDays, [1, 5]);
  assert.equal(cfg.jitsi.serverUrl, 'https://jitsi.example.test');
  assert.match(warnings.join(), /inbox\.calendar\.extra/);
  const bad: string[] = [];
  parseCalendarConfig({ workStart: '18:00', workEnd: '09:00', meetingLinks: [{ name: 'x', url: 'http://plain.test' }], jitsi: { serverUrl: 'ftp://x' }, workDays: [0] }, bad, []);
  assert.equal(bad.length, 4);
});
