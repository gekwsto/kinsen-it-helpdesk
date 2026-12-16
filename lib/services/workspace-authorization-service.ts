/**
 * Shared-record (multi-Workspace) authorization for Projects and Activities —
 * the ONE server-side implementation of the approved matrix. Every Project /
 * Activity API route and page calls these instead of checking a single
 * department.
 *
 * Notation: B = "Department Belongs to" (record.departmentId); W = the
 * record's OWN implementation Workspaces. `perm@D` = the existing
 * department-scoped check (hasEffectiveEntityPermission): ADMIN, the
 * Director view-all rule (viewAllRoleCovers — unchanged), organization-wide
 * scope (scope key + action key on the GLOBAL role), or an active
 * DepartmentMembership in D whose role grants the permission.
 *
 * Projects                                  Activities (independent)
 *  create        project.create@B            create        activity.create@B (the Activity's own
 *                (W: any active Department)                  Department; W: any active Department)
 *  view          project.view@B or @any W    view          activity.view@B or @any of ITS W
 *                + audience / request-owner
 *  shared fields project.edit@B              edit/complete activity.edit@B or @any of its W
 *  financial     project.edit@B              cost drivers  activity.edit@any of its W
 *  change B      project.edit@B + create@B'  add W X       edit + activity.create@X
 *  add W X       project.edit@B              add/remove W  activity.edit@B (owning Department)
 *  remove W X    project.edit@B              impl. sub X   activity.edit@B
 *  impl. sub X   project.edit@B              assign user   activity.edit@W' where user is assignable@W'
 *
 * "Implemented by" — Project AND Activity — is managed with the record's own
 * management permission in its OWNING Department (project.edit@B /
 * activity.edit@B), any active Department in any Company: it grants the
 * acting user nothing inside X (no create, no edit, no view there).
 * Activity and Project implementation assignments are INDEPENDENT: an
 * Activity may be implemented by Departments its Project is not, and
 * changing either never modifies the other. Inactive Departments can't be
 * newly added (workspace-assignment-service).
 *  delete        project.delete@B            delete        activity.delete@B
 *
 * `perm@D` never includes a plain global action grant for these keys: a
 * Department outside the user's memberships needs organization-wide scope
 * (coversAllDepartments — ADMIN/DIRECTOR, or the scope key + action key).
 * Activity view additionally honours participation (owner / assigned user,
 * the same relationship My Activities lists by) for a user who holds
 * activity.view at all — read only, never edit/delete/workspace authority.
 *
 * Project rights never confer Activity rights (and vice versa); audience,
 * ownership and participation never confer Workspace management authority.
 * Mutation routes re-read the current associations inside their transaction
 * (see workspace-assignment-service.ts) before relying on these answers.
 */
import type { Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasEffectiveEntityPermission, hasEffectiveModulePermission, hasEffectiveProjectPermission } from "@/lib/services/department-scope-service";
import { hasPermission } from "@/lib/permissions";
import { activityLevelParticipantWhere } from "@/lib/services/participation-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { canTransferProjectToDepartment } from "@/lib/services/project-workspace-transfer-service";

export interface Actor {
  userId: string;
  role: Role;
  customRoleId?: string | null;
}

type Db = Prisma.TransactionClient | typeof prisma;

export const permAt = (a: Actor, departmentId: string | null, key: string, db?: Db) => hasEffectiveEntityPermission(a.userId, a.role, a.customRoleId ?? null, departmentId, key, db);

/**
 * perm@B for a PROJECT's own "Department Belongs to": identical to permAt when
 * B is set; when B is missing (historical import only) ONLY a global grant /
 * view-all role's READ access applies — never the legacy-department fallback,
 * and never an implied write, so a missing assignment never broadens access.
 * Workspace ids are never null.
 */
export const projectPermAt = (a: Actor, departmentId: string | null, key: string) => hasEffectiveProjectPermission(a.userId, a.role, a.customRoleId ?? null, departmentId, key);

async function permAtAny(a: Actor, departmentIds: (string | null)[], key: string): Promise<boolean> {
  for (const d of new Set(departmentIds)) if (await permAt(a, d, key)) return true;
  return false;
}

export async function getProjectWorkspaceIds(projectId: string, db: Db = prisma): Promise<string[]> {
  const rows = await db.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true } });
  return rows.map((r) => r.departmentId);
}

export async function getActivityWorkspaceIds(activityId: string, db: Db = prisma): Promise<string[]> {
  const rows = await db.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true } });
  return rows.map((r) => r.departmentId);
}

// ─── Projects ───────────────────────────────────────────────────────────────

export interface ProjectRef {
  id: string;
  departmentId: string | null;
  workspaceIds: string[];
}

