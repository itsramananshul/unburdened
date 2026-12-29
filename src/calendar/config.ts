// The "inbox.calendar" settings: working hours for Share availability and Find time, and the
// owner's meeting links.

export interface MeetingLink {
  name: string;
  url: string;
}

export interface CalendarConfig {
  /** ISO weekdays that count as working days (1 = Monday ... 7 = Sunday). */
  workDays: number[];
  /** "HH:MM" in the owner's timezone. */
  workStart: string;
  workEnd: string;
  /** Default meeting length in minutes for Share availability and Find time. */
  meetingMinutes: number;
  /** Free minutes kept before and after other events. */
  bufferMinutes: number;
  /** How many days ahead Share availability looks. */
  daysAhead: number;
  /** At most this many slots in the Share availability text. */
  maxSlots: number;
  meetingLinks: MeetingLink[];
  jitsi: { enabled: boolean; serverUrl: string };
}

export function defaultCalendarConfig(): CalendarConfig {
  return {
    workDays: [1, 2, 3, 4, 5],
    workStart: '09:00',
    workEnd: '17:00',
    meetingMinutes: 30,
    bufferMinutes: 10,
    daysAhead: 5,
    maxSlots: 6,
    meetingLinks: [],
    jitsi: { enabled: false, serverUrl: 'https://meet.jit.si' },
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const HM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function intIn(v: unknown, lo: number, hi: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
}

function httpsUrl(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function parseCalendarConfig(raw: unknown, errors: string[], warnings: string[]): CalendarConfig {
  const cfg = defaultCalendarConfig();
  if (raw === undefined || raw === null) return cfg;
  if (!isObj(raw)) {
    errors.push('inbox.calendar must be an object');
    return cfg;
  }
  const known = ['workDays', 'workStart', 'workEnd', 'meetingMinutes', 'bufferMinutes', 'daysAhead', 'maxSlots', 'meetingLinks', 'jitsi'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) warnings.push(`unknown key inbox.calendar.${k} ignored`);

  if (raw.workDays !== undefined) {
    const d = raw.workDays;
    if (!Array.isArray(d) || d.length === 0 || d.some((n) => !intIn(n, 1, 7))) errors.push('inbox.calendar.workDays must be a list of weekdays 1 (Monday) to 7 (Sunday)');
    else cfg.workDays = [...new Set(d as number[])].sort((a, b) => a - b);
  }
  for (const key of ['workStart', 'workEnd'] as const) {
    if (raw[key] === undefined) continue;
    const v = raw[key];
    if (typeof v !== 'string' || !HM_RE.test(v)) errors.push(`inbox.calendar.${key} must be a time like "09:00"`);
    else cfg[key] = v;
  }
  if (cfg.workEnd <= cfg.workStart) errors.push('inbox.calendar.workEnd must be later than workStart');
  if (raw.meetingMinutes !== undefined) {
    if (!intIn(raw.meetingMinutes, 5, 480)) errors.push('inbox.calendar.meetingMinutes must be a whole number from 5 to 480');
    else cfg.meetingMinutes = raw.meetingMinutes;
  }
  if (raw.bufferMinutes !== undefined) {
    if (!intIn(raw.bufferMinutes, 0, 120)) errors.push('inbox.calendar.bufferMinutes must be a whole number from 0 to 120');
    else cfg.bufferMinutes = raw.bufferMinutes;
  }
  if (raw.daysAhead !== undefined) {
    if (!intIn(raw.daysAhead, 1, 30)) errors.push('inbox.calendar.daysAhead must be a whole number from 1 to 30');
    else cfg.daysAhead = raw.daysAhead;
  }
  if (raw.maxSlots !== undefined) {
    if (!intIn(raw.maxSlots, 1, 20)) errors.push('inbox.calendar.maxSlots must be a whole number from 1 to 20');
    else cfg.maxSlots = raw.maxSlots;
  }
  if (raw.meetingLinks !== undefined && raw.meetingLinks !== null) {
    if (!Array.isArray(raw.meetingLinks) || raw.meetingLinks.length > 10) {
      errors.push('inbox.calendar.meetingLinks must be a list of at most 10 links');
    } else {
      const links: MeetingLink[] = [];
      raw.meetingLinks.forEach((l, i) => {
        const w = `inbox.calendar.meetingLinks[${i}]`;
        if (!isObj(l)) {
          errors.push(`${w} must be an object with name and url`);
          return;
        }
        const name = typeof l.name === 'string' ? l.name.trim() : '';
        if (!name || name.length > 40 || CONTROL_RE.test(name)) {
          errors.push(`${w}.name must be a short name (1-40 characters)`);
          return;
        }
        const url = httpsUrl(l.url);
        if (!url || url.length > 500) {
          errors.push(`${w}.url must be an https:// address`);
          return;
        }
        links.push({ name, url });
      });
      cfg.meetingLinks = links;
    }
  }
  if (raw.jitsi !== undefined && raw.jitsi !== null) {
    const j = raw.jitsi;
    if (!isObj(j)) {
      errors.push('inbox.calendar.jitsi must be an object');
    } else {
      for (const k of Object.keys(j)) if (!['enabled', 'serverUrl'].includes(k)) warnings.push(`unknown key inbox.calendar.jitsi.${k} ignored`);
      if (j.enabled !== undefined && typeof j.enabled !== 'boolean') errors.push('inbox.calendar.jitsi.enabled must be true or false');
      else if (typeof j.enabled === 'boolean') cfg.jitsi.enabled = j.enabled;
      if (j.serverUrl !== undefined && j.serverUrl !== '') {
        const url = httpsUrl(j.serverUrl);
        if (!url) errors.push('inbox.calendar.jitsi.serverUrl must be an https:// address');
        else {
          const u = new URL(url);
          if (u.search || u.hash) errors.push('inbox.calendar.jitsi.serverUrl must not have a query or #');
          else cfg.jitsi.serverUrl = url.replace(/\/+$/, '');
        }
      }
    }
  }
  return cfg;
}
