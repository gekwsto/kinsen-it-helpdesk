import { Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { buildActivityListWhere } from "@/lib/services/department-scope-service";
import { computeProjectFinancials, type ActivityFinancialInputs } from "@/lib/services/project-financials-service";

/**
 * Activity-derived data on Project surfaces (detail page, Project API, Excel
 * exports, list counts, Activity-based list filters, Gantt bars).
 *
 * Project visibility never grants Activity visibility. One rule, the
 * Activity LIST rule (buildActivityListWhere: the viewer's own activity.view
 * Departments/Workspaces, organization-wide Activity scope, or a view-all
 * role), decides which Activities a viewer may see on any Project surface:
 *
 *  - per-Activity data (rows, counts, filters, Gantt bars) only ever
 *    includes Activities the viewer may see;
 *  - a Project-wide rollup over ALL its Activities (Estimated/Actual Cost)
 *    is shown only when the viewer can see EVERY Activity of the Project,
 *    and withheld otherwise. A partial sum would either mislead or, by
 *    difference, reveal hidden Activities.
 *
 * Persisted Project fields (progress, Facilities costs, dates) are Project
 * information and are not affected. Nothing here changes stored data or the
 * financial calculation itself (computeProjectFinancials).
 */

const NO_MATCH: Prisma.ProjectActivityWhereInput = { id: { in: [] } };

/** Prisma where for the Activities `userId` may see on Project surfaces; `{}` means every Activity. */
export async function getViewableActivityWhere(userId: string, role: Role): Promise<Prisma.ProjectActivityWhereInput> {
  const scope = await buildActivityListWhere(userId, role);
  return "denied" in scope ? NO_MATCH : (scope as Prisma.ProjectActivityWhereInput);
}

export function isUnrestrictedActivityWhere(where: Prisma.ProjectActivityWhereInput): boolean {
  return Object.keys(where).length === 0;
}

/**
 * The viewer-visible subset of one Project's already-loaded Activities, and
 * whether that subset is the whole set (`complete`).
 */
export async function partitionProjectActivities<T extends { id: string }>(
  userId: string,
  role: Role,
  projectId: string,
  activities: T[]
): Promise<{ visible: T[]; complete: boolean }> {
  const where = await getViewableActivityWhere(userId, role);
  if (isUnrestrictedActivityWhere(where)) return { visible: activities, complete: true };
  const rows = await prisma.projectActivity.findMany({ where: { AND: [{ projectId }, where] }, select: { id: true } });
  const ids = new Set(rows.map((r) => r.id));
  const visible = activities.filter((a) => ids.has(a.id));
  return { visible, complete: visible.length === activities.length };
}

/** Project Estimated/Actual Cost for this viewer: the full rollup when they see every Activity, otherwise withheld (null). */
export function projectFinancialsForViewer(
  allActivities: ActivityFinancialInputs[],
  complete: boolean
): { estimatedCost: string | null; actualCost: string | null; financialsRestricted: boolean } {
  if (!complete) return { estimatedCost: null, actualCost: null, financialsRestricted: true };
  const { estimatedCost, actualCost } = computeProjectFinancials(allActivities);
  return { estimatedCost: estimatedCost.toString(), actualCost: actualCost.toString(), financialsRestricted: false };
}
