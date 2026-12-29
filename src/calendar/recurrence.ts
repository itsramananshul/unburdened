// Recurrence expansion for JSCalendar (RFC 8984 4.3) events, done on the wall clock of the
// event's own time zone, so a weekly 09:00 meeting stays at 09:00 across a daylight saving
// change. Supported: frequency daily / weekly / monthly / yearly, interval, count, until,
// byDay (with nthOfPeriod for monthly and yearly), byMonthDay, byMonth, firstDayOfWeek, plus
// recurrenceOverrides (excluded instances, moved or changed instances, extra dates).
// Hourly and finer frequencies, bySetPosition, byYearDay and byWeekNo are not expanded: such
// a rule yields only its first instance.

import { addDays, addMonths, isoWeekday, parseLocal, startOfDay } from './time.ts';

export interface RecurrenceRule {
  frequency: string;
  interval?: number;
  count?: number;
  until?: string;
  byDay?: Array<{ day: string; nthOfPeriod?: number }>;
  byMonthDay?: number[];
  byMonth?: string[];
  firstDayOfWeek?: string;
}

const DAYS = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
const DAY_NUM: Record<string, number> = { mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6, su: 7 };
const DAY_MS = 86_400_000;
/** Safety cap on how many periods one rule may walk. */
const MAX_STEPS = 50_000;

export function ruleFrom(raw: unknown): RecurrenceRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const frequency = typeof r.frequency === 'string' ? r.frequency.toLowerCase() : '';
  if (!['yearly', 'monthly', 'weekly', 'daily', 'hourly', 'minutely', 'secondly'].includes(frequency)) return null;
  const out: RecurrenceRule = { frequency };
  if (typeof r.interval === 'number' && Number.isInteger(r.interval) && r.interval >= 1) out.interval = r.interval;
  if (typeof r.count === 'number' && Number.isInteger(r.count) && r.count >= 1) out.count = r.count;
  if (typeof r.until === 'string') out.until = r.until;
  if (Array.isArray(r.byDay)) {
    out.byDay = r.byDay
      .filter((d): d is Record<string, unknown> => !!d && typeof d === 'object' && typeof (d as Record<string, unknown>).day === 'string')
      .map((d) => ({ day: String(d.day).toLowerCase(), ...(typeof d.nthOfPeriod === 'number' ? { nthOfPeriod: d.nthOfPeriod } : {}) }))
      .filter((d) => DAYS.includes(d.day));
  }
  if (Array.isArray(r.byMonthDay)) out.byMonthDay = r.byMonthDay.filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31);
  if (Array.isArray(r.byMonth)) out.byMonth = r.byMonth.map(String).filter((m) => /^(?:[1-9]|1[0-2])L?$/.test(m));
  if (typeof r.firstDayOfWeek === 'string' && DAYS.includes(r.firstDayOfWeek.toLowerCase())) out.firstDayOfWeek = r.firstDayOfWeek.toLowerCase();
  return out;
}