/** Department-based part of Project visibility (audience/owner rules are added by hasProjectViewAccess). */
export async function canViewProjectByDepartment(a: Actor, p: ProjectRef): Promise<boolean> {
  return (await projectPermAt(a, p.departmentId, "project.view")) || (await permAtAny(a, p.workspaceIds, "project.view"));
}
/**
 * project.edit in the OWNING Department only. Normal Project field editing
 * (PATCH /api/projects/[id], the detail header's Edit / status controls) uses
 * canEditProject in project-edit-authorization-service instead, which also
 * accepts project.edit in an "Implemented by" Department — as do Project
 * Notes, Attachments, Related Links and Mention Reminders. This owning-only
 * rule deliberately remains for Implemented by management (below) and the
 * historical-import checks; Parent linking keeps its own project.edit@B check.
 */
export const canEditProjectFields = (a: Actor, p: ProjectRef) => projectPermAt(a, p.departmentId, "project.edit");
export const canEditProjectFinancials = canEditProjectFields;
export const canDeleteProject = (a: Actor, p: ProjectRef) => projectPermAt(a, p.departmentId, "project.delete");

export async function canChangeProjectBusinessDepartment(a: Actor, p: ProjectRef, newDepartmentId: string): Promise<boolean> {
  return (await projectPermAt(a, p.departmentId, "project.edit")) && (await canTransferProjectToDepartment(a.userId, a.role, newDepartmentId));
}
/**
 * Managing a Project's implementation Workspaces = Project management: project.edit where the Project belongs (never project.create/edit in the added/removed Department).
 * Owning Department ONLY — project.edit in an "Implemented by" Department (canEditProject) never authorizes these.
 */
export const canAddProjectWorkspace = (a: Actor, p: ProjectRef, _departmentId: string) => canEditProjectFields(a, p);
export const canRemoveProjectWorkspace = (a: Actor, p: ProjectRef, _departmentId: string) => canEditProjectFields(a, p);
export const canEditProjectWorkspaceSubDepartment = (a: Actor, p: ProjectRef, _departmentId: string) => canEditProjectFields(a, p);

/**
 * Creating a Project: project.create in the Department it BELONGS TO (the
 * destination) — permAt, so organization-wide scope, ADMIN and DIRECTOR
 * rules apply exactly as everywhere else. "Implemented by" may be any ACTIVE
 * Department of any Company and needs no project.create there — the same
 * rule Project Edit applies (canAddProjectWorkspace): choosing an
 * implementing Department grants the creator nothing in it.
 */
export const canCreateProjectInDepartment = (a: Actor, departmentId: string) => permAt(a, departmentId, "project.create");

// ─── Activities ─────────────────────────────────────────────────────────────

export interface ActivityRef {
  id: string;
  departmentId: string | null;
  workspaceIds: string[];
}

/**
 * The Activity's owner or one of its assigned users (participation-service),
 * provided they hold activity.view at all — globally or through any
 * membership: the exact gate and relationship of the My Activities page, so
 * an Activity listed there always opens. Read only.
 */
async function isViewingParticipant(a: Actor, activityId: string): Promise<boolean> {
  const participant = await prisma.projectActivity.findFirst({ where: { AND: [{ id: activityId }, activityLevelParticipantWhere(a.userId)] }, select: { id: true } });
  if (!participant) return false;
  return hasEffectiveModulePermission(a.userId, a.role, a.customRoleId ?? null, "activity.view");
}

export async function canViewActivity(a: Actor, x: ActivityRef): Promise<boolean> {
  if (await permAtAny(a, [x.departmentId, ...x.workspaceIds], "activity.view")) return true;
  return isViewingParticipant(a, x.id);
}
export const canEditActivity = (a: Actor, x: ActivityRef) => permAtAny(a, [x.departmentId, ...x.workspaceIds], "activity.edit");
export const canEditActivityCostDrivers = (a: Actor, x: ActivityRef) => permAtAny(a, x.workspaceIds, "activity.edit");
export const canDeleteActivity = (a: Actor, x: ActivityRef) => permAt(a, x.departmentId, "activity.delete");
export const canManageActivityDependencies = (a: Actor, x: ActivityRef) => permAtAny(a, [x.departmentId, ...x.workspaceIds], "activity.dependency.manage");

/**
 * Creating an Activity: activity.create in the Department the Activity
 * BELONGS TO (a Project Activity: its Project's) — permAt, so global scope /
 * ADMIN / DIRECTOR rules apply. "Implemented by" may be any active
 * Department of any Company; no permission is needed there.
 */
export const canCreateActivityInDepartment = (a: Actor, departmentId: string | null, db?: Db) => permAt(a, departmentId, "activity.create", db);
/** Changing an Activity's "Implemented by" (add / remove / implementation sub-department): activity.edit in its OWNING Department only. */
export const canAddActivityWorkspace = (a: Actor, x: ActivityRef, _departmentId: string) => permAt(a, x.departmentId, "activity.edit");
export const canRemoveActivityWorkspace = (a: Actor, x: ActivityRef, _departmentId: string) => permAt(a, x.departmentId, "activity.edit");
export const canEditActivityWorkspaceSubDepartment = (a: Actor, x: ActivityRef, _departmentId: string) => permAt(a, x.departmentId, "activity.edit");

