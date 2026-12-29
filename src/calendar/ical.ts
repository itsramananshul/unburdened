// iCalendar (RFC 5545) for iMIP (RFC 6047): the invitations, replies and cancellations the
// owner sends by email, and a small reader for invitations when the server cannot parse them.

import { attendeesOf, locationOf, participantEmail, timing, type JsEvent } from './jscal.ts';
import { DAY, formatDuration, formatLocal, localMsToUtc, parseLocal, utcToLocalMs, zoneOffset } from './time.ts';

export type ItipMethod = 'REQUEST' | 'REPLY' | 'CANCEL';
export type PartStat = 'accepted' | 'tentative' | 'declined';

const PRODID = '-//Unburdened//Calendar//EN';

export function escapeText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function quoteParam(value: string): string {
  const clean = value.replace(/["\r\n]/g, '');
  return /[;:,]/.test(clean) ? `"${clean}"` : clean;
}

/** Folds a content line at 75 octets without splitting a UTF-8 character. */
export function foldLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const out: string[] = [];
  let current = '';
  let size = 0;
  let limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (size + n > limit) {
      out.push(current);
      current = '';
      size = 0;
      limit = 74; // continuation lines start with a space
    }
    current += ch;
    size += n;
  }
  out.push(current);
  return out.join('\r\n ');
}

function utcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function localStamp(localMs: number): string {
  return formatLocal(localMs).replace(/[-:]/g, '');
}

function dateStamp(localMs: number): string {
  return formatLocal(localMs).slice(0, 10).replace(/-/g, '');
}

