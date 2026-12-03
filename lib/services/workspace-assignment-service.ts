/**
 * Multi-Workspace consistency — THE single transactional implementation of
 * the approved rules for "Department Belongs to" (record.departmentId) and
 * "Implemented by" (Project/ActivityImplementationWorkspace). Every write path
 * (create, edit, link/move, business-Department change) goes through here;
 * callers authorize first (workspace-authorization-service.ts) and pass the
 * transaction.
 *
 * Rules:
 *  - >= 1 implementation Workspace per Project / Activity; no duplicates.
 *  - NEWLY associated Workspaces must be active Departments; existing
 *    associations to since-deactivated Departments are kept.
 *  - Implementation Sub-department (optional, per association) must belong to
 *    that association's own Department.
 *  - Activity Workspaces ⊆ parent Project Workspaces.
 *  - A Project Workspace can't be removed while an Activity references it.
 *  - Adding a Project Workspace never assigns it to existing Activities.
 *  - Business Department and Workspaces never change each other.
 *  - Project business-Department change: only Activities currently
 *    INHERITING the previous business Department follow; historical
 *    exceptions keep theirs; incompatible business Sub-departments are
 *    cleared (audited); Workspaces and implementation Sub-departments are
 *    never touched.
 *  - Linking/moving an Activity into a Project: Workspaces validated against
 *    the destination (never rewritten); business Department inherited.
 *
 * Concurrency: every operation that reads or changes a Project's Workspaces,
 * or an Activity's Workspaces against its Project, first takes the Project's
 * `FOR UPDATE` row lock — a concurrent Workspace removal and Activity
 * creation/relink/reassignment are serialized and re-validated.
 *
 * Audit: every change writes a WorkspaceAssignmentAuditEvent in the same
 * transaction (durable ids + label snapshots; survives later deletion).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export type Tx = Prisma.TransactionClient;

export interface WorkspaceSelection {
  departmentId: string;
  /** Optional implementation Sub-department within departmentId. */
  subDepartmentId?: string | null;
}

export interface AuditActor {
  userId: string | null;
  label: string | null;
}

export class WorkspaceRuleError extends Error {
  constructor(
    public readonly code:
      | "workspace_required"
      | "duplicate_workspace"
      | "inactive_department"
      | "unknown_department"
      | "invalid_implementation_sub_department"
      | "workspace_in_use"
      | "not_subset_of_project"
      | "project_not_found"
      | "project_department_required"
      | "activity_not_found",
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

export async function lockProject(tx: Tx, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`;
}
export async function lockActivity(tx: Tx, activityId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "ProjectActivity" WHERE id = ${activityId} FOR UPDATE`;
}

/** Validates a desired selection: >= 1, unique, Departments exist, new ones active, implementation Sub-departments belong to their own Department. */
async function validateSelection(tx: Tx, desired: WorkspaceSelection[], existingIds: Set<string>): Promise<void> {
  if (desired.length === 0) throw new WorkspaceRuleError("workspace_required", "Select at least one implementing department.");
  const ids = desired.map((d) => d.departmentId);
  if (new Set(ids).size !== ids.length) throw new WorkspaceRuleError("duplicate_workspace", "The same department was selected more than once.");
  const depts = await tx.department.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isActive: true } });
  const byId = new Map(depts.map((d) => [d.id, d]));
  for (const id of ids) {
    const d = byId.get(id);
    if (!d) throw new WorkspaceRuleError("unknown_department", "One of the selected departments no longer exists.", { departmentId: id });
    if (!d.isActive && !existingIds.has(id)) throw new WorkspaceRuleError("inactive_department", `"${d.name}" is inactive and can't be newly selected.`, { departmentId: id });
  }
  const subIds = desired.map((d) => d.subDepartmentId).filter((s): s is string => !!s);
  if (subIds.length > 0) {
    const subs = await tx.subDepartment.findMany({ where: { id: { in: subIds } }, select: { id: true, departmentId: true } });
    const subById = new Map(subs.map((s) => [s.id, s]));
    for (const d of desired) {
      if (!d.subDepartmentId) continue;
      const s = subById.get(d.subDepartmentId);
      if (!s || s.departmentId !== d.departmentId) {
        throw new WorkspaceRuleError("invalid_implementation_sub_department", "An implementation sub-department must belong to its own implementing department.", { departmentId: d.departmentId, subDepartmentId: d.subDepartmentId });
      }
    }
  }
}

