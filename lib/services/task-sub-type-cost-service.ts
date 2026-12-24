/**
 * Task Sub Type daily cost → Activity cost snapshot (ProjectActivity.taskSubTypeCost).
 *
 * Policy:
 *  - A REAL change of a Task Sub Type's master cost (to a new non-null value,
 *    0 included) re-prices every OPEN Activity that references it: the
 *    Activity's own status is non-terminal AND, when it belongs to a Project,
 *    that Project's status is non-terminal. Standalone Activities included.
 *  - Terminal Activities, and EVERY Activity of a terminal Project (even one
 *    still open), keep their historical snapshot — closed work is never
 *    re-priced.
 *  - Clearing the master cost (→ null, "no fixed cost") re-prices nothing:
 *    existing snapshots stay as each Activity's own (manual) estimate.
 *  - Renaming, (de)activating or re-saving the same cost re-prices nothing.
 *  - A reopened Activity (terminal → non-terminal) whose Project, if any, is
 *    non-terminal adopts the CURRENT master cost (when one is configured).
 *  - A reopened Project (terminal → non-terminal): its NON-terminal
 *    Activities adopt the current master cost; its terminal Activities keep
 *    theirs (refreshReopenedProjectCosts, called by PATCH /api/projects/[id]).
 *  - A frozen snapshot (terminal Activity, or Activity of a terminal
 *    Project) is never refreshed by an ordinary save — only an explicit Sub
 *    Type change or an explicit manual estimate (Sub Type without a
 *    configured cost) writes it (isCostSnapshotFrozen, Activity PATCH).
 *  - Terminal = lib/status-terminal.ts's resolvers (configured flags, never
 *    status names).
 *
 * Costs themselves are never stored: Estimated/Actual Cost = snapshot ×
 * Expected/Actual Days (computeProjectFinancials), so updating the snapshot
 * is the ONLY write needed for Activity, Project, report and export figures
 * to stay consistent.
 *
 * Concurrency (lock order — the same everywhere): TaskSubType row → Project
 * row(s) (id order) → Activity row(s) (id order).
 *  - Master update: TaskSubType FOR UPDATE, then affected Projects FOR SHARE,
 *    then candidate Activities FOR UPDATE; statuses are read AFTER locking,
 *    so a concurrent completion/cancellation either committed first (and is
 *    seen as terminal) or waits for this transaction.
 *  - Activity create/edit: TaskSubType FOR SHARE (lockTaskSubTypeCostShared)
 *    at the start of its transaction, and the snapshot is read there — a
 *    concurrent master change can never be missed or overwritten with a
 *    stale value.
 *  - Project status change: the Project's Sub Types FOR SHARE BEFORE the
 *    Project row lock, then its Activities FOR UPDATE on reopen.
 */
import { Prisma, type ActivityStatus, type ProjectStatus } from "@prisma/client";
import {
  getActivityTerminalConfigsForDepartments,
  getProjectTerminalConfigsForDepartments,
  resolveActivityTerminal,
  resolveProjectTerminal,
} from "@/lib/status-terminal";
import { computeProjectFinancials } from "@/lib/services/project-financials-service";

type Tx = Prisma.TransactionClient;
type Money = Prisma.Decimal | number | string | null | undefined;

const cents = (v: Money): string | null => (v === null || v === undefined ? null : new Prisma.Decimal(v).toFixed(2));

/** True when the two costs differ (null ≠ 0; compared at cent precision, the column's scale). */
export function taskSubTypeCostChanged(before: Money, after: Money): boolean {
  return cents(before) !== cents(after);
}

async function lockCost(tx: Tx, taskSubTypeId: string, mode: "UPDATE" | "SHARE"): Promise<{ cost: Prisma.Decimal | null } | null> {
  const rows = await tx.$queryRawUnsafe<{ cost: string | null }[]>(`SELECT cost::text AS cost FROM "TaskSubType" WHERE id = $1 FOR ${mode}`, taskSubTypeId);
  if (!rows.length) return null;
  return { cost: rows[0].cost === null ? null : new Prisma.Decimal(rows[0].cost) };
}