function rruleOf(rule: Record<string, any>, zone: string | null): string | null {
  const freq = String(rule.frequency ?? '').toUpperCase();
  if (!/^(DAILY|WEEKLY|MONTHLY|YEARLY|HOURLY|MINUTELY|SECONDLY)$/.test(freq)) return null;
  const parts = [`FREQ=${freq}`];
  if (Number.isInteger(rule.interval) && rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
  if (Number.isInteger(rule.count) && rule.count > 0) parts.push(`COUNT=${rule.count}`);
  if (typeof rule.until === 'string') {
    const u = parseLocal(rule.until);
    if (u !== null) parts.push(`UNTIL=${zone ? utcStamp(localMsToUtc(u, zone)) : localStamp(u)}`);
  }
  if (Array.isArray(rule.byDay) && rule.byDay.length) {
    parts.push(`BYDAY=${rule.byDay.map((d: any) => `${Number.isInteger(d.nthOfPeriod) ? d.nthOfPeriod : ''}${String(d.day).toUpperCase().slice(0, 2)}`).join(',')}`);
  }
  if (Array.isArray(rule.byMonthDay) && rule.byMonthDay.length) parts.push(`BYMONTHDAY=${rule.byMonthDay.join(',')}`);
  if (Array.isArray(rule.byMonth) && rule.byMonth.length) parts.push(`BYMONTH=${rule.byMonth.join(',')}`);
  if (Array.isArray(rule.bySetPosition) && rule.bySetPosition.length) parts.push(`BYSETPOS=${rule.bySetPosition.join(',')}`);
  if (typeof rule.firstDayOfWeek === 'string' && rule.firstDayOfWeek !== 'mo') parts.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`);
  return `RRULE:${parts.join(';')}`;
}

function offsetText(ms: number): string {
  const sign = ms < 0 ? '-' : '+';
  const m = Math.round(Math.abs(ms) / 60_000);
  return `${sign}${String(Math.floor(m / 60)).padStart(2, '0')}${String(m % 60).padStart(2, '0')}`;
}

/**
 * A VTIMEZONE for `zone` covering the years [fromYear, toYear], with one sub-component per
 * offset change found (searched hour by hour, then to the minute). Zones without changes get
 * a single STANDARD part.
 */
export function vtimezone(zone: string, fromYear: number, toYear: number): string[] {
  const lines = ['BEGIN:VTIMEZONE', `TZID:${zone}`];
  const start = Date.UTC(fromYear, 0, 1);
  const end = Date.UTC(toYear + 1, 0, 1);
  const parts: string[][] = [];
  let prev = zoneOffset(start, zone);
  for (let t = start + 3_600_000; t <= end; t += 3_600_000) {
    const off = zoneOffset(t, zone);
    if (off === prev) continue;
    let lo = t - 3_600_000;
    let hi = t;
    while (hi - lo > 60_000) {
      const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
      if (zoneOffset(mid, zone) === prev) lo = mid;
      else hi = mid;
    }
    const kind = off > prev ? 'DAYLIGHT' : 'STANDARD';
    parts.push([`BEGIN:${kind}`, `DTSTART:${localStamp(hi + prev)}`, `TZOFFSETFROM:${offsetText(prev)}`, `TZOFFSETTO:${offsetText(off)}`, `END:${kind}`]);
    prev = off;
  }
  if (parts.length === 0) {
    const off = zoneOffset(start, zone);
    parts.push(['BEGIN:STANDARD', `DTSTART:${fromYear}0101T000000`, `TZOFFSETFROM:${offsetText(off)}`, `TZOFFSETTO:${offsetText(off)}`, 'END:STANDARD']);
  }
  for (const p of parts) lines.push(...p);
  lines.push('END:VTIMEZONE');
  return lines;
}

function statusParam(s: string): string {
  switch (s) {
    case 'accepted':
      return 'ACCEPTED';
    case 'declined':
      return 'DECLINED';
    case 'tentative':
      return 'TENTATIVE';
    case 'delegated':
      return 'DELEGATED';
    default:
      return 'NEEDS-ACTION';
  }
}

export interface BuildOptions {
  method: ItipMethod;
  ownerZone: string;
  now: number;
  /** For REPLY: the owner's address and answer. */
  replyFrom?: { email: string; name: string | null; status: PartStat };
}

/** One VCALENDAR with the event (master only; overrides are not sent). */
export function buildItip(ev: JsEvent, opts: BuildOptions): string {
  const t = timing(ev, opts.ownerZone);
  if (!t) throw new Error('The event has no start time');
  const uid = typeof ev.uid === 'string' && ev.uid ? ev.uid : String(ev.id ?? '');
  const recurring = Array.isArray(ev.recurrenceRules) && ev.recurrenceRules.length > 0;
  const zone = t.allDay ? null : typeof ev.timeZone === 'string' && ev.timeZone ? ev.timeZone : opts.ownerZone;
  const lines: string[] = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:${PRODID}`, `METHOD:${opts.method}`, 'CALSCALE:GREGORIAN'];
  const useTzid = zone !== null && recurring && zone !== 'Etc/UTC' && zone !== 'UTC';
  if (useTzid) {
    const y = new Date(t.startLocal).getUTCFullYear();
    lines.push(...vtimezone(zone!, y, y + 2));
  }
  lines.push('BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${utcStamp(opts.now)}`);
  if (t.allDay) {
    lines.push(`DTSTART;VALUE=DATE:${dateStamp(t.startLocal)}`, `DTEND;VALUE=DATE:${dateStamp(t.startLocal + Math.max(1, Math.round(t.lengthMs / DAY)) * DAY)}`);
  } else if (useTzid) {
    lines.push(`DTSTART;TZID=${zone}:${localStamp(t.startLocal)}`, `DURATION:${formatDuration(t.lengthMs)}`);
  } else {
    const s = localMsToUtc(t.startLocal, zone!);
    lines.push(`DTSTART:${utcStamp(s)}`, `DTEND:${utcStamp(s + t.lengthMs)}`);
  }
  if (recurring && opts.method !== 'REPLY') {
    for (const r of ev.recurrenceRules) {
      const line = rruleOf(r, zone);
      if (line) lines.push(line);
    }
  }
  const seq = typeof ev.sequence === 'number' ? ev.sequence : 0;
  lines.push(`SEQUENCE:${seq}`);
  const title = typeof ev.title === 'string' ? ev.title : '';
  if (title) lines.push(`SUMMARY:${escapeText(title)}`);
  if (opts.method !== 'REPLY') {
    const loc = locationOf(ev);
    if (loc) lines.push(`LOCATION:${escapeText(loc)}`);
    if (typeof ev.description === 'string' && ev.description) lines.push(`DESCRIPTION:${escapeText(ev.description)}`);
  }
  const people = attendeesOf(ev, { emails: new Set(), zone: opts.ownerZone });
  const organizer = people.find((p) => p.organizer) ?? null;
  const replyTo = ev.replyTo && typeof ev.replyTo.imip === 'string' ? decodeURIComponent(String(ev.replyTo.imip).replace(/^mailto:/i, '')).toLowerCase() : null;
  const orgEmail = organizer?.email ?? replyTo;
  if (orgEmail) lines.push(`ORGANIZER${organizer?.name ? `;CN=${quoteParam(organizer.name)}` : ''}:mailto:${orgEmail}`);
  if (opts.method === 'REPLY') {
    const r = opts.replyFrom!;
    lines.push(`ATTENDEE;PARTSTAT=${statusParam(r.status)}${r.name ? `;CN=${quoteParam(r.name)}` : ''}:mailto:${r.email}`);
  } else {
    for (const p of people) {
      if (p.organizer && p.email === orgEmail) {
        lines.push(`ATTENDEE;ROLE=CHAIR;PARTSTAT=ACCEPTED${p.name ? `;CN=${quoteParam(p.name)}` : ''}:mailto:${p.email}`);
        continue;
      }
      lines.push(`ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=${statusParam(p.status)};RSVP=TRUE${p.name ? `;CN=${quoteParam(p.name)}` : ''}:mailto:${p.email}`);
    }
  }
  if (opts.method === 'CANCEL') lines.push('STATUS:CANCELLED');
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------- reading

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

function unescapeText(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

function parseLine(line: string): Prop | null {
  let i = 0;
  let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const segs: string[] = [];
  let cur = '';
  inQuote = false;
  for (const c of head) {
    if (c === '"') inQuote = !inQuote;
    if (c === ';' && !inQuote) {
      segs.push(cur);
      cur = '';
    } else cur += c;
  }
  segs.push(cur);
  const params: Record<string, string> = {};
  for (const s of segs.slice(1)) {
    const eq = s.indexOf('=');
    if (eq > 0) params[s.slice(0, eq).toUpperCase()] = s.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: segs[0].toUpperCase(), params, value };
}

function icsTime(p: Prop, ownerZone: string): { local: string; zone: string | null; allDay: boolean } | null {
  const v = p.value.trim();
  if (p.params.VALUE === 'DATE' || /^\d{8}$/.test(v)) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
    return m ? { local: `${m[1]}-${m[2]}-${m[3]}T00:00:00`, zone: null, allDay: true } : null;
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const local = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  if (m[7] === 'Z') return { local, zone: 'Etc/UTC', allDay: false };
  const tzid = p.params.TZID;
  if (tzid) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tzid });
      return { local, zone: tzid, allDay: false };
    } catch {
      return { local, zone: ownerZone, allDay: false };
    }
  }
  return { local, zone: null, allDay: false };
}

