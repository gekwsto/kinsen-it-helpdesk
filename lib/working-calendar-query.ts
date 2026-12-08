import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * THE one query for the Working Days Calendar's active holidays — shared by
 * the app (lib/services/working-calendar-service.ts), the historical import
 * scripts and the working-days backfill tooling. Deliberately free of app
 * imports (no React, no global client) so ops scripts can bundle it.
 *
 * Fails CLOSED: when the default calendar does not exist (or the query
 * fails) it throws — a duration is never silently calculated with a
 * weekends-only calendar. An existing calendar with no active holidays is a
 * valid configuration and returns [].
 */
export class WorkingCalendarUnavailableError extends Error {
  readonly code = "working_calendar_unavailable";
  constructor(message = "The Working Days Calendar is not configured (no default calendar) — working-day durations cannot be calculated.") {
    super(message);
    this.name = "WorkingCalendarUnavailableError";
  }
}

type Db = PrismaClient | Prisma.TransactionClient;

/** Active holiday dates of the default calendar as sorted "YYYY-MM-DD" — one query. */
export async function queryActiveHolidayDates(db: Db): Promise<string[]> {
  const calendar = await db.workingCalendar.findFirst({
    where: { isDefault: true },
    select: { holidays: { where: { isActive: true }, select: { date: true }, orderBy: { date: "asc" } } },
  });
  if (!calendar) throw new WorkingCalendarUnavailableError();
  return calendar.holidays.map((h) => h.date.toISOString().slice(0, 10));
}