/** Master-cost write lock (the admin PATCH). Null when the row doesn't exist. */
export const lockTaskSubTypeCostForUpdate = (tx: Tx, taskSubTypeId: string) => lockCost(tx, taskSubTypeId, "UPDATE");

/**
 * Shared lock(s) on the Task Sub Type row(s) an Activity write may snapshot
 * from — taken FIRST in the Activity transaction (lock order). Returns the
 * current committed cost per id.
 */
export async function lockTaskSubTypeCostShared(tx: Tx, taskSubTypeIds: (string | null | undefined)[]): Promise<Map<string, Prisma.Decimal | null>> {
  const out = new Map<string, Prisma.Decimal | null>();
  for (const id of Array.from(new Set(taskSubTypeIds.filter((x): x is string => !!x))).sort()) {
    const row = await lockCost(tx, id, "SHARE");
    if (row) out.set(id, row.cost);
  }
  return out;
}

export interface CostPropagationSummary {
  /** Open Activities whose snapshot was changed to the new cost. */
  updated: number;
  /** Open Activities already at the new cost (nothing written). */
  alreadyCurrent: number;
  /** Preserved: the Activity itself is terminal. */
  preservedTerminalActivity: number;
  /** Preserved: the Activity's Project is terminal (Activity open or not). */
  preservedTerminalProject: number;
  /** Projects whose Activity cost totals changed. */
  affectedProjectIds: string[];
  /** Derived totals of the RE-PRICED Activities only, before → after (EUR, 2 dp). */
  estimatedCostBefore: string;
  estimatedCostAfter: string;
  actualCostBefore: string;
  actualCostAfter: string;
}

/**
 * Re-prices every eligible open Activity of `taskSubTypeId` to `newCost`.
 * MUST run inside the transaction that holds the TaskSubType FOR UPDATE lock
 * (lockTaskSubTypeCostForUpdate) and changes the master cost.
 */
