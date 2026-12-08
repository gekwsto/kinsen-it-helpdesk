import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/permissions";
import { createHolidaySchema } from "@/lib/validations-working-calendar";
import { getDefaultCalendar, listHolidaysForAdmin, toHolidayRow } from "@/lib/services/working-calendar-service";
import { apiError, forbiddenResponse, unauthorizedResponse, zodErrorResponse } from "@/lib/api-errors";

const authError = (error: unknown) => ((error as Error)?.message === "Unauthorized" ? unauthorizedResponse() : forbiddenResponse("Only an Administrator can manage the Working Days Calendar."));

/** GET ?year=YYYY — every holiday of that year (active and inactive) + the years with entries. ADMIN only. */
export async function GET(req: NextRequest) {
  try { await requireAdmin(); } catch (e) { return authError(e); }
  const raw = req.nextUrl.searchParams.get("year");
  const year = raw && /^\d{4}$/.test(raw) ? Number(raw) : null;
  return NextResponse.json(await listHolidaysForAdmin(year));
}

/** POST { date, name } — adds a holiday; one entry per date (409 when the date exists, active or not). ADMIN only. */
export async function POST(req: NextRequest) {
  try { await requireAdmin(); } catch (e) { return authError(e); }
  const parsed = createHolidaySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return zodErrorResponse(parsed.error);
  const calendar = await getDefaultCalendar();
  if (!calendar) return NextResponse.json(apiError("calendar_missing", "The default Working Days Calendar does not exist."), { status: 500 });
  const date = new Date(`${parsed.data.date}T00:00:00.000Z`);
  try {
    const created = await prisma.workingCalendarHoliday.create({ data: { calendarId: calendar.id, date, name: parsed.data.name }, select: { id: true, date: true, name: true, isActive: true } });
    return NextResponse.json(toHolidayRow(created), { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json(apiError("duplicate_holiday_date", `${parsed.data.date} is already in the calendar — edit or reactivate that entry instead.`, { field: "date" }), { status: 409 });
    }
    throw error;
  }
}
