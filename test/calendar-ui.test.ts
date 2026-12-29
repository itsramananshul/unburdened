// The calendar page's pure helpers (dates on the owner's wall clock, day layout, keys) and the
// static wiring: nav link, page loader, offline shell and the inbox's Instant Event key. No
// browser: the helpers are imported and the page files are read as text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  CALENDAR_BINDINGS,
  addMonths,
  layoutDay,
  newEventTimes,
  nowLocal,
  onDay,
  parseGuests,
  rangeFor,
  stepAnchor,
  whenText,
} from '../src/dashboard/static/calendar-util.js';
import { BINDINGS, findDuplicates } from '../src/dashboard/static/inbox-keys.js';

const staticDir = fileURLToPath(new URL('../src/dashboard/static/', import.meta.url));
const read = (name: string) => readFileSync(staticDir + name, 'utf8').replace(/\r\n/g, '\n');

const ev = (startLocal: string, endLocal: string, extra: Record<string, unknown> = {}) => ({ id: startLocal, title: 'x', allDay: false, startLocal, endLocal, ...extra });

test('calendar ranges: week starts Monday, month is six full weeks, steps clamp month ends', () => {
  const w = rangeFor('week', '2027-01-15');
  assert.equal(w.from, '2027-01-11');
  assert.equal(w.to, '2027-01-18');
  assert.equal(w.days.length, 7);
  const m = rangeFor('month', '2027-03-20');
  assert.equal(m.from, '2027-03-01', 'March 1, 2027 is a Monday');
  assert.equal(rangeFor('month', '2027-01-20').from, '2026-12-28');
  assert.equal(m.days.length, 42);
  assert.ok(m.days.includes('2027-03-01') && m.days.includes('2027-03-31'));
  assert.equal(stepAnchor('month', '2027-01-31', 1), '2027-02-01');
  assert.equal(addMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(stepAnchor('day', '2027-03-28', 1), '2027-03-29', 'a DST night is still one day');
  assert.equal(stepAnchor('week', '2027-01-04', -1), '2026-12-28');
});

test('calendar days: all-day ends are exclusive; a timed event ending at midnight stays on its day', () => {
  const allDay = { id: 'a', title: 'Trip', allDay: true, startLocal: '2027-01-15', endLocal: '2027-01-17' };
  assert.equal(onDay(allDay, '2027-01-15'), true);
  assert.equal(onDay(allDay, '2027-01-16'), true);
  assert.equal(onDay(allDay, '2027-01-17'), false);
  assert.match(whenText(allDay), /all day/);
  const late = ev('2027-01-15T22:00', '2027-01-16T00:00');
  assert.equal(onDay(late, '2027-01-15'), true);
  assert.equal(onDay(late, '2027-01-16'), false);
  const night = ev('2027-01-15T22:00', '2027-01-16T02:00');
  assert.equal(onDay(night, '2027-01-16'), true);
  const [part] = layoutDay([night], '2027-01-16');
  assert.equal(part.start, 0);
  assert.equal(part.end, 120);
});

test('calendar day layout: overlapping events share the width, separate ones do not', () => {
  const out = layoutDay([ev('2027-01-15T11:00', '2027-01-15T12:00'), ev('2027-01-15T11:30', '2027-01-15T12:00'), ev('2027-01-15T14:00', '2027-01-15T15:00'), { ...ev('2027-01-15', '2027-01-16'), allDay: true }], '2027-01-15');
  assert.equal(out.length, 3, 'all-day events are not in the time grid');
  const at = (s: string) => out.find((x) => x.ev.startLocal.endsWith(s))!;
  assert.deepEqual([at('11:00').col, at('11:00').cols], [0, 2]);
  assert.deepEqual([at('11:30').col, at('11:30').cols], [1, 2]);
  assert.deepEqual([at('14:00').col, at('14:00').cols], [0, 1]);
  // A five-minute event still gets a visible block.
  const [tiny] = layoutDay([ev('2027-01-15T09:00', '2027-01-15T09:05')], '2027-01-15');
  assert.equal(tiny.end - tiny.start, 15);
});

test('calendar helpers: new-event times, guests and the owner clock', () => {
  assert.deepEqual(newEventTimes('2027-01-15', 9 * 60 + 40, 30), { start: '2027-01-15T09:30', end: '2027-01-15T10:00' });
  assert.deepEqual(newEventTimes('2027-01-15', 23 * 60 + 50, 60), { start: '2027-01-15T23:30', end: '2027-01-16T00:30' });
  assert.deepEqual(parseGuests('Ann <ANN@example.test>; bo@example.test, not an address\nann@example.test'), ['ann@example.test', 'bo@example.test']);
  // 2027-03-28 01:30 UTC is 03:30 in Berlin (after the spring change), 21:30 the day before in New York.
  const t = Date.UTC(2027, 2, 28, 1, 30);
  assert.equal(nowLocal('Europe/Berlin', t), '2027-03-28T03:30');
  assert.equal(nowLocal('America/New_York', t), '2027-03-27T21:30');
});

test('calendar keys: t, d, w, m, j/k, arrows, c and enter, with no clashes', () => {
  assert.deepEqual(findDuplicates(CALENDAR_BINDINGS), []);
  const byKey = new Map(CALENDAR_BINDINGS.map((b) => [b.keys, b.action]));
  for (const [k, a] of [['t', 'today'], ['d', 'view-day'], ['w', 'view-week'], ['m', 'view-month'], ['j', 'next'], ['k', 'prev'], ['arrowright', 'next'], ['arrowleft', 'prev'], ['c', 'new'], ['enter', 'open']]) {
    assert.equal(byKey.get(k), a, `${k} -> ${a}`);
  }
});

test('inbox keys: shift+e is Instant Event in a conversation and g c opens the Calendar, no clashes', () => {
  assert.deepEqual(findDuplicates(BINDINGS), []);
  const ie = BINDINGS.find((b) => b.action === 'instant-event');
  assert.equal(ie?.keys, 'shift+e');
  assert.equal(ie?.scope, 'thread');
  assert.equal(BINDINGS.find((b) => b.action === 'go-calendar')?.keys, 'g c');
  const inbox = read('inbox.js');
  assert.match(inbox, /case 'instant-event':/);
  assert.match(inbox, /case 'go-calendar':/);
  assert.match(inbox, /key: 'event', icon: 'event', label: 'Instant Event', keys: 'shift\+e'/);
});

test('calendar wiring: nav link, page loader, stylesheet and offline shell', () => {
  const html = read('app.html');
  assert.match(html, /<a href="#\/calendar" data-page="calendar">/);
  assert.match(html, /<link rel="stylesheet" href="\/assets\/calendar\.css">/);
  const app = read('app.js');
  assert.match(app, /calendar: \{ title: 'Calendar', render: pageCalendar \}/);
  assert.match(app, /import\('\/assets\/calendar\.js'\)/);
  const sw = read('sw.js');
  for (const f of ['calendar.js', 'calendar-ui.js', 'calendar-util.js', 'calendar.css']) assert.match(sw, new RegExp(`'/assets/${f.replace('.', '\\.')}'`));
});

test('calendar scripts put text on the page as text, and the compose and settings hooks exist', () => {
  for (const f of ['calendar.js', 'calendar-ui.js', 'calendar-util.js']) {
    const src = read(f);
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, `${f} builds no HTML from strings`);
    assert.doesNotMatch(src, /setAttribute\('style'/, `${f} sets no inline style attribute (CSP)`);
  }
  // Lists handed to replaceChildren go through nodes(), so a missing item never shows as "null".
  const ui = read('calendar-ui.js');
  assert.doesNotMatch(ui, /replaceChildren\(\s*\.\.\.[a-z]+\.(map|slice)/);
  assert.match(read('inbox-compose.js'), /Share availability…/);
  assert.match(read('inbox-settings.js'), /card\(\s*'calendar'/);
});
