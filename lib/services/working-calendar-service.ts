import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { buildWorkingCalendar, type WorkingCalendar } from "@/lib/date-only";
import { queryActiveHolidayDates, WorkingCalendarUnavailableError } from "@/lib/working-calendar-query";

export { WorkingCalendarUnavailableError };

/**
 * Working Days Calendar — server access.
 *
 * The application uses ONE calendar: the default WorkingCalendar (Greece,
 * code "GR"; no per-Company assignment). Its ACTIVE holidays are loaded with
 * a single query per operation and turned into the isomorphic
 * WorkingCalendar every duration calculation takes (lib/date-only.ts) — the
 * calculation itself never queries, and never per day. The browser gets the
 * same dates from GET /api/working-calendar (useWorkingCalendar), so previews
 * and persisted values always agree.
 */

type Db = typeof prisma | Prisma.TransactionClient;

export const DEFAULT_WORKING_CALENDAR_CODE = "GR";

/**
 * Active holiday dates of the default calendar, as "YYYY-MM-DD" (sorted).
 * Throws WorkingCalendarUnavailableError when no default calendar exists —
 * never a silent weekends-only fallback (lib/working-calendar-query.ts).
 */
export async function listActiveHolidayDates(db: Db = prisma): Promise<string[]> {
  return queryActiveHolidayDates(db);
}

/**
 * The default Working Days Calendar for a calculation. Always FRESH from the
 * given client (pass a transaction client inside a write transaction); one
 * query regardless of how many durations are then computed with it.
 */
export async function loadWorkingCalendar(db: Db = prisma): Promise<WorkingCalendar> {
  return buildWorkingCalendar(await listActiveHolidayDates(db));
}

// Framework-independent on purpose: the standalone historical import package
// bundles this module, so it must never pull in React. The request-scoped React
// memo for server-rendered pages lives in ./working-calendar-request-cache.ts
// and delegates to loadWorkingCalendar() — still the single implementation.

export interface HolidayRow {
  id: string;
  date: string;
  name: string;
  isActive: boolean;
  weekday: number;
}

const toRow = (h: { id: string; date: Date; name: string; isActive: boolean }): HolidayRow => ({
  id: h.id,
  date: h.date.toISOString().slice(0, 10),
  name: h.name,
  isActive: h.isActive,
  weekday: h.date.getUTCDay(),
});

/** The default calendar row (created by migration 20261217090000_working_days_calendar). */
export async function getDefaultCalendar(db: Db = prisma) {
  return db.workingCalendar.findFirst({ where: { isDefault: true }, select: { id: true, code: true, name: true } });
}

/** Admin listing: every holiday (active or not) of one year, plus the years that have entries. */
export async function listHolidaysForAdmin(year: number | null): Promise<{ calendar: { id: string; code: string; name: string } | null; years: number[]; holidays: HolidayRow[] }> {
  const calendar = await getDefaultCalendar();
  if (!calendar) return { calendar: null, years: [], holidays: [] };
  const all = await prisma.workingCalendarHoliday.findMany({ where: { calendarId: calendar.id }, orderBy: { date: "asc" }, select: { id: true, date: true, name: true, isActive: true } });
  const years = Array.from(new Set(all.map((h) => h.date.getUTCFullYear()))).sort((a, b) => a - b);
  const holidays = all.filter((h) => year === null || h.date.getUTCFullYear() === year).map(toRow);
  return { calendar, years, holidays };
}

export { toRow as toHolidayRow };