async function audit(
  tx: Tx,
  entityType: "PROJECT" | "ACTIVITY",
  entityId: string,
  entityLabel: string,
  action: Prisma.WorkspaceAssignmentAuditEventCreateInput["action"],
  actor: AuditActor,
  previousState: Prisma.InputJsonValue,
  resultingState: Prisma.InputJsonValue,
  extra?: { reason?: string | null; metadata?: Prisma.InputJsonValue }
) {
  await tx.workspaceAssignmentAuditEvent.create({
    data: { entityType, entityId, entityLabel, action, actorId: actor.userId, actorLabel: actor.label, previousState, resultingState, reason: extra?.reason ?? null, metadata: extra?.metadata },
  });
}

const sel = (rows: { departmentId: string; subDepartmentId: string | null }[]) =>
  rows.map((r) => ({ departmentId: r.departmentId, subDepartmentId: r.subDepartmentId })).sort((a, b) => a.departmentId.localeCompare(b.departmentId));

// ─── Projects ───────────────────────────────────────────────────────────────

/** New Project: its explicitly selected implementation Workspaces. */
export async function initializeProjectWorkspaces(tx: Tx, project: { id: string; title: string }, desired: WorkspaceSelection[], actor: AuditActor, extra?: { reason?: string | null; metadata?: Prisma.InputJsonValue }): Promise<void> {
  await validateSelection(tx, desired, new Set());
  await tx.projectImplementationWorkspace.createMany({ data: desired.map((d) => ({ projectId: project.id, departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null, createdById: actor.userId })) });
  await audit(tx, "PROJECT", project.id, project.title, "WORKSPACES_INITIALIZED", actor, { implementationWorkspaces: [] }, { implementationWorkspaces: sel(desired.map((d) => ({ departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null }))) }, extra);
}

/**
 * Historical import ONLY: records (audit) that a Project was created with NO
 * implementation Workspace — the source named a Team that matches no
 * Department, and the approved rule forbids defaulting it from Department
 * Belongs to. Writes no association; the DB integrity trigger permits an
 * empty set only for a Project linked to a HISTORICAL_IMPORT request.
 * Every other path keeps the >= 1 rule (validateSelection).
 */
export async function recordHistoricalEmptyProjectWorkspaces(tx: Tx, project: { id: string; title: string }, actor: AuditActor): Promise<void> {
  await audit(tx, "PROJECT", project.id, project.title, "WORKSPACES_INITIALIZED", actor, { implementationWorkspaces: [] }, { implementationWorkspaces: [] }, { metadata: { source: "historical_import", explicitlyEmpty: true } });
}

export interface WorkspaceDiff {
  added: WorkspaceSelection[];
  removed: string[];
  subDepartmentChanged: WorkspaceSelection[];
}

export async function diffProjectWorkspaces(tx: Tx, projectId: string, desired: WorkspaceSelection[]): Promise<{ current: { departmentId: string; subDepartmentId: string | null }[]; diff: WorkspaceDiff }> {
  const current = await tx.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true, subDepartmentId: true } });
  return { current, diff: diffSelections(current, desired) };
}

function diffSelections(current: { departmentId: string; subDepartmentId: string | null }[], desired: WorkspaceSelection[]): WorkspaceDiff {
  const cur = new Map(current.map((c) => [c.departmentId, c.subDepartmentId]));
  const want = new Map(desired.map((d) => [d.departmentId, d.subDepartmentId ?? null]));
  return {
    added: desired.filter((d) => !cur.has(d.departmentId)),
    removed: current.filter((c) => !want.has(c.departmentId)).map((c) => c.departmentId),
    subDepartmentChanged: desired.filter((d) => cur.has(d.departmentId) && (cur.get(d.departmentId) ?? null) !== (d.subDepartmentId ?? null)),
  };
}

/**
 * Replaces a Project's implementation Workspaces with `desired` (caller has
 * authorized every add/remove/sub-department change in the returned diff —
 * see applyProjectWorkspaceChanges for the authorize-then-apply flow).
 */
