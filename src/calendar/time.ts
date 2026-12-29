// Time helpers for the calendar: wall-clock times in an IANA time zone, local date arithmetic
// and ISO 8601 durations. Only the built-in Intl API is used (no time zone database of our own),
// so daylight saving changes come from the platform.
//
// A "local" value is a wall-clock date and time without a zone, as JSCalendar (RFC 8984) uses
// for LocalDateTime: "2027-03-29T09:00:00". Local values are handled as plain numbers of
// milliseconds on a UTC axis ("local ms"), which keeps date arithmetic free of the server's own
// time zone.

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const DAY_MS = 86_400_000;
const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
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
    formatters.set(tz, f);
  }
  return f;
}

/** True when the platform knows this IANA time zone name. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock parts of an instant in a time zone. */
export function partsInZone(ms: number, tz: string): LocalParts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour === 24 ? 0 : out.hour, minute: out.minute, second: out.second };
}

/** The zone's offset from UTC at this instant, in ms (positive east of Greenwich). */
export function zoneOffset(ms: number, tz: string): number {
  const p = partsInZone(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Local ms (wall clock on the UTC axis) to the instant it names in `tz`. */
export function localMsToUtc(localMs: number, tz: string): number {
  // Two passes find the right offset on both sides of a change; a wall time inside a
  // spring-forward gap lands just after the gap, like most calendar programs do.
  let utc = localMs - zoneOffset(localMs, tz);
  const second = localMs - zoneOffset(utc, tz);
  if (second !== utc) {
    const third = localMs - zoneOffset(second, tz);
    utc = third === second ? second : Math.max(second, third);
  }
  return utc;
}

/** An instant to local ms in `tz`. */
export function utcToLocalMs(ms: number, tz: string): number {
  const p = partsInZone(ms, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** "2027-03-29T09:00:00" or "2027-03-29" to local ms; null when it is not a local date-time. */
export function parseLocal(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = LOCAL_RE.exec(value.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0', m[6] ?? '0'].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
  const ms = Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59));
  const back = new Date(ms);
  if (back.getUTCDate() !== d || back.getUTCMonth() !== mo - 1) return null;
  return ms;
}

export function isLocalDate(value: unknown): value is string {
  return typeof value === 'string' && DATE_RE.test(value) && parseLocal(value) !== null;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Local ms to "2027-03-29T09:00:00". */
export function formatLocal(localMs: number): string {
  const d = new Date(localMs);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Local ms to "2027-03-29". */
export function formatLocalDate(localMs: number): string {
  return formatLocal(localMs).slice(0, 10);
}

/** Local ms to "09:00". */
export function formatLocalTime(localMs: number): string {
  return formatLocal(localMs).slice(11, 16);
}

/** Start of the local day. */
export function startOfDay(localMs: number): number {
  return Math.floor(localMs / DAY_MS) * DAY_MS;
}

/** Add whole calendar days to a local value (wall clock stays the same). */
export function addDays(localMs: number, days: number): number {
  return localMs + days * DAY_MS;
}

/** Add months, clamping to the month's last day only when `clamp` is true; else null for e.g. 31 February. */
export function addMonths(localMs: number, months: number, clamp = false): number | null {
  const d = new Date(localMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const day = d.getUTCDate();
  const target = Date.UTC(y, m, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
  const last = new Date(Date.UTC(new Date(target).getUTCFullYear(), new Date(target).getUTCMonth() + 1, 0)).getUTCDate();
  if (day > last && !clamp) return null;
  return target + (Math.min(day, last) - 1) * DAY_MS;
}

/** ISO weekday of a local value: 1 Monday ... 7 Sunday. */
export function isoWeekday(localMs: number): number {
  const d = new Date(localMs).getUTCDay();
  return d === 0 ? 7 : d;
}

/** "Today" in a zone as a local date string. */
export function todayIn(nowMs: number, tz: string): string {
  return formatLocalDate(utcToLocalMs(nowMs, tz));
}

export interface ParsedDuration {
  /** Nominal days (weeks count as 7 days); added on the wall clock. */
  days: number;
  /** Exact time part in ms. */
  ms: number;
}

/** ISO 8601 / RFC 8984 duration: "PT1H30M", "P1D", "P1W", "P1DT2H", "-PT15M" (sign kept on both parts). */
export function parseDuration(value: unknown): ParsedDuration | null {
  if (typeof value !== 'string') return null;
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value.trim());
  if (!m || value.trim() === 'P' || value.trim().endsWith('T')) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const days = (Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * sign;
  const ms = ((Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0)) * 60 + Number(m[6] ?? 0)) * 1000 * sign;
  return { days, ms };
}

/** An exact length in ms as "PT1H30M" (hours may exceed 24); whole days as "P2D" when `days` is set. */
export function formatDuration(ms: number, opts: { days?: boolean } = {}): string {
  const neg = ms < 0;
  let rest = Math.round(Math.abs(ms) / 1000);
  if (opts.days && rest % 86_400 === 0 && rest > 0) return `${neg ? '-' : ''}P${rest / 86_400}D`;
  const h = Math.floor(rest / 3600);
  rest -= h * 3600;
  const mi = Math.floor(rest / 60);
  const s = rest - mi * 60;
  let out = `${neg ? '-' : ''}PT`;
  if (h) out += `${h}H`;
  if (mi) out += `${mi}M`;
  if (s || (!h && !mi)) out += `${s}S`;
  return out;
}

/** End of an event: start local ms + duration, as an instant in `tz`. */
export function endInstant(startLocal: number, duration: ParsedDuration, tz: string): number {
  return localMsToUtc(addDays(startLocal, duration.days), tz) + duration.ms;
}

/** "HH:MM" to minutes after midnight, or null. */
export function parseHm(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : value === '24:00' ? 1440 : null;
}

export const DAY = DAY_MS;
