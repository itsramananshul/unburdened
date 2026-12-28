// Local-time helpers for the autopilot features (snooze wake times, follow-up business
// days, the daily briefing time). Everything uses the configured IANA timezone through
// Intl.DateTimeFormat; no external date library is needed.

import type { SnoozeKind } from '../config.ts';

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let f = formatterCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: 'UTC',
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    }
    formatterCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of an instant in the given timezone. */
export function localParts(ms: number, tz: string): LocalParts {
  const parts = formatterFor(tz).formatToParts(new Date(ms));
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    return p ? Number(p.value) : 0;
  };
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = get('hour') % 24;
  const minute = get('minute');
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, weekday };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Local calendar date as YYYY-MM-DD (used as the briefing key: one briefing per local day). */
export function localDateKey(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** Parse "HH:MM" (24h) into hour and minute. */
export function parseTimeOfDay(time: string): { hour: number; minute: number } {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return { hour: 0, minute: 0 };
  return { hour: Number(m[1]) % 24, minute: Number(m[2]) % 60 };
}

/** Calendar date arithmetic on plain year/month/day (no timezone involved). */
export function addCalendarDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** Convert a local wall-clock time in the given timezone to an instant (ms since epoch). */
export function localTimeToMs(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ms = wallAsUtc;
  for (let i = 0; i < 4; i++) {
    const p = localParts(ms, tz);
    const seenAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    const diff = wallAsUtc - seenAsUtc;
    if (diff === 0) break;
    ms += diff;
  }
  return ms;
}

export interface SnoozeWakeOption {
  kind: SnoozeKind;
  /** Local "HH:MM". */
  time: string;
  afterMinutes: number;
}

/**
 * Wake time for an email moved into a snooze folder at `nowMs`.
 *  - today: today at `time`, or now + afterMinutes when that time has already passed
 *  - tomorrow: tomorrow at `time`
 *  - this-weekend: the coming Saturday at `time` (Sunday if Saturday's time has passed)
 *  - next-week: the coming Monday at `time` (strictly after today)
 *  - next-month: the 1st of the next calendar month at `time`
 */
export function computeSnoozeWakeAt(option: SnoozeWakeOption, nowMs: number, tz: string): number {
  const { hour, minute } = parseTimeOfDay(option.time);
  const today = localParts(nowMs, tz);
  const at = (deltaDays: number): number => {
    const d = addCalendarDays(today.year, today.month, today.day, deltaDays);
    return localTimeToMs(d.year, d.month, d.day, hour, minute, tz);
  };
  switch (option.kind) {
    case 'today': {
      const t = at(0);
      if (t > nowMs) return t;
      return nowMs + Math.max(0, option.afterMinutes) * 60_000;
    }
    case 'tomorrow':
      return at(1);
    case 'this-weekend': {
      const wd = today.weekday;
      if (wd === 6) {
        const t = at(0);
        return t > nowMs ? t : at(1);
      }
      if (wd === 0) {
        const t = at(0);
        return t > nowMs ? t : at(6);
      }
      return at(6 - wd);
    }
    case 'next-week': {
      const delta = ((8 - today.weekday) % 7) || 7;
      return at(delta);
    }
    case 'next-month': {
      const y = today.month === 12 ? today.year + 1 : today.year;
      const m = today.month === 12 ? 1 : today.month + 1;
      return localTimeToMs(y, m, 1, hour, minute, tz);
    }
  }
}

/** Add N business days (skipping Saturdays and Sundays), keeping the local time of day. */
export function addBusinessDays(baseMs: number, days: number, tz: string): number {
  const p = localParts(baseMs, tz);
  let year = p.year;
  let month = p.month;
  let day = p.day;
  let remaining = Math.max(0, Math.floor(days));
  let guard = 0;
  while (remaining > 0 && guard++ < 10000) {
    const next = addCalendarDays(year, month, day, 1);
    year = next.year;
    month = next.month;
    day = next.day;
    const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    if (wd !== 0 && wd !== 6) remaining--;
  }
  return localTimeToMs(year, month, day, p.hour, p.minute, tz);
}

/** Today's configured local time of day as an instant. */
export function todayAt(ms: number, time: string, tz: string): number {
  const { hour, minute } = parseTimeOfDay(time);
  const p = localParts(ms, tz);
  return localTimeToMs(p.year, p.month, p.day, hour, minute, tz);
}

/** Next occurrence (strictly after `ms`) of a local "HH:MM" time. */
export function nextAt(ms: number, time: string, tz: string): number {
  const t = todayAt(ms, time, tz);
  if (t > ms) return t;
  const { hour, minute } = parseTimeOfDay(time);
  const p = localParts(ms, tz);
  const d = addCalendarDays(p.year, p.month, p.day, 1);
  return localTimeToMs(d.year, d.month, d.day, hour, minute, tz);
}
