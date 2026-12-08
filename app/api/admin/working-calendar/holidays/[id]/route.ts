import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/permissions";
import { updateHolidaySchema } from "@/lib/validations-working-calendar";
import { toHolidayRow } from "@/lib/services/working-calendar-service";
import { apiError, forbiddenResponse, unauthorizedResponse, zodErrorResponse } from "@/lib/api-errors";

/**
 * PATCH { date?, name?, isActive? } — edit, deactivate (isActive: false) or
 * reactivate a holiday. Holidays are never deleted. ADMIN only. Stored
 * Project / Activity durations are not recalculated by a calendar change.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireAdmin();
  } catch (e) {
    return (e as Error)?.message === "Unauthorized" ? unauthorizedResponse() : forbiddenResponse("Only an Administrator can manage the Working Days Calendar.");
  }
  const { id } = await params;
  const parsed = updateHolidaySchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return zodErrorResponse(parsed.error);
  const { date, name, isActive } = parsed.data;
  try {
    const updated = await prisma.workingCalendarHoliday.update({
      where: { id },
      data: { ...(date !== undefined ? { date: new Date(`${date}T00:00:00.000Z`) } : {}), ...(name !== undefined ? { name } : {}), ...(isActive !== undefined ? { isActive } : {}) },
      select: { id: true, date: true, name: true, isActive: true },
    });
    return NextResponse.json(toHolidayRow(updated));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") return NextResponse.json(apiError("not_found", "Holiday not found."), { status: 404 });
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json(apiError("duplicate_holiday_date", `${date} is already in the calendar.`, { field: "date" }), { status: 409 });
    }
    throw error;
  }
}
