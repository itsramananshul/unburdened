// JSCalendar (RFC 8984) events as JMAP for Calendars serves them, turned into plain views for
// the web calendar, and the editor's form turned back into JSCalendar. Older or simpler
// servers that answer with plain ISO `start`/`end` fields are read too.

import { createHash } from 'node:crypto';
import { expandEvent } from './recurrence.ts';
import {
  addDays,
  endInstant,
  formatDuration,
  formatLocal,
  formatLocalDate,
  isLocalDate,
  isoWeekday,
  localMsToUtc,
  parseDuration,
  parseLocal,
  utcToLocalMs,
  DAY,
} from './time.ts';

export type JsEvent = Record<string, any>;

export const REPEAT_PRESETS = ['none', 'daily', 'weekdays', 'weekly', 'biweekly', 'monthly', 'yearly'] as const;
export type RepeatPreset = (typeof REPEAT_PRESETS)[number] | 'custom';

const WEEKDAY_CODES = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];

export interface EventTiming {
  allDay: boolean;
  /** Local ms of the start in the event's zone (or the owner's zone for floating times). */
  startLocal: number;
  zone: string;
  /** Exact length in ms of one instance. */
  lengthMs: number;
}

/** Email address of a participant (email, or sendTo.imip "mailto:"). */
export function participantEmail(p: unknown): string | null {
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, any>;
  if (typeof o.email === 'string' && o.email.includes('@')) return o.email.trim().toLowerCase();
  const imip = o.sendTo && typeof o.sendTo === 'object' ? o.sendTo.imip : null;
  if (typeof imip === 'string' && /^mailto:/i.test(imip)) return decodeURIComponent(imip.slice(7)).trim().toLowerCase();
  return null;
}

function mailtoOf(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const imip = (value as Record<string, unknown>).imip;
  return typeof imip === 'string' && /^mailto:/i.test(imip) ? decodeURIComponent(imip.slice(7)).trim().toLowerCase() : null;
}

/** Where an event starts and how long it lasts. Returns null when the event has no usable start. */
export function timing(ev: JsEvent, ownerZone: string): EventTiming | null {
  const allDay = ev.showWithoutTime === true || ev.allDay === true;
  // Plain ISO instants ("2027-01-20T09:00:00Z") from a simple server.
  if (typeof ev.start === 'string' && /(Z|[+-]\d\d:?\d\d)$/i.test(ev.start)) {
    const s = Date.parse(ev.start);
    if (Number.isNaN(s)) return null;
    let e = typeof ev.end === 'string' ? Date.parse(ev.end) : NaN;
    if (Number.isNaN(e)) {
      const d = parseDuration(ev.duration);
      e = d ? s + d.days * DAY + d.ms : s + 3_600_000;
    }
    const zone = ownerZone;
    return { allDay, startLocal: utcToLocalMs(s, zone), zone, lengthMs: Math.max(0, e - s) };
  }
  const startLocal = parseLocal(ev.start);
  if (startLocal === null) return null;
  const zone = typeof ev.timeZone === 'string' && ev.timeZone && !allDay ? ev.timeZone : ownerZone;
  const dur = parseDuration(ev.duration) ?? (allDay ? { days: 1, ms: 0 } : { days: 0, ms: 0 });
  let lengthMs: number;
  if (allDay) lengthMs = (dur.days || 1) * DAY + dur.ms;
  else lengthMs = endInstant(startLocal, dur, zone) - localMsToUtc(startLocal, zone);
  return { allDay, startLocal, zone, lengthMs: Math.max(0, lengthMs) };
}

export interface OwnerInfo {
  emails: Set<string>;
  zone: string;
}

/** True when the owner organizes this event, or it has no other people in it. */
export function isOwnEvent(ev: JsEvent, owner: OwnerInfo): boolean {
  const parts = ev.participants && typeof ev.participants === 'object' ? Object.values(ev.participants as Record<string, unknown>) : [];
  const legacy = Array.isArray(ev.attendees) ? ev.attendees : [];
  if (parts.length === 0) {
    if (legacy.length === 0) return true;
    const organizer = typeof ev.organizer === 'string' ? ev.organizer.toLowerCase() : null;
    return organizer === null || owner.emails.has(organizer);
  }
  const replyTo = mailtoOf(ev.replyTo);
  if (replyTo !== null) return owner.emails.has(replyTo);
  const organizers = parts.filter((p) => p && typeof p === 'object' && ((p as any).roles?.owner === true || (p as any).roles?.chair === true));
  if (organizers.length === 0) return true;
  return organizers.some((p) => {
    const e = participantEmail(p);
    return e !== null && owner.emails.has(e);
  });
}

