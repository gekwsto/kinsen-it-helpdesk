import { calculateWorkingDays, type WorkingCalendar } from "@/lib/date-only";

/**
 * Project duration resolution — the ONE canonical mechanism for both
 * Project duration fields:
 *
 *   Expected Total Initial Days  (expectedStartDate -> expectedFinishDate)
 *     stored as Project.expectedTotalInitialDays / expectedTotalInitialDaysOverridden
 *   Actual Total Days            (startDate -> endDate)
 *     stored as Project.actualTotalDays / actualTotalDaysOverridden
 *
 * Each duration is either AUTOMATIC (overridden = false: the value is the
 * WORKING-DAY count of its own two dates, both included, excluding the
 * Working Days Calendar's holidays — lib/date-only.ts —
 * recalculated whenever those dates change) or MANUAL (overridden = true:
 * a user-entered non-negative number of working days that date changes
 * never touch). A
 * duration never modifies its dates.
 *
 * Isomorphic (no server-only imports) so the create/edit forms preview the
 * automatic value with exactly the same calculation the server persists.
 * Activity Expected Days reuses the same resolution (resolveActivityExpectedDays).
 */

/** Upper bound for a manual override — well beyond any real Project, guards against absurd input. */
export const MAX_PROJECT_DURATION_DAYS = 100000;

type DateInput = Date | string | null | undefined;

/**
 * The automatic (calculated) duration in WORKING DAYS (Mon–Fri minus the
 * calendar's holidays, [start, finish] both included — see lib/date-only.ts,
 * the single canonical calculation). Null when either date is
 * missing/invalid, or when finish is before start.
 */
export function calculateProjectDurationDays(start: DateInput, finish: DateInput, calendar: WorkingCalendar): number | null {
  return calculateWorkingDays(start, finish, calendar);
}

export interface ResolvedProjectDuration {
  value: number | null;
  overridden: boolean;
}

/**
 * Resolves the persisted state of one duration.
 *
 * `override`:
 *   - a number    -> manual override with that value (dates ignored)
 *   - null        -> reset to automatic (recalculated from the dates)
 *   - undefined   -> keep the current mode: a manual override stays exactly
 *                    as it is; an automatic value is recalculated from the
 *                    (possibly changed) dates
 *
 * Callers only invoke this when a duration's dates actually CHANGED or the
 * mode is explicitly switched — see PATCH /api/projects/[id].
 */
export function resolveProjectDuration(params: {
  start: DateInput;
  finish: DateInput;
  override: number | null | undefined;
  current?: ResolvedProjectDuration | null;
  /** The Working Days Calendar (lib/services/working-calendar-service.ts / useWorkingCalendar). */
  calendar: WorkingCalendar;
}): ResolvedProjectDuration {
  const { start, finish, override, current, calendar } = params;
  if (typeof override === "number") return { value: override, overridden: true };
  if (override === undefined && current?.overridden) return { value: current.value, overridden: true };
  return { value: calculateProjectDurationDays(start, finish, calendar), overridden: false };
}

/**
 * Activity Expected Days — the SAME manual/automatic semantics as the
 * Project-level Expected Total Initial Days (resolveProjectDuration above),
 * for EVERY Activity (request-origin, regular Project or standalone),
 * persisted as ProjectActivity.expectedDays + expectedDaysOverridden:
 *
 *   override number    → MANUAL: that value; survives later date changes
 *   override null      → reset to AUTOMATIC: recalculated from the dates
 *   override undefined → keep the mode: a manual value stays as stored; an
 *                        automatic one is recalculated only when an
 *                        Expected date actually changed
 *
 * The single rule for every caller (create, edit form, inline date edit,
 * Project Gantt / Resource Planning drag — all through the Activity API).
 * Returns null when Expected Days must be left exactly as stored.
 */
export function resolveActivityExpectedDays(params: {
  override: number | null | undefined;
  expectedDatesChanged: boolean;
  start: DateInput;
  finish: DateInput;
  current: ResolvedProjectDuration | null;
  calendar: WorkingCalendar;
}): ResolvedProjectDuration | null {
  const { override, expectedDatesChanged, start, finish, current, calendar } = params;
  if (override === undefined && !expectedDatesChanged) return null;
  return resolveProjectDuration({ start, finish, override, current, calendar });
}

/**
 * Activity Total Actual Days — the SAME manual/automatic contract as
 * resolveActivityExpectedDays, on the Activity's OWN Actual dates
 * (startDate -> dueDate), for EVERY Activity and EVERY status, persisted as
 * ProjectActivity.actualDays + actualDaysOverridden:
 *
 *   override number    → MANUAL: that value; survives later date changes
 *   override null      → reset to AUTOMATIC: recalculated from the dates
 *   override undefined → keep the mode: a manual value stays as stored; an
 *                        automatic one is recalculated only when Start Date
 *                        or Due Date actually changed
 *
 * Never derived from Expected dates, completedAt, the current date or a
 * status transition — completing / reopening never calls this. Returns null
 * when Total Actual Days must be left exactly as stored.
 */
export function resolveActivityActualDays(params: {
  override: number | null | undefined;
  actualDatesChanged: boolean;
  start: DateInput;
  finish: DateInput;
  current: ResolvedProjectDuration | null;
  calendar: WorkingCalendar;
}): ResolvedProjectDuration | null {
  const { override, actualDatesChanged, start, finish, current, calendar } = params;
  if (override === undefined && !actualDatesChanged) return null;
  return resolveProjectDuration({ start, finish, override, current, calendar });
}
