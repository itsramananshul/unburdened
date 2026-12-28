// Unit tests for the local-time helpers used by snoozes, follow-ups and the briefing.
// All times are fixed instants in made-up calendars; no real waiting, no system clock.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addBusinessDays,
  addCalendarDays,
  computeSnoozeWakeAt,
  localDateKey,
  localParts,
  localTimeToMs,
  nextAt,
  parseTimeOfDay,
  todayAt,
} from '../src/worker/time.ts';

const ISO = (ms: number): string => new Date(ms).toISOString();

test('time: local parts and date keys respect the configured timezone', () => {
  const t = Date.UTC(2026, 2, 2, 20, 0, 0); // Monday 2026-03-02 20:00 UTC
  assert.equal(localDateKey(t, 'UTC'), '2026-03-02');
  assert.equal(localDateKey(t, 'Asia/Kolkata'), '2026-03-03'); // +05:30 -> 01:30 next day
  const p = localParts(t, 'Asia/Kolkata');
  assert.deepEqual({ y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute, wd: p.weekday }, { y: 2026, m: 3, d: 3, h: 1, min: 30, wd: 2 });
  // A fixed-offset zone on the other side of UTC.
  assert.equal(localDateKey(t, 'America/Los_Angeles'), '2026-03-02');
  assert.equal(localParts(t, 'America/Los_Angeles').hour, 12);
});

test('time: parseTimeOfDay and calendar arithmetic', () => {
  assert.deepEqual(parseTimeOfDay('08:00'), { hour: 8, minute: 0 });
  assert.deepEqual(parseTimeOfDay('17:45'), { hour: 17, minute: 45 });
  assert.deepEqual(parseTimeOfDay('bogus'), { hour: 0, minute: 0 });
  assert.deepEqual(addCalendarDays(2026, 12, 31, 1), { year: 2027, month: 1, day: 1 });
  assert.deepEqual(addCalendarDays(2026, 3, 1, -1), { year: 2026, month: 2, day: 28 });
  assert.deepEqual(addCalendarDays(2028, 3, 1, -1), { year: 2028, month: 2, day: 29 });
});

test('time: localTimeToMs is the inverse of localParts', () => {
  for (const tz of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
    const ms = localTimeToMs(2026, 3, 2, 9, 15, tz);
    const p = localParts(ms, tz);
    assert.deepEqual({ y: p.year, m: p.month, d: p.day, h: p.hour, min: p.minute }, { y: 2026, m: 3, d: 2, h: 9, min: 15 }, tz);
  }
});

test('time: computeSnoozeWakeAt covers every snooze kind', () => {
  const tz = 'UTC';
  // Monday 2026-03-02 10:00 UTC
  const monday10 = Date.UTC(2026, 2, 2, 10, 0, 0);

  // today before the configured time
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'today', time: '17:00', afterMinutes: 60 }, monday10, tz)), '2026-03-02T17:00:00.000Z');
  // today after the configured time -> now + afterMinutes
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'today', time: '09:00', afterMinutes: 60 }, monday10, tz)), '2026-03-02T11:00:00.000Z');
  // tomorrow
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'tomorrow', time: '08:00', afterMinutes: 0 }, monday10, tz)), '2026-03-03T08:00:00.000Z');
  // this weekend: from Monday -> Saturday; Saturday before/after time; Sunday before/after time
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'this-weekend', time: '09:00', afterMinutes: 0 }, monday10, tz)), '2026-03-07T09:00:00.000Z');
  const sat08 = Date.UTC(2026, 2, 7, 8, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'this-weekend', time: '09:00', afterMinutes: 0 }, sat08, tz)), '2026-03-07T09:00:00.000Z');
  const sat10 = Date.UTC(2026, 2, 7, 10, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'this-weekend', time: '09:00', afterMinutes: 0 }, sat10, tz)), '2026-03-08T09:00:00.000Z');
  const sun08 = Date.UTC(2026, 2, 8, 8, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'this-weekend', time: '09:00', afterMinutes: 0 }, sun08, tz)), '2026-03-08T09:00:00.000Z');
  const sun10 = Date.UTC(2026, 2, 8, 10, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'this-weekend', time: '09:00', afterMinutes: 0 }, sun10, tz)), '2026-03-14T09:00:00.000Z');
  // next week: always the coming Monday, strictly after today
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'next-week', time: '08:00', afterMinutes: 0 }, monday10, tz)), '2026-03-09T08:00:00.000Z');
  const tuesday = Date.UTC(2026, 2, 3, 10, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'next-week', time: '08:00', afterMinutes: 0 }, tuesday, tz)), '2026-03-09T08:00:00.000Z');
  const sunday = Date.UTC(2026, 2, 8, 10, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'next-week', time: '08:00', afterMinutes: 0 }, sunday, tz)), '2026-03-09T08:00:00.000Z');
  // next month: the 1st of the next calendar month, across a year boundary
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'next-month', time: '08:00', afterMinutes: 0 }, monday10, tz)), '2026-04-01T08:00:00.000Z');
  const december = Date.UTC(2026, 11, 20, 10, 0, 0);
  assert.equal(ISO(computeSnoozeWakeAt({ kind: 'next-month', time: '08:00', afterMinutes: 0 }, december, tz)), '2027-01-01T08:00:00.000Z');
});

test('time: addBusinessDays skips weekends and keeps the local time of day', () => {
  const tz = 'UTC';
  // Monday 2026-03-02 07:00 UTC + 3 business days = Thursday 2026-03-05 07:00 UTC
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 2, 7, 0, 0), 3, tz)), '2026-03-05T07:00:00.000Z');
  // Friday + 1 = Monday
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 6, 7, 0, 0), 1, tz)), '2026-03-09T07:00:00.000Z');
  // Saturday + 1 = Monday; Sunday + 1 = Monday
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 7, 7, 0, 0), 1, tz)), '2026-03-09T07:00:00.000Z');
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 8, 7, 0, 0), 1, tz)), '2026-03-09T07:00:00.000Z');
  // Friday + 5 = Friday next week
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 6, 7, 0, 0), 5, tz)), '2026-03-13T07:00:00.000Z');
  // Zero business days stays at the same local minute
  assert.equal(ISO(addBusinessDays(Date.UTC(2026, 2, 2, 7, 30, 0), 0, tz)), '2026-03-02T07:30:00.000Z');
});

test('time: todayAt and nextAt use the configured timezone', () => {
  const tz = 'Asia/Kolkata';
  // 2026-03-02 20:00 UTC is 2026-03-03 01:30 in Kolkata.
  const t = Date.UTC(2026, 2, 2, 20, 0, 0);
  // Today's (local) 08:00 has not happened yet: 2026-03-03 08:00 IST = 02:30 UTC.
  assert.equal(ISO(todayAt(t, '08:00', tz)), '2026-03-03T02:30:00.000Z');
  assert.equal(ISO(nextAt(t, '08:00', tz)), '2026-03-03T02:30:00.000Z');
  // After local 08:00, nextAt moves to the following local day.
  const later = Date.UTC(2026, 2, 3, 5, 0, 0); // 10:30 IST
  assert.equal(ISO(todayAt(later, '08:00', tz)), '2026-03-03T02:30:00.000Z');
  assert.equal(ISO(nextAt(later, '08:00', tz)), '2026-03-04T02:30:00.000Z');
});