export interface AttendeeView {
  email: string;
  name: string | null;
  status: string;
  isOwner: boolean;
  organizer: boolean;
}

export function attendeesOf(ev: JsEvent, owner: OwnerInfo): AttendeeView[] {
  const out: AttendeeView[] = [];
  const replyTo = mailtoOf(ev.replyTo);
  if (ev.participants && typeof ev.participants === 'object') {
    for (const p of Object.values(ev.participants as Record<string, any>)) {
      const email = participantEmail(p);
      if (!email) continue;
      const organizer = p.roles?.owner === true || p.roles?.chair === true || (replyTo !== null && email === replyTo);
      out.push({
        email,
        name: typeof p.name === 'string' && p.name ? p.name : null,
        status: typeof p.participationStatus === 'string' ? p.participationStatus : 'needs-action',
        isOwner: owner.emails.has(email),
        organizer,
      });
    }
  } else if (Array.isArray(ev.attendees)) {
    for (const a of ev.attendees) {
      const email = typeof a === 'string' ? a.trim().toLowerCase() : participantEmail(a);
      if (email) out.push({ email, name: null, status: 'needs-action', isOwner: owner.emails.has(email), organizer: false });
    }
  }
  return out;
}

export function locationOf(ev: JsEvent): string {
  if (typeof ev.location === 'string') return ev.location;
  if (ev.locations && typeof ev.locations === 'object') {
    for (const l of Object.values(ev.locations as Record<string, any>)) if (l && typeof l.name === 'string' && l.name) return l.name;
  }
  if (ev.virtualLocations && typeof ev.virtualLocations === 'object') {
    for (const l of Object.values(ev.virtualLocations as Record<string, any>)) if (l && typeof l.uri === 'string' && l.uri) return l.uri;
  }
  return '';
}