export async function setProjectWorkspaces(tx: Tx, project: { id: string; title: string }, desired: WorkspaceSelection[], actor: AuditActor): Promise<WorkspaceDiff> {
  await lockProject(tx, project.id);
  const current = await tx.projectImplementationWorkspace.findMany({ where: { projectId: project.id }, select: { departmentId: true, subDepartmentId: true } });
  await validateSelection(tx, desired, new Set(current.map((c) => c.departmentId)));
  const diff = diffSelections(current, desired);
  if (diff.removed.length > 0) {
    const inUse = await tx.activityImplementationWorkspace.findMany({
      where: { departmentId: { in: diff.removed }, activity: { projectId: project.id } },
      select: { departmentId: true, activity: { select: { id: true, title: true } }, department: { select: { name: true } } },
    });
    if (inUse.length > 0) {
      const names = [...new Set(inUse.map((u) => u.department.name))].join(", ");
      throw new WorkspaceRuleError(
        "workspace_in_use",
        `${names} can't be removed: ${inUse.length} activit${inUse.length === 1 ? "y is" : "ies are"} still implemented by it. Reassign ${inUse.length === 1 ? "that activity" : "those activities"} first.`,
        { activities: inUse.map((u) => ({ id: u.activity.id, title: u.activity.title, departmentId: u.departmentId })) }
      );
    }
  }
  const before = sel(current);
  for (const d of diff.removed) await tx.projectImplementationWorkspace.delete({ where: { projectId_departmentId: { projectId: project.id, departmentId: d } } });
  if (diff.added.length) await tx.projectImplementationWorkspace.createMany({ data: diff.added.map((d) => ({ projectId: project.id, departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null, createdById: actor.userId })) });
  for (const d of diff.subDepartmentChanged) await tx.projectImplementationWorkspace.update({ where: { projectId_departmentId: { projectId: project.id, departmentId: d.departmentId } }, data: { subDepartmentId: d.subDepartmentId ?? null } });
  const after = sel(await tx.projectImplementationWorkspace.findMany({ where: { projectId: project.id }, select: { departmentId: true, subDepartmentId: true } }));
  for (const d of diff.added) await audit(tx, "PROJECT", project.id, project.title, "WORKSPACE_ADDED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d.departmentId } });
  for (const d of diff.removed) await audit(tx, "PROJECT", project.id, project.title, "WORKSPACE_REMOVED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d } });
  for (const d of diff.subDepartmentChanged) await audit(tx, "PROJECT", project.id, project.title, "IMPLEMENTATION_SUBDEPARTMENT_CHANGED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d.departmentId } });
  return diff;
}

/**
 * Changes a Project's business Department. Only Activities currently
 * INHERITING the previous business Department follow (historical exceptions
 * keep theirs). Business Sub-departments that don't belong to the new
 * Department are cleared (audited). Workspaces are never touched. Returns
 * the Activities that followed and the exceptions that were kept (for the
 * confirmation dialog preview, use previewProjectBusinessDepartmentChange).
 */
export async function changeProjectBusinessDepartment(
  tx: Tx,
  project: { id: string; title: string },
  newDepartmentId: string,
  newProjectSubDepartmentId: string | null,
  actor: AuditActor,
  reason?: string | null
): Promise<{ followed: string[]; kept: string[] }> {
  await lockProject(tx, project.id);
  const current = await tx.project.findUniqueOrThrow({ where: { id: project.id }, select: { departmentId: true, subDepartmentId: true } });
  const target = await tx.department.findUnique({ where: { id: newDepartmentId }, select: { id: true, isActive: true, name: true } });
  if (!target) throw new WorkspaceRuleError("unknown_department", "The selected department no longer exists.");
  if (!target.isActive) throw new WorkspaceRuleError("inactive_department", `"${target.name}" is inactive.`);
  if (newProjectSubDepartmentId) {
    const s = await tx.subDepartment.findUnique({ where: { id: newProjectSubDepartmentId }, select: { departmentId: true } });
    if (!s || s.departmentId !== newDepartmentId) throw new WorkspaceRuleError("invalid_implementation_sub_department", "The business sub-department must belong to the new business department.");
  }
  if (current.departmentId === newDepartmentId) return { followed: [], kept: [] };
  await tx.project.update({ where: { id: project.id }, data: { departmentId: newDepartmentId, subDepartmentId: newProjectSubDepartmentId } });
  await audit(tx, "PROJECT", project.id, project.title, "BUSINESS_DEPARTMENT_CHANGED", actor,
    { departmentId: current.departmentId, subDepartmentId: current.subDepartmentId },
    { departmentId: newDepartmentId, subDepartmentId: newProjectSubDepartmentId }, { reason });

  const activities = await tx.projectActivity.findMany({ where: { projectId: project.id }, select: { id: true, title: true, departmentId: true, subDepartmentId: true, subDepartment: { select: { departmentId: true } } } });
  const followed: string[] = [];
  const kept: string[] = [];
  for (const a of activities) {
    if (a.departmentId !== current.departmentId) {
      kept.push(a.id); // historical exception — never normalized
      continue;
    }
    // Only an INCOMPATIBLE business Sub-department (one not belonging to the
    // new business Department) is cleared — audited; a compatible one stays.
    const keepSub = !!a.subDepartmentId && a.subDepartment?.departmentId === newDepartmentId;
    const nextSub = keepSub ? a.subDepartmentId : null;
    await tx.projectActivity.update({ where: { id: a.id }, data: { departmentId: newDepartmentId, subDepartmentId: nextSub } });
    await audit(tx, "ACTIVITY", a.id, a.title, "BUSINESS_DEPARTMENT_CHANGED", actor,
      { departmentId: a.departmentId, subDepartmentId: a.subDepartmentId },
      { departmentId: newDepartmentId, subDepartmentId: nextSub },
      { reason, metadata: { inheritedFromProject: project.id, ...(a.subDepartmentId && !keepSub ? { clearedBusinessSubDepartmentId: a.subDepartmentId } : {}) } });
    followed.push(a.id);
  }
  return { followed, kept };
}

/** Preview for the confirmation dialog: which Activities would follow, which historical exceptions are kept, which business Sub-departments get cleared. */
export async function previewProjectBusinessDepartmentChange(projectId: string) {
  const p = await prisma.project.findUnique({ where: { id: projectId }, select: { departmentId: true } });
  if (!p) return null;
  const activities = await prisma.projectActivity.findMany({ where: { projectId }, select: { id: true, title: true, departmentId: true, subDepartment: { select: { id: true, name: true, departmentId: true } } } });
  return {
    // `subDepartmentDepartmentId` lets the dialog show "cleared" only when the chosen destination is a DIFFERENT Department.
    follow: activities.filter((a) => a.departmentId === p.departmentId).map((a) => ({ id: a.id, title: a.title, clearsSubDepartment: a.subDepartment?.name ?? null, subDepartmentDepartmentId: a.subDepartment?.departmentId ?? null })),
    kept: activities.filter((a) => a.departmentId !== p.departmentId).map((a) => ({ id: a.id, title: a.title })),
  };
}

// ─── Activities ─────────────────────────────────────────────────────────────

async function assertSubsetOfProject(tx: Tx, projectId: string, desired: WorkspaceSelection[]) {
  await lockProject(tx, projectId);
  const projectWs = new Set((await tx.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true } })).map((w) => w.departmentId));
  const outside = desired.filter((d) => !projectWs.has(d.departmentId)).map((d) => d.departmentId);
  if (outside.length > 0) {
    const names = (await tx.department.findMany({ where: { id: { in: outside } }, select: { name: true } })).map((d) => d.name).join(", ");
    throw new WorkspaceRuleError("not_subset_of_project", `${names} ${outside.length === 1 ? "is" : "are"} not an implementing department of the project. An activity can only be implemented by the project's own implementing departments.`, { departmentIds: outside });
  }
}

