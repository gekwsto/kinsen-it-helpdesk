import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { isAdmin } from "@/lib/permissions";
import { listHolidaysForAdmin } from "@/lib/services/working-calendar-service";
import { WorkingCalendarManagement } from "@/components/admin/working-calendar-management";

/**
 * Admin → Working Days Calendar. ADMIN only (the API enforces the same).
 * The application-wide holiday calendar (Greece) every working-day duration
 * excludes — see lib/date-only.ts.
 */
export default async function WorkingCalendarAdminPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!isAdmin(session.user.role)) redirect("/dashboard");

  const all = await listHolidaysForAdmin(null);
  const thisYear = new Date().getUTCFullYear();
  const initialYear = all.years.includes(thisYear) ? thisYear : all.years.length ? all.years[all.years.length - 1] : thisYear;
  const initial = await listHolidaysForAdmin(initialYear);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Working Days Calendar</h1>
        <p className="text-muted-foreground mt-1">
          Public holidays excluded from every working-day duration (Project Estimated/Actual Days, Activity Expected/Actual Days).
          Saturdays and Sundays are never working days, so a holiday on a weekend changes nothing and is not moved to another day.
          Changes apply to durations calculated from now on; stored durations are not recalculated.
        </p>
      </div>
      <WorkingCalendarManagement calendarName={initial.calendar?.name ?? null} initialYear={initialYear} initialYears={initial.years} initialHolidays={initial.holidays} />
    </div>
  );
}