/** Minutes before the start for each offset alert ("-PT15M" -> 15). */
export function alertsOf(ev: JsEvent): number[] {
  const out: number[] = [];
  if (!ev.alerts || typeof ev.alerts !== 'object') return out;
  for (const a of Object.values(ev.alerts as Record<string, any>)) {
    const off = a?.trigger?.offset;
    const d = parseDuration(off);
    if (!d || (a?.trigger?.relativeTo && a.trigger.relativeTo !== 'start')) continue;
    const minutes = -Math.round((d.days * DAY + d.ms) / 60_000);
    if (minutes >= 0) out.push(minutes);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** Which editor preset a set of rules matches ("custom" when none does). */
export function repeatPresetOf(ev: JsEvent, startLocal: number): RepeatPreset {
  const rules = Array.isArray(ev.recurrenceRules) ? ev.recurrenceRules : [];
  if (rules.length === 0) return 'none';
  if (rules.length > 1) return 'custom';
  const r = rules[0] as Record<string, any>;
  const keys = Object.keys(r).filter((k) => k !== '@type' && r[k] !== undefined && r[k] !== null);
  const freq = String(r.frequency ?? '').toLowerCase();
  const interval = r.interval ?? 1;
  const days = Array.isArray(r.byDay) ? r.byDay.map((d: any) => `${d.nthOfPeriod ?? ''}${String(d.day).toLowerCase()}`).sort() : null;
  const only = (...allowed: string[]) => keys.every((k) => allowed.includes(k));
  const startDay = WEEKDAY_CODES[isoWeekday(startLocal) - 1];
  if (freq === 'daily' && interval === 1 && only('frequency', 'interval')) return 'daily';
  if (freq === 'weekly' && interval === 1 && days && days.join(',') === 'fr,mo,th,tu,we' && only('frequency', 'interval', 'byDay')) return 'weekdays';
  if (freq === 'weekly' && only('frequency', 'interval', 'byDay') && (!days || (days.length === 1 && days[0] === startDay))) {
    if (interval === 1) return 'weekly';
    if (interval === 2) return 'biweekly';
  }
  if (freq === 'monthly' && interval === 1 && only('frequency', 'interval', 'byMonthDay') && (!r.byMonthDay || (r.byMonthDay.length === 1 && r.byMonthDay[0] === new Date(startLocal).getUTCDate()))) return 'monthly';
  if (freq === 'yearly' && interval === 1 && only('frequency', 'interval')) return 'yearly';
  return 'custom';
}

export function rulesForPreset(preset: RepeatPreset, startLocal: number): Array<Record<string, unknown>> | null {
  const day = WEEKDAY_CODES[isoWeekday(startLocal) - 1];
  const rule = (r: Record<string, unknown>) => [{ '@type': 'RecurrenceRule', ...r }];
  switch (preset) {
    case 'none':
      return null;
    case 'daily':
      return rule({ frequency: 'daily' });
    case 'weekdays':
      return rule({ frequency: 'weekly', byDay: ['mo', 'tu', 'we', 'th', 'fr'].map((d) => ({ '@type': 'NDay', day: d })) });
    case 'weekly':
      return rule({ frequency: 'weekly', byDay: [{ '@type': 'NDay', day }] });
    case 'biweekly':
      return rule({ frequency: 'weekly', interval: 2, byDay: [{ '@type': 'NDay', day }] });
    case 'monthly':
      return rule({ frequency: 'monthly', byMonthDay: [new Date(startLocal).getUTCDate()] });
    case 'yearly':
      return rule({ frequency: 'yearly' });
    default:
      return null;
  }
}

export interface CalendarInfo {
  id: string;
  name: string;
  color: string | null;
  mayWrite: boolean;
  isDefault: boolean;
}

export interface EventView {
  id: string;
  calendarId: string | null;
  uid: string | null;
  title: string;
  description: string;
  location: string;
  allDay: boolean;
  /** Instants (ISO, UTC). For all-day events: midnight to midnight in the owner's zone. */
  start: string;
  end: string;
  /** Wall clock in the owner's zone: "2027-01-20T09:00" (timed) or "2027-01-20" (all day). */
  startLocal: string;
  /** End: exclusive for all-day events ("2027-01-21" for a one-day event). */
  endLocal: string;
  timeZone: string | null;
  recurring: boolean;
  /** Original start of this instance in the event's zone, for recurring events. */
  recurrenceId: string | null;
  repeat: RepeatPreset;
  attendees: AttendeeView[];
  organizer: { email: string; name: string | null } | null;
  own: boolean;
  canEdit: boolean;
  alerts: number[];
  status: string;
  busy: boolean;
  /** The owner's own answer, when the owner is an attendee. */
  myStatus: string | null;
}

/** One view per instance of `ev` that overlaps the window [fromMs, toMs) (instants). */
export function eventViews(ev: JsEvent, owner: OwnerInfo, calendars: Map<string, CalendarInfo>, fromMs: number, toMs: number, limit = 1000): EventView[] {
  const t = timing(ev, owner.zone);
  if (!t) return [];
  const id = typeof ev.id === 'string' ? ev.id : '';
  if (!id) return [];
  const recurring = Array.isArray(ev.recurrenceRules) && ev.recurrenceRules.length > 0;
  const fromLocal = utcToLocalMs(fromMs, t.zone) - 2 * DAY;
  const toLocal = utcToLocalMs(toMs, t.zone) + 2 * DAY;
  const instances = recurring || ev.recurrenceOverrides
    ? expandEvent({ start: t.startLocal, recurrenceRules: ev.recurrenceRules, excludedRecurrenceRules: ev.excludedRecurrenceRules, recurrenceOverrides: ev.recurrenceOverrides }, { from: fromLocal, to: toLocal, maxLengthMs: t.lengthMs, limit })
    : [{ recurrenceId: t.startLocal, start: t.startLocal, patch: null }];
  const calendarId = ev.calendarIds && typeof ev.calendarIds === 'object' ? Object.keys(ev.calendarIds).find((k) => ev.calendarIds[k]) ?? null : typeof ev.calendarId === 'string' ? ev.calendarId : null;
  const cal = calendarId ? calendars.get(calendarId) : undefined;
  const own = isOwnEvent(ev, owner);
  const out: EventView[] = [];
  for (const inst of instances) {
    const merged: JsEvent = inst.patch ? { ...ev, ...stripPointers(inst.patch) } : ev;
    let startMs: number;
    let endMs: number;
    let startLocal: string;
    let endLocal: string;
    let lengthMs = t.lengthMs;
    if (inst.patch && typeof inst.patch.duration === 'string') {
      const d = parseDuration(inst.patch.duration);
      if (d) lengthMs = t.allDay ? (d.days || 1) * DAY : endInstant(inst.start, d, t.zone) - localMsToUtc(inst.start, t.zone);
    }
    if (t.allDay) {
      // All-day dates are dates, not instants: the same date in every zone.
      const days = Math.max(1, Math.round(lengthMs / DAY));
      startLocal = formatLocalDate(inst.start);
      endLocal = formatLocalDate(addDays(inst.start, days));
      startMs = localMsToUtc(parseLocal(startLocal)!, owner.zone);
      endMs = localMsToUtc(parseLocal(endLocal)!, owner.zone);
    } else {
      startMs = localMsToUtc(inst.start, t.zone);
      endMs = startMs + lengthMs;
      startLocal = formatLocal(utcToLocalMs(startMs, owner.zone)).slice(0, 16);
      endLocal = formatLocal(utcToLocalMs(endMs, owner.zone)).slice(0, 16);
    }
    if (!(endMs > fromMs && startMs < toMs) && !(endMs === startMs && startMs >= fromMs && startMs < toMs)) continue;
    const attendees = attendeesOf(merged, owner);
    const org = attendees.find((a) => a.organizer) ?? null;
    const me = attendees.find((a) => a.isOwner && !a.organizer) ?? null;
    out.push({
      id,
      calendarId,
      uid: typeof ev.uid === 'string' ? ev.uid : null,
      title: typeof merged.title === 'string' ? merged.title : typeof merged.summary === 'string' ? merged.summary : '',
      description: typeof merged.description === 'string' ? merged.description : '',
      location: locationOf(merged),
      allDay: t.allDay,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      startLocal,
      endLocal,
      timeZone: typeof ev.timeZone === 'string' ? ev.timeZone : null,
      recurring,
      recurrenceId: recurring ? formatLocal(inst.recurrenceId) : null,
      repeat: repeatPresetOf(ev, t.startLocal),
      attendees,
      organizer: org ? { email: org.email, name: org.name } : null,
      own,
      canEdit: own && (cal ? cal.mayWrite : true),
      alerts: alertsOf(merged),
      status: typeof merged.status === 'string' ? merged.status : 'confirmed',
      busy: merged.freeBusyStatus !== 'free' && merged.status !== 'cancelled' && !(me && me.status === 'declined'),
      myStatus: me ? me.status : null,
    });
  }
  return out;
}

/** Override patches may use JSON pointers ("participants/p1/participationStatus"); only top-level keys are merged here. */
function stripPointers(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) if (!k.includes('/')) out[k] = v;
  return out;
}

// ---------------------------------------------------------------- editor input -> JSCalendar

export class EventInputError extends Error {}

export interface EventInput {
  calendarId: string | null;
  title: string;
  allDay: boolean;
  /** Owner-zone wall clock: "2027-01-20T09:00" or, for all-day, "2027-01-20". */
  start: string;
  /** Exclusive end for timed events; inclusive last day for all-day events. */
  end: string;
  location: string;
  description: string;
  attendees: Array<{ email: string; name?: string | null }>;
  alerts: number[];
  repeat: RepeatPreset | 'keep';
}

const EMAIL_RE = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;

function text(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new EventInputError(`${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new EventInputError(`${field} must be text`);
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (required && clean.trim().length === 0) throw new EventInputError(`${field} must not be empty`);
  if (clean.length > max) throw new EventInputError(`${field} is too long (max ${max} characters)`);
  return clean;
}

export function parseEventInput(raw: Record<string, unknown>): EventInput {
  const title = text(raw.title, 'title', 300, true).replace(/\n+/g, ' ').trim();
  const allDay = raw.allDay === true;
  const start = text(raw.start, 'start', 20, true).trim();
  const end = text(raw.end, 'end', 20, true).trim();
  if (allDay) {
    if (!isLocalDate(start) || !isLocalDate(end)) throw new EventInputError('start and end must be dates like 2027-01-20');
    if (parseLocal(end)! < parseLocal(start)!) throw new EventInputError('The end date is before the start date');
    if (parseLocal(end)! - parseLocal(start)! > 366 * DAY) throw new EventInputError('An event can last at most a year');
  } else {
    const s = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start) ? parseLocal(start) : null;
    const e = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(end) ? parseLocal(end) : null;
    if (s === null || e === null) throw new EventInputError('start and end must look like 2027-01-20T09:00');
    if (e <= s) throw new EventInputError('The end must be after the start');
    if (e - s > 31 * DAY) throw new EventInputError('A timed event can last at most 31 days');
  }
  const attendeesRaw = raw.attendees === undefined || raw.attendees === null ? [] : raw.attendees;
  if (!Array.isArray(attendeesRaw) || attendeesRaw.length > 100) throw new EventInputError('attendees must be a list of at most 100 addresses');
  const seen = new Set<string>();
  const attendees: EventInput['attendees'] = [];
  for (const a of attendeesRaw) {
    const email = (typeof a === 'string' ? a : a && typeof a === 'object' ? String((a as Record<string, unknown>).email ?? '') : '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || email.length > 254) throw new EventInputError(`"${email.slice(0, 80)}" is not an email address`);
    if (seen.has(email)) continue;
    seen.add(email);
    const name = a && typeof a === 'object' && typeof (a as Record<string, unknown>).name === 'string' ? String((a as Record<string, unknown>).name).slice(0, 200) : null;
    attendees.push({ email, name });
  }
  const alertsRaw = raw.alerts === undefined || raw.alerts === null ? [] : raw.alerts;
  if (!Array.isArray(alertsRaw) || alertsRaw.length > 5) throw new EventInputError('alerts must be a list of at most 5 reminders');
  const alerts = [...new Set(alertsRaw.map((n) => Number(n)))];
  if (alerts.some((n) => !Number.isInteger(n) || n < 0 || n > 40_320)) throw new EventInputError('A reminder must be 0 to 40320 minutes before the start');
  const repeat = (raw.repeat ?? 'none') as EventInput['repeat'];
  if (repeat !== 'keep' && !(REPEAT_PRESETS as readonly string[]).includes(repeat)) throw new EventInputError('Unknown repeat choice');
  const calendarId = raw.calendarId === undefined || raw.calendarId === null || raw.calendarId === '' ? null : text(raw.calendarId, 'calendarId', 256).trim();
  if (calendarId !== null && !/^[A-Za-z0-9._:@=+-]{1,256}$/.test(calendarId)) throw new EventInputError('calendarId is not valid');
  return {
    calendarId,
    title,
    allDay,
    start,
    end,
    location: text(raw.location, 'location', 500).replace(/\n+/g, ' ').trim(),
    description: text(raw.description, 'description', 10_000),
    attendees,
    alerts: alerts.sort((a, b) => a - b),
    repeat,
  };
}

export function participantId(email: string): string {
  return `p-${createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 12)}`;
}

/**
 * JSCalendar properties for an editor input. `existing` keeps the server's other properties
 * (uid, recurrence overrides, attendee answers) and bumps `sequence` when the time changes.
 */
export function jscalFromInput(
  input: EventInput,
  ownerZone: string,
  owner: { email: string; name: string | null },
  existing: JsEvent | null,
  now: number,
): JsEvent {
  const ev: JsEvent = {};
  ev['@type'] = 'Event';
  ev.title = input.title;
  ev.description = input.description;
  let startLocal: number;
  if (input.allDay) {
    startLocal = parseLocal(input.start)!;
    const days = Math.round((parseLocal(input.end)! - startLocal) / DAY) + 1;
    ev.start = formatLocal(startLocal);
    ev.duration = `P${days}D`;
    ev.showWithoutTime = true;
    ev.timeZone = null;
  } else {
    startLocal = parseLocal(input.start)!;
    const endLocal = parseLocal(input.end)!;
    ev.start = formatLocal(startLocal);
    ev.timeZone = ownerZone;
    ev.duration = formatDuration(localMsToUtc(endLocal, ownerZone) - localMsToUtc(startLocal, ownerZone));
    ev.showWithoutTime = false;
  }
  ev.locations = input.location ? { l1: { '@type': 'Location', name: input.location } } : null;
  if (input.repeat !== 'keep') ev.recurrenceRules = rulesForPreset(input.repeat, startLocal);
  else if (existing && Array.isArray(existing.recurrenceRules)) ev.recurrenceRules = existing.recurrenceRules;
  ev.alerts = input.alerts.length
    ? Object.fromEntries(input.alerts.map((m, i) => [`a${i + 1}`, { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: m === 0 ? 'PT0S' : `-${formatDuration(m * 60_000)}`, relativeTo: 'start' }, action: 'display' }]))
    : null;
  ev.useDefaultAlerts = false;
  if (input.attendees.length > 0) {
    const old = new Map<string, Record<string, unknown>>();
    if (existing && existing.participants && typeof existing.participants === 'object') {
      for (const p of Object.values(existing.participants as Record<string, any>)) {
        const e = participantEmail(p);
        if (e) old.set(e, p);
      }
    }
    const participants: Record<string, unknown> = {};
    const me = owner.email.toLowerCase();
    participants[participantId(me)] = {
      '@type': 'Participant',
      ...(owner.name ? { name: owner.name } : {}),
      email: me,
      sendTo: { imip: `mailto:${me}` },
      roles: { owner: true, attendee: true },
      participationStatus: 'accepted',
    };
    for (const a of input.attendees) {
      if (a.email === me) continue;
      const prev = old.get(a.email);
      participants[participantId(a.email)] = {
        '@type': 'Participant',
        ...(a.name ? { name: a.name } : typeof prev?.name === 'string' ? { name: prev.name } : {}),
        email: a.email,
        sendTo: { imip: `mailto:${a.email}` },
        roles: { attendee: true },
        participationStatus: typeof prev?.participationStatus === 'string' ? prev.participationStatus : 'needs-action',
        expectReply: true,
      };
    }
    ev.participants = participants;
    ev.replyTo = { imip: `mailto:${me}` };
  } else {
    ev.participants = null;
    ev.replyTo = null;
  }
  if (existing) {
    const changedTime = existing.start !== ev.start || existing.duration !== ev.duration || (existing.timeZone ?? null) !== ev.timeZone || JSON.stringify(existing.recurrenceRules ?? null) !== JSON.stringify(ev.recurrenceRules ?? null);
    const seq = typeof existing.sequence === 'number' ? existing.sequence : 0;
    ev.sequence = changedTime ? seq + 1 : seq;
  } else {
    ev.sequence = 0;
  }
  ev.updated = new Date(now).toISOString().replace(/\.\d+Z$/, 'Z');
  return ev;
}

/** Owner-zone editor fields for a stored event (the first instance). */
export function editorFields(ev: JsEvent, ownerZone: string): { allDay: boolean; start: string; end: string; repeat: RepeatPreset } | null {
  const t = timing(ev, ownerZone);
  if (!t) return null;
  if (t.allDay) {
    const days = Math.max(1, Math.round(t.lengthMs / DAY));
    return { allDay: true, start: formatLocalDate(t.startLocal), end: formatLocalDate(addDays(t.startLocal, days - 1)), repeat: repeatPresetOf(ev, t.startLocal) };
  }
  const s = localMsToUtc(t.startLocal, t.zone);
  return {
    allDay: false,
    start: formatLocal(utcToLocalMs(s, ownerZone)).slice(0, 16),
    end: formatLocal(utcToLocalMs(s + t.lengthMs, ownerZone)).slice(0, 16),
    repeat: repeatPresetOf(ev, t.startLocal),
  };
}

/** The first instance of an event (searched up to about two years after its start). */
export function firstView(ev: JsEvent, owner: OwnerInfo, calendars: Map<string, CalendarInfo>): EventView | null {
  const t = timing(ev, owner.zone);
  if (!t) return null;
  const s = localMsToUtc(t.startLocal, t.zone);
  return eventViews(ev, owner, calendars, s - 2 * DAY, s + t.lengthMs + 800 * DAY, 1)[0] ?? null;
}
