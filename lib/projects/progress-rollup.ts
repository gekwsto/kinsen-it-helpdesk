import { prisma } from "@/lib/prisma";

/**
 * Authoritative rollup snapshot returned to every caller that needs to hand
 * the RESULT (not just the fact that it ran) straight back to a client —
 * e.g. PATCH /api/activities/[id] returning it so the Project detail page
 * can update its progress bar/counters immediately from the response
 * instead of re-fetching the whole page. `progress` always reflects
 * whatever is now actually committed in Project.progress (including the
 * "left unchanged" case below), never a value computed but not persisted.
 */
export interface ProjectRollupResult {
  id: string;
  progress: number;
  completedActivities: number;
  totalActivities: number;
}

/**
 * Recomputes Project.progress as the average of its activities' STORED
 * progress (Multi-Workspace D1: an Activity's progress is set from the ONE
 * global status→percentage mapping when its status changes, and the
 * migration snapshotted historical values — a later global configuration
 * edit therefore never silently recalculates historical Project progress).
 *
 * Single query for the activity set — completedActivities/totalActivities
 * are derived from this same result, never a second count query — and at
 * most one project update.
 */
export async function recalculateProjectRollup(projectId: string): Promise<ProjectRollupResult | null> {
  const activities = await prisma.projectActivity.findMany({
    where: { projectId },
    select: { isCompleted: true, progress: true },
  });

  if (activities.length === 0) return null;

  const totalActivities = activities.length;
  const completedActivities = activities.filter((a) => a.isCompleted).length;

  // Each Activity's STORED progress (set from the global mapping at its last
  // status change; the migration snapshotted historical values) — never a
  // fresh re-resolution, so later global configuration edits never silently
  // recalculate historical Project progress.
  // (A stored value always exists, so there is no configuration-gap case.)
  const projectProgress = Math.round(activities.reduce((sum, a) => sum + a.progress, 0) / activities.length);

  await prisma.project.update({
    where: { id: projectId },
    data: { progress: projectProgress },
  });

  return { id: projectId, progress: projectProgress, completedActivities, totalActivities };
}