/** New Activity: explicitly selected Workspaces (⊆ parent Project's when it has one). */
export async function initializeActivityWorkspaces(tx: Tx, activity: { id: string; title: string; projectId: string | null }, desired: WorkspaceSelection[], actor: AuditActor): Promise<void> {
  await validateSelection(tx, desired, new Set());
  if (activity.projectId) await assertSubsetOfProject(tx, activity.projectId, desired);
  await tx.activityImplementationWorkspace.createMany({ data: desired.map((d) => ({ activityId: activity.id, departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null, createdById: actor.userId })) });
  await audit(tx, "ACTIVITY", activity.id, activity.title, "WORKSPACES_INITIALIZED", actor, { implementationWorkspaces: [] }, { implementationWorkspaces: sel(desired.map((d) => ({ departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null }))) });
}

export async function diffActivityWorkspaces(tx: Tx, activityId: string, desired: WorkspaceSelection[]) {
  const current = await tx.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true, subDepartmentId: true } });
  return { current, diff: diffSelections(current, desired) };
}

/** Replaces an Activity's Workspaces (caller authorized the diff). Validated against the parent Project under its lock. */
export async function setActivityWorkspaces(tx: Tx, activity: { id: string; title: string; projectId: string | null }, desired: WorkspaceSelection[], actor: AuditActor): Promise<WorkspaceDiff> {
  if (activity.projectId) await lockProject(tx, activity.projectId);
  await lockActivity(tx, activity.id);
  const current = await tx.activityImplementationWorkspace.findMany({ where: { activityId: activity.id }, select: { departmentId: true, subDepartmentId: true } });
  await validateSelection(tx, desired, new Set(current.map((c) => c.departmentId)));
  if (activity.projectId) await assertSubsetOfProject(tx, activity.projectId, desired);
  const diff = diffSelections(current, desired);
  const before = sel(current);
  for (const d of diff.removed) await tx.activityImplementationWorkspace.delete({ where: { activityId_departmentId: { activityId: activity.id, departmentId: d } } });
  if (diff.added.length) await tx.activityImplementationWorkspace.createMany({ data: diff.added.map((d) => ({ activityId: activity.id, departmentId: d.departmentId, subDepartmentId: d.subDepartmentId ?? null, createdById: actor.userId })) });
  for (const d of diff.subDepartmentChanged) await tx.activityImplementationWorkspace.update({ where: { activityId_departmentId: { activityId: activity.id, departmentId: d.departmentId } }, data: { subDepartmentId: d.subDepartmentId ?? null } });
  const after = sel(await tx.activityImplementationWorkspace.findMany({ where: { activityId: activity.id }, select: { departmentId: true, subDepartmentId: true } }));
  for (const d of diff.added) await audit(tx, "ACTIVITY", activity.id, activity.title, "WORKSPACE_ADDED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d.departmentId } });
  for (const d of diff.removed) await audit(tx, "ACTIVITY", activity.id, activity.title, "WORKSPACE_REMOVED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d } });
  for (const d of diff.subDepartmentChanged) await audit(tx, "ACTIVITY", activity.id, activity.title, "IMPLEMENTATION_SUBDEPARTMENT_CHANGED", actor, { implementationWorkspaces: before }, { implementationWorkspaces: after }, { metadata: { departmentId: d.departmentId } });
  return diff;
}

/**
 * Linking a standalone Activity into a Project, or moving it to another
 * Project: its CURRENT Workspaces must already be a subset of the
 * destination's (never rewritten); it inherits the destination's business
 * Department (audited); an incompatible business Sub-department is cleared
 * (or replaced by an explicitly chosen valid one) — audited.
 */
export async function linkActivityToProject(
  tx: Tx,
  activity: { id: string; title: string },
  destinationProjectId: string,
  explicitBusinessSubDepartmentId: string | null | undefined,
  actor: AuditActor
): Promise<{ departmentId: string | null; subDepartmentId: string | null }> {
  await lockProject(tx, destinationProjectId);
  await lockActivity(tx, activity.id);
  const project = await tx.project.findUnique({ where: { id: destinationProjectId }, select: { departmentId: true } });
  if (!project) throw new WorkspaceRuleError("project_not_found", "Project not found.");
  // Historical import without "Department Belongs to": an Activity must never inherit a missing department.
  if (!project.departmentId) throw new WorkspaceRuleError("project_department_required", "Assign this project's Department Belongs to before linking activities to it.");
  const current = await tx.activityImplementationWorkspace.findMany({ where: { activityId: activity.id }, select: { departmentId: true, subDepartmentId: true } });
  await assertSubsetOfProject(tx, destinationProjectId, current);
  const a = await tx.projectActivity.findUniqueOrThrow({ where: { id: activity.id }, select: { departmentId: true, subDepartmentId: true, subDepartment: { select: { departmentId: true } } } });
  let subDepartmentId: string | null = a.subDepartmentId;
  if (explicitBusinessSubDepartmentId !== undefined) {
    subDepartmentId = explicitBusinessSubDepartmentId;
    if (subDepartmentId) {
      const s = await tx.subDepartment.findUnique({ where: { id: subDepartmentId }, select: { departmentId: true } });
      if (!s || s.departmentId !== project.departmentId) throw new WorkspaceRuleError("invalid_implementation_sub_department", "The business sub-department must belong to the project's business department.");
    }
  } else if (a.subDepartment && a.subDepartment.departmentId !== project.departmentId) {
    subDepartmentId = null;
  }
  if (a.departmentId !== project.departmentId || subDepartmentId !== a.subDepartmentId) {
    await tx.projectActivity.update({ where: { id: activity.id }, data: { departmentId: project.departmentId, subDepartmentId } });
    await audit(tx, "ACTIVITY", activity.id, activity.title, a.departmentId !== project.departmentId ? "BUSINESS_DEPARTMENT_CHANGED" : "BUSINESS_SUBDEPARTMENT_CHANGED", actor,
      { departmentId: a.departmentId, subDepartmentId: a.subDepartmentId },
      { departmentId: project.departmentId, subDepartmentId },
      { metadata: { linkedToProject: destinationProjectId } });
  }
  return { departmentId: project.departmentId, subDepartmentId };
}

/** Durable actor snapshot for audit rows. */
export async function auditActorFor(userId: string | null): Promise<AuditActor> {
  if (!userId) return { userId: null, label: null };
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  return { userId, label: u ? u.name ?? u.email : null };
}
