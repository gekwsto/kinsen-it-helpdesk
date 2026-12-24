/**
 * THE canonical duration calculation for every date-derived duration in
 * this app — Project Expected Total Initial Days / Actual Total Days (via
 * lib/project-duration.ts), Activity Expected Days / Actual Days, their
 * client-side previews, Project Request Setup and historical import.
 * Isomorphic (no imports), so the browser previews and the server persist
 * exactly the same number.
 *
 * Durations are WORKING DAYS: Monday–Friday count; Saturday/Sunday and the
 * holidays of the application's Working Days Calendar (WorkingCalendar
 * below — loaded once per operation by lib/services/working-calendar-
 * service.ts on the server, /api/working-calendar in the browser) do not.
 * A holiday on a weekend is simply a weekend day (never counted twice, never
 * transferred to another day).
 *
 * Boundary convention: the CLOSED range [start, finish] — both the start
 * and the finish day count. So
 *   Mon 2026-10-05 -> Mon 2026-10-05 = 1   (same working day)
 *   Sat 2026-10-10 -> Sat 2026-10-10 = 0   (same weekend day)
 *   Mon 2026-10-05 -> Fri 2026-10-09 = 5   (Mon … Fri)
 *   Fri 2026-10-09 -> Mon 2026-10-12 = 2   (Fri, Mon)
 *   Thu 2026-12-24 -> Mon 2026-12-28 = 2   (Thu, Mon — Fri 25 is a holiday)
 * A finish BEFORE its start is no duration at all (null / 0 — see each
 * function).
 *
 * UTC date-only arithmetic: both inputs are reduced to their UTC calendar
 * date (how every date-only value in this app is stored — UTC midnight)
 * before counting, so local time zones and DST transitions can never shift
 * the result. O(log holidays) per range — never a per-day loop or query.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whole days since 1970-01-01 (a Thursday) of the value's UTC calendar date. */
function utcDayNumber(d: Date): number {
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / MS_PER_DAY);
}

/** 0 = Sunday … 6 = Saturday, for a utcDayNumber. Day 0 (1970-01-01) was a Thursday (4). */
function weekdayOf(dayNumber: number): number {
  return (((dayNumber + 4) % 7) + 7) % 7;
}