function daysInMonth(y: number, m0: number): number {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

/** Days of month (local ms at midnight) matching byDay with optional nth (e.g. 2nd Tuesday, last Friday). */
function nthWeekdays(y: number, m0: number, byDay: Array<{ day: string; nthOfPeriod?: number }>): number[] {
  const out: number[] = [];
  const n = daysInMonth(y, m0);
  for (const bd of byDay) {
    const want = DAY_NUM[bd.day];
    const all: number[] = [];
    for (let d = 1; d <= n; d++) {
      const ms = Date.UTC(y, m0, d);
      if (isoWeekday(ms) === want) all.push(ms);
    }
    if (bd.nthOfPeriod === undefined) out.push(...all);
    else if (bd.nthOfPeriod > 0 && all[bd.nthOfPeriod - 1] !== undefined) out.push(all[bd.nthOfPeriod - 1]);
    else if (bd.nthOfPeriod < 0 && all[all.length + bd.nthOfPeriod] !== undefined) out.push(all[all.length + bd.nthOfPeriod]);
  }
  return out;
}

function monthDays(y: number, m0: number, byMonthDay: number[]): number[] {
  const n = daysInMonth(y, m0);
  const out: number[] = [];
  for (const md of byMonthDay) {
    const d = md > 0 ? md : n + md + 1;
    if (d >= 1 && d <= n) out.push(Date.UTC(y, m0, d));
  }
  return out;
}

/** Candidate days (local midnight) for one month period. */
function daysInMonthPeriod(y: number, m0: number, rule: RecurrenceRule, startDay: number): number[] {
  if (rule.byMonthDay && rule.byMonthDay.length > 0) {
    let days = monthDays(y, m0, rule.byMonthDay);
    if (rule.byDay && rule.byDay.length > 0) {
      const ok = new Set(rule.byDay.map((d) => DAY_NUM[d.day]));
      days = days.filter((d) => ok.has(isoWeekday(d)));
    }
    return days;
  }
  if (rule.byDay && rule.byDay.length > 0) return nthWeekdays(y, m0, rule.byDay);
  const dom = new Date(startDay).getUTCDate();
  return dom <= daysInMonth(y, m0) ? [Date.UTC(y, m0, dom)] : [];
}

function monthAllowed(rule: RecurrenceRule, m0: number): boolean {
  if (!rule.byMonth || rule.byMonth.length === 0) return true;
  return rule.byMonth.some((m) => Number(m.replace('L', '')) === m0 + 1);
}

export interface ExpandOptions {
  /** Local ms window [from, to): only instances starting before `to` are produced. */
  to: number;
  /** Instances must end after this local ms (callers pass range start minus the event length). */
  from: number;
  /** Hard cap on instances returned. */
  limit?: number;
}

/**
 * Local start times (ms) of a rule's instances inside the window, in order. The first instance
 * is the event's own start (RFC 8984: the start is always an instance, even if the rule would
 * not produce it).
 */
export function expandRule(startLocal: number, rule: RecurrenceRule, opts: ExpandOptions): number[] {
  const interval = rule.interval ?? 1;
  const timeOfDay = startLocal - startOfDay(startLocal);
  const startDay = startOfDay(startLocal);
  const until = rule.until ? parseLocal(rule.until) : null;
  const limit = opts.limit ?? 2000;
  const out: number[] = [];
  let produced = 0;
  const seen = new Set<number>();
  const emit = (t: number): boolean => {
    // Returns false when the walk can stop.
    if (seen.has(t)) return true;
    if (t < startLocal) return true;
    if (until !== null && t > until) return false;
    if (rule.count !== undefined && produced >= rule.count) return false;
    seen.add(t);
    produced++;
    if (t >= opts.to) return false;
    if (t >= opts.from) out.push(t);
    return out.length < limit;
  };
  // The start itself is the first instance.
  if (!emit(startLocal)) return out;
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(rule.frequency)) return out;

  const byDayNums = rule.byDay && rule.byDay.length > 0 ? new Set(rule.byDay.map((d) => DAY_NUM[d.day])) : null;
  const sd = new Date(startDay);
  for (let step = 0; step < MAX_STEPS; step++) {
    let candidates: number[] = [];
    // The first day of this period; once it is well past the window, nothing more can match.
    let periodStart: number;
    if (rule.frequency === 'daily') periodStart = addDays(startDay, step * interval);
    else if (rule.frequency === 'weekly') periodStart = addDays(startDay, step * 7 * interval - 7);
    else if (rule.frequency === 'monthly') periodStart = Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth() + step * interval, 1);
    else periodStart = Date.UTC(sd.getUTCFullYear() + step * interval, 0, 1);
    if (periodStart > opts.to + 7 * DAY_MS || (until !== null && periodStart > until + 7 * DAY_MS)) break;
    if (rule.frequency === 'daily') {
      const day = addDays(startDay, step * interval);
      const okDay = !byDayNums || byDayNums.has(isoWeekday(day));
      const okMonth = monthAllowed(rule, new Date(day).getUTCMonth());
      const okMd = !rule.byMonthDay || rule.byMonthDay.length === 0 || monthDays(new Date(day).getUTCFullYear(), new Date(day).getUTCMonth(), rule.byMonthDay).includes(day);
      if (okDay && okMonth && okMd) candidates = [day];
    } else if (rule.frequency === 'weekly') {
      const wkst = DAY_NUM[rule.firstDayOfWeek ?? 'mo'];
      const back = (isoWeekday(startDay) - wkst + 7) % 7;
      const weekStart = addDays(startDay, -back + step * 7 * interval);
      const wanted = byDayNums ? [...byDayNums] : [isoWeekday(startDay)];
      for (let i = 0; i < 7; i++) {
        const day = addDays(weekStart, i);
        if (wanted.includes(isoWeekday(day)) && monthAllowed(rule, new Date(day).getUTCMonth())) candidates.push(day);
      }
    } else if (rule.frequency === 'monthly') {
      const first = Date.UTC(sd.getUTCFullYear(), sd.getUTCMonth() + step * interval, 1);
      const fd = new Date(first);
      if (monthAllowed(rule, fd.getUTCMonth())) candidates = daysInMonthPeriod(fd.getUTCFullYear(), fd.getUTCMonth(), rule, startDay);
    } else {
      const y = sd.getUTCFullYear() + step * interval;
      const months = rule.byMonth && rule.byMonth.length > 0 ? rule.byMonth.map((m) => Number(m.replace('L', '')) - 1) : [sd.getUTCMonth()];
      for (const m0 of months) {
        if (rule.byMonthDay || rule.byDay) candidates.push(...daysInMonthPeriod(y, m0, rule, startDay));
        else {
          const d = addMonths(Date.UTC(y, sd.getUTCMonth(), sd.getUTCDate()), m0 - sd.getUTCMonth());
          if (d !== null) candidates.push(d);
        }
      }
    }
    candidates.sort((a, b) => a - b);
    for (const day of candidates) {
      if (!emit(day + timeOfDay)) return out;
    }
  }
  return out;
}