export async function propagateTaskSubTypeCost(tx: Tx, taskSubTypeId: string, newCost: Prisma.Decimal): Promise<CostPropagationSummary> {
  // Candidates: no new Activity can take this Task Sub Type meanwhile (its
  // writers need the shared lock we exclude).
  const candidates = await tx.projectActivity.findMany({ where: { taskSubTypeId }, select: { id: true, projectId: true } });
  const projectIds = Array.from(new Set(candidates.map((c) => c.projectId).filter((x): x is string => !!x))).sort();
  const activityIds = candidates.map((c) => c.id).sort();

  // Lock order: Projects (id order) → Activities (id order); then read the
  // CURRENT statuses of the locked rows.
  const projects = new Map<string, { departmentId: string | null; status: ProjectStatus }>();
  for (const pid of projectIds) {
    const [p] = await tx.$queryRaw<{ departmentId: string | null; status: ProjectStatus }[]>`SELECT "departmentId", status::text AS status FROM "Project" WHERE id = ${pid} FOR SHARE`;
    if (p) projects.set(pid, p);
  }
  const locked: { id: string; projectId: string | null; departmentId: string | null; status: ActivityStatus; taskSubTypeId: string | null; taskSubTypeCost: string | null; expectedDays: number | null; actualDays: number | null }[] = [];
  for (const aid of activityIds) {
    const [a] = await tx.$queryRaw<typeof locked>`SELECT id, "projectId", "departmentId", status::text AS status, "taskSubTypeId", "taskSubTypeCost"::text AS "taskSubTypeCost", "expectedDays", "actualDays" FROM "ProjectActivity" WHERE id = ${aid} FOR UPDATE`;
    if (a && a.taskSubTypeId === taskSubTypeId) locked.push(a);
  }

  const activityTerminal = await getActivityTerminalConfigsForDepartments(locked.map((a) => a.departmentId).filter((x): x is string => !!x));
  const projectTerminal = await getProjectTerminalConfigsForDepartments(Array.from(projects.values()).map((p) => p.departmentId).filter((x): x is string => !!x));

  const summary: CostPropagationSummary = { updated: 0, alreadyCurrent: 0, preservedTerminalActivity: 0, preservedTerminalProject: 0, affectedProjectIds: [], estimatedCostBefore: "0.00", estimatedCostAfter: "0.00", actualCostBefore: "0.00", actualCostAfter: "0.00" };
  const toUpdate: typeof locked = [];
  for (const a of locked) {
    const project = a.projectId ? projects.get(a.projectId) : undefined;
    if (project && resolveProjectTerminal(projectTerminal, project.departmentId, project.status)) { summary.preservedTerminalProject++; continue; }
    if (resolveActivityTerminal(activityTerminal, a.departmentId, a.status)) { summary.preservedTerminalActivity++; continue; }
    if (!taskSubTypeCostChanged(a.taskSubTypeCost, newCost)) { summary.alreadyCurrent++; continue; }
    toUpdate.push(a);
  }
  if (toUpdate.length) {
    await tx.projectActivity.updateMany({ where: { id: { in: toUpdate.map((a) => a.id) }, taskSubTypeId }, data: { taskSubTypeCost: newCost } });
  }
  const dec = (v: string | null) => (v === null ? null : new Prisma.Decimal(v));
  const before = computeProjectFinancials(toUpdate.map((a) => ({ taskSubTypeCost: dec(a.taskSubTypeCost), expectedDays: a.expectedDays, actualDays: a.actualDays, status: a.status })));
  const after = computeProjectFinancials(toUpdate.map((a) => ({ taskSubTypeCost: newCost, expectedDays: a.expectedDays, actualDays: a.actualDays, status: a.status })));
  summary.updated = toUpdate.length;
  summary.affectedProjectIds = Array.from(new Set(toUpdate.map((a) => a.projectId).filter((x): x is string => !!x))).sort();
  summary.estimatedCostBefore = before.estimatedCost.toFixed(2);
  summary.estimatedCostAfter = after.estimatedCost.toFixed(2);
  summary.actualCostBefore = before.actualCost.toFixed(2);
  summary.actualCostAfter = after.actualCost.toFixed(2);
  return summary;
}

/**
 * Reopen rule for an Activity write: returns the CURRENT master cost to
 * snapshot when the Activity goes from a terminal to a non-terminal status
 * and its (effective) Project, if any, is non-terminal; otherwise undefined
 * (leave the snapshot alone). `masterCosts` comes from
 * lockTaskSubTypeCostShared; a master without a configured cost (null)
 * leaves the Activity's own estimate untouched.
 */
export async function reopenedActivityCost(
  tx: Tx,
  input: { departmentId: string | null; fromStatus: ActivityStatus; toStatus: ActivityStatus; projectId: string | null; taskSubTypeId: string | null },
  masterCosts: Map<string, Prisma.Decimal | null>
): Promise<Prisma.Decimal | undefined> {
  if (!input.taskSubTypeId || input.fromStatus === input.toStatus) return undefined;
  const master = masterCosts.get(input.taskSubTypeId);
  if (master === null || master === undefined) return undefined;
  const terminal = await getActivityTerminalConfigsForDepartments(input.departmentId ? [input.departmentId] : []);
  const wasTerminal = resolveActivityTerminal(terminal, input.departmentId, input.fromStatus);
  const nowTerminal = resolveActivityTerminal(terminal, input.departmentId, input.toStatus);
  if (!wasTerminal || nowTerminal) return undefined;
  if (input.projectId) {
    const p = await tx.project.findUnique({ where: { id: input.projectId }, select: { departmentId: true, status: true } });
    if (p) {
      const pt = await getProjectTerminalConfigsForDepartments(p.departmentId ? [p.departmentId] : []);
      if (resolveProjectTerminal(pt, p.departmentId, p.status)) return undefined;
    }
  }
  return master;
}

