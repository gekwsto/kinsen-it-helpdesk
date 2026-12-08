import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { listActiveHolidayDates, WorkingCalendarUnavailableError } from "@/lib/services/working-calendar-service";
import { apiError, unauthorizedResponse } from "@/lib/api-errors";

/**
 * GET /api/working-calendar — the default Working Days Calendar's ACTIVE
 * holiday dates ("YYYY-MM-DD"), for client-side duration previews
 * (useWorkingCalendar). Any signed-in user: dates and nothing else. The
 * server recalculates every persisted duration with the same calendar.
 */
export async function GET() {
  try {
    await requireAuth();
  } catch {
    return unauthorizedResponse();
  }
  try {
    return NextResponse.json({ holidays: await listActiveHolidayDates() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Fail closed: the client shows no calculated preview (never weekends-only).
    if (error instanceof WorkingCalendarUnavailableError) return NextResponse.json(apiError(error.code, error.message), { status: 503, headers: { "Cache-Control": "no-store" } });
    throw error;
  }
}
