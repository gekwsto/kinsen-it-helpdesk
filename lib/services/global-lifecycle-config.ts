/**
 * Global lifecycle configuration for Projects & Activities — the ONLY runtime
 * source for Activity status display (label/colour/order/enabled), terminal
 * flags, progress percentages, Activity priority order and Project terminal
 * flags (GlobalActivityStatusConfig / GlobalActivityPriorityConfig /
 * GlobalProjectStatusConfig). A multi-Workspace Project/Activity has ONE
 * lifecycle, so its configuration can't depend on which Department looks at
 * it; there is no "configuration Department" and no primary Workspace.
 *
 * The per-Department tables (ActivityStatusConfig, ActivityProgressConfig,
 * ActivityPriorityConfig, ProjectStatusConfig) are kept as read-only
 * historical reference and are never read at runtime any more. Tickets keep
 * their own Department-scoped configuration (unchanged).
 *
 * Historical progress: the migration snapshotted each Activity's displayed
 * progress into ProjectActivity.progress; that stored value is what is
 * displayed. A status change stores the CURRENT global percentage; editing the
 * global percentages later never rewrites existing Activities (no silent
 * historical recalculation) — it applies from their next status change.
 */
import { cache } from "react";
import type { ActivityPriority, ActivityStatus, ProjectStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/** Key under which every per-Department config map also exposes the global entries. */
export const GLOBAL_CONFIG_KEY = "__global__";

export interface GlobalActivityStatusRow {
  status: ActivityStatus;
  label: string;
  color: string;
  sortOrder: number;
  isEnabled: boolean;
  isTerminal: boolean;
  progressPercent: number;
}

export const getGlobalActivityStatusRows = cache(async (): Promise<GlobalActivityStatusRow[]> => {
  const rows = await prisma.globalActivityStatusConfig.findMany({ orderBy: { sortOrder: "asc" } });
  return rows.map((r) => ({ status: r.status, label: r.label, color: r.color, sortOrder: r.sortOrder, isEnabled: r.isEnabled, isTerminal: r.isTerminal, progressPercent: r.progressPercent }));
});

export const getGlobalActivityPriorityRows = cache(async (): Promise<{ priority: ActivityPriority; sortOrder: number; isEnabled: boolean }[]> => {
  return prisma.globalActivityPriorityConfig.findMany({ orderBy: { sortOrder: "asc" }, select: { priority: true, sortOrder: true, isEnabled: true } });
});

export const getGlobalProjectStatusRows = cache(async (): Promise<{ status: ProjectStatus; isTerminal: boolean }[]> => {
  return prisma.globalProjectStatusConfig.findMany({ select: { status: true, isTerminal: true } });
});

/**
 * Builds the legacy per-Department map shape (keyed by every requested id,
 * the legacy-NULL key and GLOBAL_CONFIG_KEY) with every key pointing at the
 * same global entries — callers that still pass Department ids keep working,
 * but the answer no longer depends on the Department.
 */
export function globalKeyedMap<V>(departmentIds: (string | null | undefined)[], nullKey: string, inner: V): Record<string, V> {
  const out: Record<string, V> = { [GLOBAL_CONFIG_KEY]: inner, [nullKey]: inner };
  for (const id of departmentIds) if (id) out[id] = inner;
  return out;
}

// ─── Administration (global authorization only) ─────────────────────────────

export const GLOBAL_LIFECYCLE_PERMISSION_KEYS = ["activityProgress.create", "activityProgress.edit", "activityProgress.delete"] as const;

/**
 * Organization-wide configuration may only be changed with a GLOBAL grant:
 * ADMIN, or the permission on the user's global role / global custom role.
 * Department memberships (DepartmentMembership roles) are deliberately NOT
 * consulted — a Department-scoped permission never confers authority over
 * settings that apply to every Department.
 */
export async function canManageGlobalLifecycleConfig(role: import("@prisma/client").Role, customRoleId: string | null | undefined, key: (typeof GLOBAL_LIFECYCLE_PERMISSION_KEYS)[number]): Promise<boolean> {
  const { hasPermission } = await import("@/lib/permissions");
  return hasPermission(role, key, customRoleId);
}

/** Activities currently in a status (organization-wide) — disabling a status that is in use is refused. */
export function countActivitiesInStatus(status: ActivityStatus): Promise<number> {
  return prisma.projectActivity.count({ where: { status } });
}