const PARTSTAT: Record<string, string> = { ACCEPTED: 'accepted', DECLINED: 'declined', TENTATIVE: 'tentative', DELEGATED: 'delegated', 'NEEDS-ACTION': 'needs-action' };

/**
 * Reads the first VEVENT of an iCalendar text into a JSCalendar-shaped object (with `method`).
 * Only what the invite card needs: no recurrence overrides, no alarms.
 */
export function parseIcs(text: string, ownerZone: string): JsEvent | null {
  if (text.length > 1_000_000) return null;
  const lines = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  let method: string | null = null;
  let inEvent = false;
  let depth = 0;
  const props: Prop[] = [];
  for (const raw of lines) {
    const p = parseLine(raw);
    if (!p) continue;
    if (p.name === 'METHOD' && !inEvent) method = p.value.trim().toUpperCase();
    if (p.name === 'BEGIN' && p.value.toUpperCase() === 'VEVENT') {
      if (props.length) break; // only the first event
      inEvent = true;
      depth = 0;
      continue;
    }
    if (!inEvent) continue;
    if (p.name === 'BEGIN') depth++;
    else if (p.name === 'END' && p.value.toUpperCase() === 'VEVENT' && depth === 0) {
      inEvent = false;
      continue;
    } else if (p.name === 'END') depth--;
    else if (depth === 0) props.push(p);
  }
  if (props.length === 0) return null;
  const get = (n: string) => props.find((p) => p.name === n) ?? null;
  const ev: JsEvent = { '@type': 'Event' };
  if (method) ev.method = method.toLowerCase();
  const uid = get('UID');
  if (uid) ev.uid = uid.value.trim();
  const summary = get('SUMMARY');
  ev.title = summary ? unescapeText(summary.value) : '';
  const desc = get('DESCRIPTION');
  if (desc) ev.description = unescapeText(desc.value);
  const loc = get('LOCATION');
  if (loc && loc.value.trim()) ev.locations = { l1: { '@type': 'Location', name: unescapeText(loc.value) } };
  const seq = get('SEQUENCE');
  if (seq && /^\d+$/.test(seq.value.trim())) ev.sequence = Number(seq.value.trim());
  const status = get('STATUS');
  if (status) ev.status = status.value.trim().toLowerCase();
  const ds = get('DTSTART');
  const start = ds ? icsTime(ds, ownerZone) : null;
  if (!start) return null;
  ev.start = start.local;
  ev.timeZone = start.zone;
  ev.showWithoutTime = start.allDay;
  const de = get('DTEND');
  const dur = get('DURATION');
  const end = de ? icsTime(de, ownerZone) : null;
  if (end) {
    const s = parseLocal(start.local)!;
    const e = parseLocal(end.local)!;
    let ms: number;
    if (start.allDay) ms = e - s;
    else {
      const sz = start.zone ?? ownerZone;
      const ez = end.zone ?? sz;
      ms = localMsToUtc(e, ez) - localMsToUtc(s, sz);
    }
    ev.duration = formatDuration(Math.max(0, ms), { days: start.allDay });
  } else if (dur) {
    ev.duration = dur.value.trim();
  } else {
    ev.duration = start.allDay ? 'P1D' : 'PT0S';
  }
  const rrule = get('RRULE');
  if (rrule) {
    const r: Record<string, unknown> = { '@type': 'RecurrenceRule' };
    for (const kv of rrule.value.split(';')) {
      const [k, v] = kv.split('=');
      if (!k || v === undefined) continue;
      const key = k.toUpperCase();
      if (key === 'FREQ') r.frequency = v.toLowerCase();
      else if (key === 'INTERVAL') r.interval = Number(v);
      else if (key === 'COUNT') r.count = Number(v);
      else if (key === 'UNTIL') {
        const u = icsTime({ name: 'UNTIL', params: {}, value: v }, ownerZone);
        if (u) r.until = u.zone === 'Etc/UTC' && start.zone && start.zone !== 'Etc/UTC' ? formatLocal(utcToLocalMs(localMsToUtc(parseLocal(u.local)!, 'Etc/UTC'), start.zone)) : u.local;
      } else if (key === 'BYDAY') {
        r.byDay = v.split(',').map((d) => {
          const m = /^([+-]?\d+)?([A-Z]{2})$/i.exec(d.trim());
          return m ? { '@type': 'NDay', day: m[2].toLowerCase(), ...(m[1] ? { nthOfPeriod: Number(m[1]) } : {}) } : null;
        }).filter(Boolean);
      } else if (key === 'BYMONTHDAY') r.byMonthDay = v.split(',').map(Number);
      else if (key === 'BYMONTH') r.byMonth = v.split(',');
      else if (key === 'BYSETPOS') r.bySetPosition = v.split(',').map(Number);
      else if (key === 'WKST') r.firstDayOfWeek = v.toLowerCase();
    }
    if (r.frequency) ev.recurrenceRules = [r];
  }
  const participants: Record<string, unknown> = {};
  let n = 0;
  const org = get('ORGANIZER');
  let orgEmail: string | null = null;
  if (org && /^mailto:/i.test(org.value.trim())) {
    orgEmail = decodeURIComponent(org.value.trim().slice(7)).toLowerCase();
    ev.replyTo = { imip: `mailto:${orgEmail}` };
    participants[`p${++n}`] = { '@type': 'Participant', email: orgEmail, sendTo: { imip: `mailto:${orgEmail}` }, roles: { owner: true }, ...(org.params.CN ? { name: org.params.CN } : {}) };
  }
  for (const a of props.filter((p) => p.name === 'ATTENDEE')) {
    if (!/^mailto:/i.test(a.value.trim())) continue;
    const email = decodeURIComponent(a.value.trim().slice(7)).toLowerCase();
    const existing = Object.values(participants).find((p) => participantEmail(p) === email) as Record<string, any> | undefined;
    const status = PARTSTAT[(a.params.PARTSTAT ?? 'NEEDS-ACTION').toUpperCase()] ?? 'needs-action';
    if (existing) {
      existing.roles = { ...existing.roles, attendee: true };
      existing.participationStatus = status;
      continue;
    }
    participants[`p${++n}`] = { '@type': 'Participant', email, sendTo: { imip: `mailto:${email}` }, roles: { attendee: true }, participationStatus: status, ...(a.params.CN ? { name: a.params.CN } : {}) };
  }
  if (n > 0) ev.participants = participants;
  return ev;
}
