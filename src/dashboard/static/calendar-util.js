// Pure helpers for the calendar page (no DOM, so the tests can import them). Dates and times
// are the owner's wall clock as the server sends them: "2027-01-20" and "2027-01-20T09:00".
// All arithmetic runs on the UTC axis, so the browser's own time zone never shifts anything.

export const VIEWS = ['day', 'week', 'month'];

const DAY = 86_400_000;

/** "2027-01-20" -> ms on the UTC axis (null when not a date). */
export function dateMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const d = new Date(ms);
  return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? ms : null;
}

export function dateStr(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(s, n) {
  return dateStr(dateMs(s) + n * DAY);
}

/** 1 = Monday ... 7 = Sunday. */
export function weekday(s) {
  const d = new Date(dateMs(s)).getUTCDay();
  return d === 0 ? 7 : d;
}

export function startOfWeek(s, firstDay = 1) {
  const back = (weekday(s) - firstDay + 7) % 7;
  return addDays(s, -back);
}

export function addMonths(s, n) {
  const d = new Date(dateMs(s));
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return dateStr(Date.UTC(y, m, Math.min(d.getUTCDate(), last)));
}

/** Minutes since midnight of "…T09:30" (0 for a date). */
export function minutesOf(local) {
  const m = /T(\d{2}):(\d{2})/.exec(String(local || ''));
  return m ? +m[1] * 60 + +m[2] : 0;
}

/**
 * The dates shown for a view: [from, to) and the list of days. A week starts on `firstDay`;
 * pass `weekDays` (1..6) for the shorter week a phone shows: it starts on the anchor date.
 */
export function rangeFor(view, anchor, firstDay = 1, weekDays = 7) {
  if (view === 'day') return { from: anchor, to: addDays(anchor, 1), days: [anchor] };
  if (view === 'week') {
    const span = weekDays >= 1 && weekDays < 7 ? Math.floor(weekDays) : 7;
    const from = span < 7 ? anchor : startOfWeek(anchor, firstDay);
    return { from, to: addDays(from, span), days: Array.from({ length: span }, (_, i) => addDays(from, i)) };
  }
  const first = `${anchor.slice(0, 8)}01`;
  const from = startOfWeek(first, firstDay);
  // Six weeks always fit a month and keep the grid the same height.
  return { from, to: addDays(from, 42), days: Array.from({ length: 42 }, (_, i) => addDays(from, i)) };
}

/** The anchor date one step forward (dir 1) or back (dir -1). `weekDays` matches rangeFor. */
export function stepAnchor(view, anchor, dir, weekDays = 7) {
  if (view === 'day') return addDays(anchor, dir);
  if (view === 'week') return addDays(anchor, (weekDays >= 1 && weekDays < 7 ? Math.floor(weekDays) : 7) * dir);
  return addMonths(`${anchor.slice(0, 8)}01`, dir);
}

const fmt = (opts) => new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...opts });

/** "January 2027", "Jan 11 – 17, 2027" or "Wednesday, January 20, 2027". */
export function titleFor(view, anchor, firstDay = 1, weekDays = 7) {
  const d = new Date(dateMs(anchor));
  if (view === 'day') return fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(d);
  if (view === 'month') return fmt({ month: 'long', year: 'numeric' }).format(d);
  const r = rangeFor('week', anchor, firstDay, weekDays);
  const a = new Date(dateMs(r.from));
  const b = new Date(dateMs(addDays(r.to, -1)));
  return fmt({ month: 'short', day: 'numeric', year: 'numeric' }).formatRange(a, b);
}

/** Wall-clock time text ("9:30 AM" or "09:30", by locale) for "…T09:30". */
export function timeText(local) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(local || ''));
  if (!m) return '';
  return fmt({ hour: 'numeric', minute: '2-digit' }).format(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5])));
}

/** Small label for an hour in the time gutter: "8 am", "12 pm", "1 pm" (by locale). */
export function hourText(hour) {
  return fmt({ hour: 'numeric' }).format(new Date(Date.UTC(2000, 0, 1, hour))).toLowerCase();
}

export function dayText(date, opts = { weekday: 'short', month: 'short', day: 'numeric' }) {
  const ms = dateMs(date);
  return ms === null ? '' : fmt(opts).format(new Date(ms));
}

/** "Wed, Jan 20 · 9:00 – 10:00 AM" / "Wed, Jan 20 (all day)" / "Jan 20 – 22 (all day)". */
export function whenText(ev) {
  if (ev.allDay) {
    const last = addDays(ev.endLocal, -1);
    if (last <= ev.startLocal) return `${dayText(ev.startLocal)} (all day)`;
    return `${fmt({ month: 'short', day: 'numeric' }).formatRange(new Date(dateMs(ev.startLocal)), new Date(dateMs(last)))} (all day)`;
  }
  const sameDay = ev.startLocal.slice(0, 10) === ev.endLocal.slice(0, 10);
  if (sameDay) return `${dayText(ev.startLocal)} · ${timeText(ev.startLocal)} – ${timeText(ev.endLocal)}`;
  return `${dayText(ev.startLocal)} ${timeText(ev.startLocal)} – ${dayText(ev.endLocal)} ${timeText(ev.endLocal)}`;
}