export interface Instance {
  /** The instance's original start (its recurrence id), local ms. */
  recurrenceId: number;
  /** Where it starts now (an override can move it), local ms. */
  start: number;
  /** Override patch for this instance, if any. */
  patch: Record<string, unknown> | null;
}

/**
 * All instances of an event (rules, excluded rules and overrides) with a local start inside
 * [from, to). `maxLengthMs` widens the lower bound so an instance that started before the window
 * but is still running is included.
 */
export function expandEvent(
  ev: { start: number; recurrenceRules?: unknown; excludedRecurrenceRules?: unknown; recurrenceOverrides?: unknown },
  window: { from: number; to: number; maxLengthMs: number; limit?: number },
): Instance[] {
  const rules = (Array.isArray(ev.recurrenceRules) ? ev.recurrenceRules : []).map(ruleFrom).filter((r): r is RecurrenceRule => r !== null);
  const excludedRules = (Array.isArray(ev.excludedRecurrenceRules) ? ev.excludedRecurrenceRules : []).map(ruleFrom).filter((r): r is RecurrenceRule => r !== null);
  const overrides = ev.recurrenceOverrides && typeof ev.recurrenceOverrides === 'object' ? (ev.recurrenceOverrides as Record<string, unknown>) : {};
  const from = window.from - window.maxLengthMs;
  const ids = new Set<number>();
  if (rules.length === 0) ids.add(ev.start);
  for (const r of rules) for (const t of expandRule(ev.start, r, { from: from - 400 * DAY_MS, to: window.to + 400 * DAY_MS, limit: window.limit ?? 5000 })) ids.add(t);
  for (const r of excludedRules) for (const t of expandRule(ev.start, r, { from: from - 400 * DAY_MS, to: window.to + 400 * DAY_MS, limit: window.limit ?? 5000 })) ids.delete(t);
  const out: Instance[] = [];
  const patches = new Map<number, Record<string, unknown>>();
  for (const [key, value] of Object.entries(overrides)) {
    const rid = parseLocal(key);
    if (rid === null || !value || typeof value !== 'object') continue;
    const patch = value as Record<string, unknown>;
    if (patch.excluded === true) {
      ids.delete(rid);
      continue;
    }
    patches.set(rid, patch);
    ids.add(rid); // an override for a date the rule does not make adds that date (RFC 8984 4.3.5)
  }
  for (const rid of [...ids].sort((a, b) => a - b)) {
    const patch = patches.get(rid) ?? null;
    const moved = patch && typeof patch.start === 'string' ? parseLocal(patch.start) : null;
    const start = moved ?? rid;
    if (start >= window.to || start < from) continue;
    out.push({ recurrenceId: rid, start, patch });
    if (out.length >= (window.limit ?? 2000)) break;
  }
  return out;
}