/** Mon–Fri days in [from, to) for day numbers with from <= to. O(1). */
function countWeekdays(from: number, to: number): number {
  const span = to - from;
  const fullWeeks = Math.floor(span / 7);
  let count = fullWeeks * 5;
  for (let day = from + fullWeeks * 7; day < to; day++) {
    const dow = weekdayOf(day);
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

/**
 * A working-day calendar: its ACTIVE holidays that fall on a weekday, as
 * sorted, de-duplicated UTC day numbers (weekend holidays are dropped at
 * build time — they are non-working days anyway). Build it with
 * buildWorkingCalendar; never mutate it.
 */
export interface WorkingCalendar {
  readonly weekdayHolidays: readonly number[];
}

/** A calendar without holidays (Mon–Fri only) — tests and pure date maths. */
export const NO_HOLIDAYS: WorkingCalendar = Object.freeze({ weekdayHolidays: Object.freeze([]) as readonly number[] });

/**
 * Builds a WorkingCalendar from holiday dates (Date at UTC midnight, or
 * "YYYY-MM-DD" / ISO strings — read on their UTC calendar date). Invalid
 * values are ignored.
 */
export function buildWorkingCalendar(holidays: Iterable<Date | string>): WorkingCalendar {
  const days = new Set<number>();
  for (const h of holidays) {
    const d = h instanceof Date ? h : new Date(h);
    if (Number.isNaN(d.getTime())) continue;
    const n = utcDayNumber(d);
    const dow = weekdayOf(n);
    if (dow !== 0 && dow !== 6) days.add(n);
  }
  return { weekdayHolidays: Array.from(days).sort((a, b) => a - b) };
}

/** Index of the first element >= value (binary search). */
function lowerBound(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Working days in the CLOSED range [from, to] (from <= to): weekdays minus weekday holidays. */
function countWorkingDaysInclusive(from: number, to: number, calendar: WorkingCalendar): number {
  const holidays = lowerBound(calendar.weekdayHolidays, to + 1) - lowerBound(calendar.weekdayHolidays, from);
  return countWeekdays(from, to + 1) - holidays;
}

/** True when the value's UTC calendar date is a working day (Mon–Fri, not a holiday) of `calendar`. */
export function isWorkingDay(value: Date | string, calendar: WorkingCalendar): boolean {
  const d = value instanceof Date ? value : new Date(value);
  const n = utcDayNumber(d);
  return countWorkingDaysInclusive(n, n, calendar) === 1;
}

/**
 * Working days in [start, finish], both days included — see this module's
 * doc comment. Null when the finish is before the start (no valid range):
 * callers decide what that means (rejected, 0, or no value).
 */
export function workingDaysBetween(start: Date, finish: Date, calendar: WorkingCalendar): number | null {
  const a = utcDayNumber(start);
  const b = utcDayNumber(finish);
  return b < a ? null : countWorkingDaysInclusive(a, b, calendar);
}

type DateInput = Date | string | null | undefined;

function toValidDate(value: DateInput): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Null-safe working-day duration for form/date-only inputs: null when
 * either date is missing or invalid, or when finish is before start (no
 * valid duration). Used by the Project duration resolver and every
 * client-side preview.
 */
export function calculateWorkingDays(start: DateInput, finish: DateInput, calendar: WorkingCalendar): number | null {
  const s = toValidDate(start);
  const f = toValidDate(finish);
  if (!s || !f) return null;
  return workingDaysBetween(s, f, calendar);
}

/** True when both values denote the same UTC calendar date (or are both null/undefined). */
export function isSameDateOnly(a: Date | null | undefined, b: Date | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return utcDayNumber(a) === utcDayNumber(b);
}

/**
 * LEGACY (completion-based) Activity.actualDays rule — no longer used by the
 * application. Since migration 20261227090000 Total Actual Days follows the
 * date-based automatic/manual contract (Start/Due Date, see
 * resolveActivityActualDays in lib/project-duration.ts). Kept only as
 * evidence for the working-days v2 backfill planner, which never writes it.
 *
 * Original description: working days from the start reference (Expected
 * Start, else Actual Start) to the real COMPLETED transition's own
 * completedAt (its UTC calendar date), both days included; 0 when it was
 * completed BEFORE the start reference.
 *
 * Unlike Expected Days (where creation/edit validation already guarantees
 * finish >= start), an Activity can legitimately be completed BEFORE its
 * own start reference (an early/ahead-of-schedule completion). The
 * business meaning of "completed early" is "zero elapsed days", never a
 * negative duration (which would multiply through taskSubTypeCost into a
 * negative cost), so this is a floor, never a reinterpretation.
 *
 */
export function actualDaysFromCompletion(startReference: Date, completedAt: Date, calendar: WorkingCalendar): number {
  return workingDaysBetween(startReference, completedAt, calendar) ?? 0;
}

/**
 * Canonical date-only serialization: the value's UTC calendar date as an
 * ISO string at exact UTC midnight ("YYYY-MM-DDT00:00:00.000Z") — how every
 * date-only value in this app is stored and read (see this module's doc
 * comment). A legacy value carrying a time-of-day keeps its UTC calendar
 * date; only the time component is dropped. Never depends on the runtime's
 * local time zone or DST.
 */
export function toDateOnlyIso(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

/**
 * Shifts a date-only value by a whole number of calendar days on its UTC
 * calendar date and serializes the result canonically (toDateOnlyIso).
 * THE shared scheduling shift for timeline drag-and-drop (Project Gantt
 * and Resource Planning, Actual and Expected): the same intended calendar
 * day results in every browser/server time zone and across DST, and
 * shifting a start and finish by the same delta preserves their duration
 * exactly. Month/year boundaries, month lengths and leap years are handled
 * by Date.UTC's own calendar rollover.
 */
export function shiftDateOnly(value: Date | string, days: number): string {
  const d = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days)).toISOString();
}

/** Whole calendar days from start to finish, on their UTC calendar dates (signed). */
export function calendarDaysBetween(start: Date | string, finish: Date | string): number {
  const a = start instanceof Date ? start : new Date(start);
  const b = finish instanceof Date ? finish : new Date(finish);
  return utcDayNumber(b) - utcDayNumber(a);
}

/**
 * Rendering bridge for date-only values: a Date at LOCAL noon on the value's
 * UTC calendar date. Local-time calendar helpers (date-fns format,
 * differenceInCalendarDays, isSameDay, startOfMonth, …) then see exactly the
 * stored calendar day in every browser/server time zone, so the server
 * render and the client hydration agree and New York shows the same day as
 * Athens. Noon (not midnight) keeps it clear of DST transitions that skip a
 * local midnight. For DATE-ONLY values only — never for genuine timestamps
 * (audit events, notifications, completedAt, createdAt), which must keep
 * their local-time rendering.
 */
export function dateOnlyAsLocalDate(value: Date | string): Date {
  const d = value instanceof Date ? value : new Date(value);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0, 0);
}