// ─── Department management permissions (owner-approved) ─────────────────────
//
// project.department.manage / activity.department.manage: an ADDITIONAL path
// to the protected Department-structure operations ("Department Belongs to"
// and "Implemented by"), on top of the existing owning-Department rules
// (which stay unchanged, destination checks included). The key counts when
// granted on the user's GLOBAL role, or through a Department membership in
// one of the record's OWN persisted Departments (Belongs to or any
// Implemented by — read from the database by the caller, never from a
// payload). Not a scope-covered key (lib/global-scope-permissions.ts), so no
// scope.all is involved. It never authorizes anything by itself: every
// caller combines it with the existing edit rule (canEditProject /
// canEditActivity). On this path the destination Department needs nothing
// (no membership, no create/edit there, any Company); it only has to be an
// existing, ACTIVE Department (workspace-assignment-service validates).
export const PROJECT_DEPARTMENT_MANAGE = "project.department.manage";
export const ACTIVITY_DEPARTMENT_MANAGE = "activity.department.manage";

/** Holds `key` globally, or Department-scoped in one of `departmentIds` (nulls ignored — a missing assignment never matches a membership). */
export async function holdsDepartmentManagePermission(a: Actor, departmentIds: (string | null)[], key: string, db?: Db): Promise<boolean> {
  if (await hasPermission(a.role, key, a.customRoleId ?? null, db)) return true;
  for (const d of new Set(departmentIds.filter((x): x is string => !!x))) if (await permAt(a, d, key, db)) return true;
  return false;
}

/** The Activity path: canEditActivity (unchanged) AND activity.department.manage at the Activity's OWN persisted Departments (never its Project's). */
export async function canManageActivityDepartmentsViaPermission(a: Actor, x: ActivityRef, db?: Db): Promise<boolean> {
  if (!(await holdsDepartmentManagePermission(a, [x.departmentId, ...x.workspaceIds], ACTIVITY_DEPARTMENT_MANAGE, db))) return false;
  return canEditActivity(a, x);
}

/** Assigning `targetUserId`: the caller must hold activity.edit in an Activity Workspace where the target is activity.assignable. */
export async function canAssignActivityUser(a: Actor, workspaceIds: string[], targetUserId: string): Promise<boolean> {
  for (const d of new Set(workspaceIds)) {
    if ((await permAt(a, d, "activity.edit")) && (await userHasAssignablePermissionForEntity(targetUserId, "activity", d))) return true;
  }
  return false;
}

/**
 * Activity "Related Users" (the assignedUsers relation): any ACTIVE user
 * across the whole organization — no Company, Department, Workspace or
 * membership filter. True when every id is an existing, active user.
 * (Owner eligibility is unchanged — isAssignableInAnyWorkspace /
 * canAssignActivityUser below.)
 */
export async function areActiveRelatedUsers(userIds: string[]): Promise<boolean> {
  const unique = Array.from(new Set(userIds));
  if (unique.length === 0) return true;
  return (await prisma.user.count({ where: { id: { in: unique }, isActive: true } })) === unique.length;
}

/**
 * May the ACTOR add `targetUserId` as a Related User? The target only needs
 * to be active (areActiveRelatedUsers); the actor's rights are unchanged —
 * activity.edit in one of the Activity's implementing departments.
 */
export async function canAddActivityRelatedUser(a: Actor, workspaceIds: string[], targetUserId: string): Promise<boolean> {
  if (!(await permAtAny(a, workspaceIds, "activity.edit"))) return false;
  return areActiveRelatedUsers([targetUserId]);
}

/** Is `userId` eligible as an Activity assignee/owner in ANY of the Workspaces (no caller check)? */
export async function isAssignableInAnyWorkspace(userId: string, workspaceIds: string[]): Promise<boolean> {
  for (const d of new Set(workspaceIds)) if (await userHasAssignablePermissionForEntity(userId, "activity", d)) return true;
  return false;
}

/** Activity view/edit for an already-fetched Activity row ({ id, departmentId }) — loads its Workspaces. */
export async function activityAccess(a: Actor, activity: { id: string; departmentId: string | null }, key: "activity.view" | "activity.edit" | "activity.dependency.manage"): Promise<boolean> {
  const ref = { id: activity.id, departmentId: activity.departmentId, workspaceIds: await getActivityWorkspaceIds(activity.id) };
  if (key === "activity.view") return canViewActivity(a, ref);
  if (key === "activity.edit") return canEditActivity(a, ref);
  return canManageActivityDependencies(a, ref);
}

/** Project department-based view for an already-fetched Project row (audience/owner rules: hasProjectViewAccess). */
export async function projectViewByDepartment(a: Actor, project: { id: string; departmentId: string | null }): Promise<boolean> {
  return canViewProjectByDepartment(a, { id: project.id, departmentId: project.departmentId, workspaceIds: await getProjectWorkspaceIds(project.id) });
}