/**
 * True when an Activity's cost snapshot is HISTORICAL (frozen): the Activity
 * itself is terminal, or its Project (if any) is terminal. A frozen snapshot
 * is never refreshed from the master cost by an ordinary save — only an
 * explicit Task Sub Type change (or an explicit manual estimate for a Sub
 * Type without a configured cost) may write it.
 */
export async function isCostSnapshotFrozen(
  db: Pick<Tx, "project">,
  a: { departmentId: string | null; status: ActivityStatus; projectId: string | null }
): Promise<boolean> {
  const at = await getActivityTerminalConfigsForDepartments(a.departmentId ? [a.departmentId] : []);
  if (resolveActivityTerminal(at, a.departmentId, a.status)) return true;
  if (!a.projectId) return false;
  const p = await db.project.findUnique({ where: { id: a.projectId }, select: { departmentId: true, status: true } });
  if (!p) return false;
  const pt = await getProjectTerminalConfigsForDepartments(p.departmentId ? [p.departmentId] : []);
  return resolveProjectTerminal(pt, p.departmentId, p.status);
}

export interface ReopenedProjectCostSummary {
  /** Non-terminal Activities re-priced to the current master cost. */
  updated: number;
  /** Terminal Activities — historical snapshot kept. */
  preservedTerminalActivity: number;
  /** Already at the current master cost, or the master has no configured cost (null → keep). */
  unchanged: number;
}

/**
 * Project reopen (terminal → non-terminal): its NON-terminal Activities adopt
 * the current master cost of their Task Sub Type; terminal Activities keep
 * their historical snapshot. A master without a configured cost (null)
 * leaves the snapshot alone.
 *
 * MUST run inside the Project-status transaction, which already holds — in
 * lock order — the Task Sub Type share locks (`masterCosts`, taken BEFORE the
 * Project row lock) and the Project row lock. Activities are locked here (id
 * order). An Activity whose Sub Type was not pre-locked (attached after the
 * caller's pre-read) is left alone: it was created/changed with a fresh
 * snapshot of the then-current master.
 */
export async function refreshReopenedProjectCosts(
  tx: Tx,
  projectId: string,
  masterCosts: Map<string, Prisma.Decimal | null>
): Promise<ReopenedProjectCostSummary> {
  const summary: ReopenedProjectCostSummary = { updated: 0, preservedTerminalActivity: 0, unchanged: 0 };
  const ids = (await tx.projectActivity.findMany({ where: { projectId, taskSubTypeId: { not: null } }, select: { id: true }, orderBy: { id: "asc" } })).map((r) => r.id);
  const locked: { id: string; projectId: string | null; departmentId: string | null; status: ActivityStatus; taskSubTypeId: string | null; taskSubTypeCost: string | null }[] = [];
  for (const aid of ids) {
    const [a] = await tx.$queryRaw<typeof locked>`SELECT id, "projectId", "departmentId", status::text AS status, "taskSubTypeId", "taskSubTypeCost"::text AS "taskSubTypeCost" FROM "ProjectActivity" WHERE id = ${aid} FOR UPDATE`;
    if (a && a.projectId === projectId && a.taskSubTypeId) locked.push(a);
  }
  const terminal = await getActivityTerminalConfigsForDepartments(locked.map((a) => a.departmentId).filter((x): x is string => !!x));
  for (const a of locked) {
    if (resolveActivityTerminal(terminal, a.departmentId, a.status)) { summary.preservedTerminalActivity++; continue; }
    const master = masterCosts.get(a.taskSubTypeId!);
    if (master === null || master === undefined || !taskSubTypeCostChanged(a.taskSubTypeCost, master)) { summary.unchanged++; continue; }
    await tx.projectActivity.update({ where: { id: a.id }, data: { taskSubTypeCost: master } });
    summary.updated++;
  }
  return summary;
}
