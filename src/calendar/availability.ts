// Free time from busy times: the owner's working hours minus busy periods (with a buffer
// around each), for Share availability and Find time. Pure functions over instants (UTC ms).

import type { CalendarConfig } from './config.ts';
import { addDays, DAY, formatLocalDate, isoWeekday, localMsToUtc, parseHm, parseLocal, todayIn, utcToLocalMs } from './time.ts';

export interface Interval {
  start: number;
  end: number;
}

export function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = list.filter((i) => i.end > i.start).sort((a, b) => a.start - b.start);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push({ ...i });
  }
  return out;
}

export function subtract(windows: Interval[], busy: Interval[]): Interval[] {
  const b = mergeIntervals(busy);
  const out: Interval[] = [];
  for (const w of windows) {
    let cur = w.start;
    for (const x of b) {
      if (x.end <= cur || x.start >= w.end) continue;
      if (x.start > cur) out.push({ start: cur, end: Math.min(x.start, w.end) });
      cur = Math.max(cur, x.end);
      if (cur >= w.end) break;
    }
    if (cur < w.end) out.push({ start: cur, end: w.end });
  }
  return out;
}

export function intersect(a: Interval[], b: Interval[]): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  const x = mergeIntervals(a);
  const y = mergeIntervals(b);
  while (i < x.length && j < y.length) {
    const s = Math.max(x[i].start, y[j].start);
    const e = Math.min(x[i].end, y[j].end);
    if (e > s) out.push({ start: s, end: e });
    if (x[i].end < y[j].end) i++;
    else j++;
  }
  return out;
}

const STEP = 15 * 60_000;

/** Working-hour windows (instants) for the next `days` working days, starting today, never before `now`. */
export function workWindows(cfg: Pick<CalendarConfig, 'workDays' | 'workStart' | 'workEnd'>, zone: string, now: number, days: number): Interval[] {
  const startMin = parseHm(cfg.workStart) ?? 9 * 60;
  const endMin = parseHm(cfg.workEnd) ?? 17 * 60;
  const out: Interval[] = [];
  let day = parseLocal(todayIn(now, zone))!;
  // Round "now" up to the next quarter hour so offered times look like times people pick.
  const earliest = Math.ceil(now / STEP) * STEP;
  for (let n = 0, guard = 0; n < days && guard < 60; guard++, day = addDays(day, 1)) {
    if (!cfg.workDays.includes(isoWeekday(day))) continue;
    n++;
    const s = Math.max(localMsToUtc(day + startMin * 60_000, zone), earliest);
    const e = localMsToUtc(day + endMin * 60_000, zone);
    if (e > s) out.push({ start: s, end: e });
  }
  return out;
}

/** Free ranges at least `minutes` long, inside working hours, `buffer` minutes away from busy times. */
export function freeRanges(windows: Interval[], busy: Interval[], minutes: number, bufferMinutes: number): Interval[] {
  const pad = bufferMinutes * 60_000;
  const padded = busy.map((b) => ({ start: b.start - pad, end: b.end + pad }));
  return subtract(windows, padded)
    .map((r) => ({ start: Math.ceil(r.start / STEP) * STEP, end: r.end }))
    .filter((r) => r.end - r.start >= minutes * 60_000);
}

/** Meeting-length slots: the start of each free range, then every half hour inside it; first `max`. */
export function slotsIn(ranges: Interval[], minutes: number, max: number): Interval[] {
  const len = minutes * 60_000;
  const grid = 30 * 60_000;
  const out: Interval[] = [];
  for (const r of ranges) {
    for (let s = r.start; s + len <= r.end; s = Math.floor(s / grid) * grid + grid) {
      out.push({ start: s, end: s + len });
      if (out.length >= max) return out;
    }
  }
  return out;
}

function timeText(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
}

function dayText(ms: number, zone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(ms));
}

/** Short zone label such as "CET" or "GMT+1" for the start of the ranges. */
function zoneLabel(ms: number, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(new Date(ms));
  return parts.find((p) => p.type === 'timeZoneName')?.value ?? zone;
}

/**
 * Plain text listing free ranges by day, e.g.
 *   Here are some times that work for me (Europe/Berlin, CET):
 *   - Monday, January 18: 9:00 AM - 11:30 AM, 2:00 PM - 4:00 PM
 */
export function availabilityText(ranges: Interval[], zone: string, opts: { maxSlots: number; minutes: number; link?: string | null }): string {
  if (ranges.length === 0) return 'I have no free time in my working hours over the next few days. Could you suggest a time?';
  const kept = ranges.slice(0, opts.maxSlots);
  const byDay = new Map<string, Interval[]>();
  for (const r of kept) {
    const key = formatLocalDate(utcToLocalMs(r.start, zone));
    const list = byDay.get(key) ?? [];
    list.push(r);
    byDay.set(key, list);
  }
  const lines = [`Here are some times that work for me for a ${opts.minutes}-minute call (${zone}, ${zoneLabel(kept[0].start, zone)}):`];
  for (const list of byDay.values()) {
    lines.push(`- ${dayText(list[0].start, zone)}: ${list.map((r) => `${timeText(r.start, zone)} - ${timeText(r.end, zone)}`).join(', ')}`);
  }
  if (opts.link) lines.push('', `Meeting link: ${opts.link}`);
  return lines.join('\n');
}

/** Busy intervals that overlap [from, to). */
export function clip(list: Interval[], from: number, to: number): Interval[] {
  return list.filter((i) => i.end > from && i.start < to);
}

export const AVAILABILITY_DAY = DAY;
