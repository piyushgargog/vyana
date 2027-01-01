// packages/shared/src/health/dates.ts
// Local calendar-day helpers for the reminder planners (pure, no I/O). Owner: Vaibhav Parmar

/** One day in milliseconds, the single spelling every day length in the codebase uses. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Strict check for a `YYYY-MM-DD` date: the shape, a month from 1 to 12, and a day that exists in
 * that month and year (29 Feb only in a leap year). `new Date` alone rolls an out of range month or
 * day into the next month, so every helper below funnels through this check first.
 */
export function isValidLocalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}

/**
 * `YYYY-MM-DD` as a Date at local midnight. Throws a RangeError on a malformed date instead of
 * rolling it over, so a legacy row or a direct database write can never plan a dose on a day that
 * never existed. Callers that read dates from the database guard with isValidLocalDate first and
 * skip the bad row.
 */
export function parseLocalDate(date: string): Date {
  if (!isValidLocalDate(date)) throw new RangeError("Invalid YYYY-MM-DD date");
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** A Date as `YYYY-MM-DD` in local time. */
export function formatLocalDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** `date` plus `days` calendar days (negative goes back), as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  const d = parseLocalDate(date);
  d.setDate(d.getDate() + days);
  return formatLocalDate(d);
}

/** The calendar day (`YYYY-MM-DD`) `months` months before `date`, clamped to the shorter month. */
export function monthsAgo(date: string, months: number): string {
  const d = parseLocalDate(date);
  const day = d.getDate();
  d.setDate(1); // stepping back from the 1st never rolls into the next month
  d.setMonth(d.getMonth() - months);
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return formatLocalDate(d);
}

/** Whole calendar days from `from` to `to` (`to` later gives a positive number). */
export function daysBetween(from: string, to: string): number {
  const a = parseLocalDate(from);
  const b = parseLocalDate(to);
  return Math.round((b.getTime() - a.getTime()) / DAY_MS);
}

/** A strict `HH:MM` (24h) time, or null when the text is not one. `99:99`, `24:00`, `ab:cd` and `9:00` are all rejected instead of rolling over into another day or becoming Invalid Date. */
export function parseTimeOfDay(time: string): { hours: number; minutes: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(time);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/** A local Date at `hh:mm` on the day `date` (`YYYY-MM-DD`). Throws on a malformed time; callers with untrusted times must check `parseTimeOfDay` first. */
export function atLocalTime(date: string, time: string): Date {
  const parsed = parseTimeOfDay(time);
  if (!parsed) throw new RangeError(`Invalid time: ${time}`);
  const d = parseLocalDate(date);
  d.setHours(parsed.hours, parsed.minutes, 0, 0);
  return d;
}

/** India is UTC+5:30 all year (no daylight saving), so every India-time helper below shares this one offset. */
export const IST_OFFSET_MINUTES = 330;
const IST_OFFSET_MS = IST_OFFSET_MINUTES * 60 * 1000;

/** The India calendar day (`YYYY-MM-DD`) of a stored timestamp. */
export function istDayOf(timestamp: string): string {
  return new Date(new Date(timestamp).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** The moment `HH:MM` on `date` (`YYYY-MM-DD`) in India. The reverse of `istTime`. Throws on a malformed time; callers with untrusted times must check `parseTimeOfDay` first. */
export function istInstant(date: string, time: string): Date {
  const parsed = parseTimeOfDay(time);
  if (!parsed) throw new RangeError(`Invalid time: ${time}`);
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, parsed.hours, parsed.minutes) - IST_OFFSET_MS);
}

/** `HH:MM` in India for a moment. The reverse of `istInstant`. */
export function istTime(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(11, 16);
}

/** The next midnight in India (Asia/Kolkata), as an ISO instant — when today's count resets. */
export function nextIstMidnight(from: Date = new Date()): string {
  const ist = new Date(from.getTime() + IST_OFFSET_MS);
  const next = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 0, 0, 0);
  return new Date(next - IST_OFFSET_MS).toISOString();
}