/** Does an event show on `date`? (All-day ends are exclusive; timed events ending at 00:00 do not spill.) */
export function onDay(ev, date) {
  if (ev.allDay) return ev.startLocal <= date && date < ev.endLocal;
  const s = ev.startLocal.slice(0, 10);
  const endDate = ev.endLocal.slice(0, 10);
  const e = minutesOf(ev.endLocal) === 0 && endDate > s ? addDays(endDate, -1) : endDate;
  return s <= date && date <= e;
}

/**
 * Timed events of one day placed in columns: [{ ev, start, end, col, cols }] with start/end in
 * minutes of that day (clipped to 0..1440). Overlapping events share the width.
 */
export function layoutDay(events, date) {
  const items = events
    .filter((ev) => !ev.allDay && onDay(ev, date))
    .map((ev) => {
      const s = ev.startLocal.slice(0, 10) < date ? 0 : minutesOf(ev.startLocal);
      const e = ev.endLocal.slice(0, 10) > date ? 1440 : minutesOf(ev.endLocal);
      return { ev, start: s, end: Math.max(e, s + 15) };
    })
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let cluster = [];
  let clusterEnd = -1;
  const flush = () => {
    const cols = [];
    for (const it of cluster) {
      let c = cols.findIndex((end) => end <= it.start);
      if (c < 0) {
        c = cols.length;
        cols.push(0);
      }
      cols[c] = it.end;
      it.col = c;
    }
    for (const it of cluster) out.push({ ...it, cols: cols.length });
    cluster = [];
  };
  for (const it of items) {
    if (cluster.length && it.start >= clusterEnd) flush();
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  if (cluster.length) flush();
  return out;
}

/** The owner's wall clock now, as "YYYY-MM-DDTHH:MM" in `zone`. */
export function nowLocal(zone, nowMs = Date.now()) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(nowMs));
  const g = (t) => (p.find((x) => x.type === t) || {}).value || '00';
  return `${g('year')}-${g('month')}-${g('day')}T${g('hour')}:${g('minute')}`;
}

/** Editor defaults for a new event at `date` (and `minutes`, rounded to the half hour). */
export function newEventTimes(date, minutes, length = 30) {
  const start = Math.min(23 * 60 + 30, Math.max(0, Math.round(minutes / 30) * 30));
  const end = start + length;
  const hm = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { start: `${date}T${hm(start)}`, end: `${end >= 1440 ? addDays(date, 1) : date}T${hm(end % 1440)}` };
}

/** Keyboard map of the calendar page (scope "calendar"), for the handler, the help and the tests. */
export const CALENDAR_BINDINGS = [
  { keys: 't', action: 'today', label: 'Go to today', scope: 'calendar', group: 'Calendar' },
  { keys: 'd', action: 'view-day', label: 'Day view', scope: 'calendar', group: 'Calendar' },
  { keys: 'w', action: 'view-week', label: 'Week view', scope: 'calendar', group: 'Calendar' },
  { keys: 'm', action: 'view-month', label: 'Month view', scope: 'calendar', group: 'Calendar' },
  { keys: 'j', action: 'next', label: 'Next day, week or month', scope: 'calendar', group: 'Calendar' },
  { keys: 'arrowright', action: 'next', label: 'Next day, week or month', scope: 'calendar', group: 'Calendar' },
  { keys: 'k', action: 'prev', label: 'Previous day, week or month', scope: 'calendar', group: 'Calendar' },
  { keys: 'arrowleft', action: 'prev', label: 'Previous day, week or month', scope: 'calendar', group: 'Calendar' },
  { keys: 'arrowdown', action: 'next-event', label: 'Next event', scope: 'calendar', group: 'Calendar' },
  { keys: 'arrowup', action: 'prev-event', label: 'Previous event', scope: 'calendar', group: 'Calendar' },
  { keys: 'enter', action: 'open', label: 'Open the selected event', scope: 'calendar', group: 'Calendar' },
  { keys: 'c', action: 'new', label: 'New event', scope: 'calendar', group: 'Calendar' },
  { keys: 'g i', action: 'go-inbox', label: 'Go to Inbox', scope: 'calendar', group: 'Calendar' },
  { keys: '?', action: 'help', label: 'Keyboard shortcuts', scope: 'calendar', group: 'Calendar' },
];

export const REPEAT_LABELS = [
  ['none', 'Does not repeat'],
  ['daily', 'Every day'],
  ['weekdays', 'Every weekday (Monday to Friday)'],
  ['weekly', 'Every week'],
  ['biweekly', 'Every two weeks'],
  ['monthly', 'Every month'],
  ['yearly', 'Every year'],
];

export const ALERT_CHOICES = [
  [null, 'No reminder'],
  [0, 'At the start'],
  [5, '5 minutes before'],
  [10, '10 minutes before'],
  [15, '15 minutes before'],
  [30, '30 minutes before'],
  [60, '1 hour before'],
  [1440, '1 day before'],
];

/** Addresses from free text: "a@x.com, Bob <b@y.com>; c@z.com" -> ["a@x.com", "b@y.com", "c@z.com"]. */
export function parseGuests(text) {
  const out = [];
  for (const part of String(text || '').split(/[,;\n]+/)) {
    const m = /<([^<>\s]+@[^<>\s]+)>/.exec(part) || /([^\s<>"]+@[^\s<>"]+)/.exec(part);
    if (m) {
      const e = m[1].trim().toLowerCase();
      if (!out.includes(e)) out.push(e);
    }
  }
  return out;
}

/** Shown calendars: everything except the ids the owner hid (kept in localStorage). */
export const HIDDEN_KEY = 'ub-cal-hidden';
