/**
 * Administration of Department-scoped Project Management Visibility grants
 * (User Management → Project Management Access).
 *
 * Who may manage them: Administrators, or a GLOBAL role holding BOTH
 * user.manage (user administration) AND role.manage (roles & permissions) —
 * these grants are security grants, so ordinary user editing alone is not
 * enough, and Department-scoped administration (department.user.assign …)
 * never qualifies: it can't grant cross-Department / cross-Company access.
 * No new permission key is introduced.
 *
 * Writes are a full replacement of the target user's grant set, inside one
 * transaction that locks the target user row (serializes concurrent saves)
 * and checks an optimistic `version` (a stale editor gets 409 instead of
 * silently overwriting someone else's change). Every created / updated /
 * removed grant is audited. Nothing here touches DepartmentMembership,
 * roles, permissions or any other user.
 */
import { createHash } from "node:crypto";
import { Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { getPmVisibilityPermissions, PM_VISIBILITY_FLAG, PM_VISIBILITY_KINDS, type PmVisibilityKind } from "@/lib/services/pm-visibility-service";

export type PmGrantFlags = Record<PmVisibilityKind, boolean>;
export interface PmGrantInput extends PmGrantFlags { departmentId: string }

export interface PmGrantRow extends PmGrantFlags {
  departmentId: string;
  departmentName: string;
  companyName: string | null;
  departmentActive: boolean;
  /** Per relationship: configured AND effective (permission held, Department active, user active). */
  effective: PmGrantFlags;
}

export interface PmGrantState {
  user: { id: string; name: string | null; email: string; isActive: boolean };
  version: string;
  grants: PmGrantRow[];
  permissions: PmGrantFlags;
  modules: { ganttView: boolean; resourcePlanningView: boolean };
}

export class PmGrantError extends Error {
  constructor(public code: string, message: string, public status: number) { super(message); }
}

export async function canManagePmGrants(operator: { role: Role; customRoleId?: string | null }): Promise<boolean> {
  if (operator.role === Role.ADMIN) return true;
  const [users, roles] = await Promise.all([
    hasPermission(operator.role, "user.manage", operator.customRoleId ?? null),
    hasPermission(operator.role, "role.manage", operator.customRoleId ?? null),
  ]);
  return users && roles;
}

const flagsOf = (g: { viewProjectsBelongsTo: boolean; viewProjectsImplementedBy: boolean; viewActivitiesBelongsTo: boolean; viewActivitiesImplementedBy: boolean }): PmGrantFlags =>
  Object.fromEntries(PM_VISIBILITY_KINDS.map((k) => [k, g[PM_VISIBILITY_FLAG[k]]])) as PmGrantFlags;
const toColumns = (f: PmGrantFlags) => Object.fromEntries(PM_VISIBILITY_KINDS.map((k) => [PM_VISIBILITY_FLAG[k], !!f[k]])) as Record<(typeof PM_VISIBILITY_FLAG)[PmVisibilityKind], boolean>;
const anyFlag = (f: PmGrantFlags) => PM_VISIBILITY_KINDS.some((k) => f[k]);

type GrantRecord = { departmentId: string; viewProjectsBelongsTo: boolean; viewProjectsImplementedBy: boolean; viewActivitiesBelongsTo: boolean; viewActivitiesImplementedBy: boolean };
function versionOf(rows: GrantRecord[]): string {
  const canon = rows.map((r) => [r.departmentId, ...PM_VISIBILITY_KINDS.map((k) => (r[PM_VISIBILITY_FLAG[k]] ? 1 : 0))].join(":")).sort().join("|");
  return createHash("sha256").update(canon).digest("hex").slice(0, 16);
}

export async function getPmGrantState(targetUserId: string): Promise<PmGrantState | null> {
  const user = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true, name: true, email: true, isActive: true, role: true, customRoleId: true } });
  if (!user) return null;
  const rows = await prisma.projectManagementDepartmentGrant.findMany({
    where: { userId: targetUserId },
    select: {
      departmentId: true, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true,
      department: { select: { name: true, isActive: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } } },
    },
  });
  const [permissions, ganttView, resourcePlanningView] = await Promise.all([
    getPmVisibilityPermissions(user.id, user.role, user.customRoleId),
    hasEffectiveModulePermission(user.id, user.role, user.customRoleId, "gantt.view"),
    hasEffectiveModulePermission(user.id, user.role, user.customRoleId, "resourcePlanning.view"),
  ]);
  const grants: PmGrantRow[] = rows
    .map((r) => {
      const flags = flagsOf(r);
      const effective = Object.fromEntries(PM_VISIBILITY_KINDS.map((k) => [k, flags[k] && permissions[k] && r.department.isActive && user.isActive])) as PmGrantFlags;
      return { departmentId: r.departmentId, departmentName: r.department.name, companyName: r.department.company?.name ?? r.department.businessUnit?.company?.name ?? null, departmentActive: r.department.isActive, ...flags, effective };
    })
    .sort((a, b) => a.departmentName.localeCompare(b.departmentName, "el", { sensitivity: "base" }) || (a.companyName ?? "").localeCompare(b.companyName ?? ""));
  return { user: { id: user.id, name: user.name, email: user.email, isActive: user.isActive }, version: versionOf(rows), grants, permissions, modules: { ganttView, resourcePlanningView } };
}

/**
 * Replace the target user's grant set. Entries with no relationship enabled
 * are removals. Throws PmGrantError (400 / 404 / 409) on invalid input or a
 * stale version.
 */
export async function replacePmGrants(operatorId: string, targetUserId: string, entries: PmGrantInput[], expectedVersion: string | null): Promise<void> {
  const ids = entries.map((e) => e.departmentId);
  if (new Set(ids).size !== ids.length) throw new PmGrantError("duplicate_department", "Each Department may appear only once.", 400);

  await prisma.$transaction(async (tx) => {
    // Serializes concurrent saves for the same user (row lock held to commit).
    const locked = await tx.$queryRaw<{ id: string; email: string }[]>(Prisma.sql`SELECT id, email FROM "User" WHERE id = ${targetUserId} FOR UPDATE`);
    if (locked.length === 0) throw new PmGrantError("user_not_found", "User not found.", 404);
    const current = await tx.projectManagementDepartmentGrant.findMany({ where: { userId: targetUserId } });
    if (expectedVersion !== null && expectedVersion !== versionOf(current)) {
      throw new PmGrantError("stale_version", "These grants were changed by someone else. Reload and try again.", 409);
    }
    const desired = entries.filter((e) => anyFlag(e));
    const byDept = new Map(current.map((c) => [c.departmentId, c]));
    const depts = ids.length
      ? await tx.department.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, isActive: true } })
      : [];
    const deptById = new Map(depts.map((d) => [d.id, d]));
    for (const e of desired) {
      const d = deptById.get(e.departmentId);
      if (!d) throw new PmGrantError("invalid_department", "One or more selected Departments do not exist.", 400);
      // Same rule as Team Concerned: a NEWLY added Department must be active;
      // an existing grant on a since-deactivated Department may stay.
      if (!d.isActive && !byDept.has(e.departmentId)) throw new PmGrantError("inactive_department", `"${d.name}" is inactive and can't be newly granted.`, 400);
    }
    for (const e of entries) if (!deptById.has(e.departmentId) && !byDept.has(e.departmentId)) throw new PmGrantError("invalid_department", "One or more selected Departments do not exist.", 400);

    const desiredByDept = new Map(desired.map((e) => [e.departmentId, e]));
    const nameOf = async (departmentId: string) => deptById.get(departmentId)?.name ?? (await tx.department.findUnique({ where: { id: departmentId }, select: { name: true } }))?.name ?? departmentId;
    const audit: Prisma.ProjectManagementGrantAuditEventCreateManyInput[] = [];

    for (const c of current) {
      if (!desiredByDept.has(c.departmentId)) {
        await tx.projectManagementDepartmentGrant.delete({ where: { id: c.id } });
        audit.push({ userId: targetUserId, userEmail: locked[0].email, departmentId: c.departmentId, departmentName: await nameOf(c.departmentId), action: "REMOVED", actorUserId: operatorId, before: flagsOf(c), after: Prisma.DbNull });
      }
    }
    for (const e of desired) {
      const c = byDept.get(e.departmentId);
      const next = { projectBelongsTo: !!e.projectBelongsTo, projectImplementedBy: !!e.projectImplementedBy, activityBelongsTo: !!e.activityBelongsTo, activityImplementedBy: !!e.activityImplementedBy };
      if (!c) {
        await tx.projectManagementDepartmentGrant.create({ data: { userId: targetUserId, departmentId: e.departmentId, ...toColumns(next), createdById: operatorId, updatedById: operatorId } });
        audit.push({ userId: targetUserId, userEmail: locked[0].email, departmentId: e.departmentId, departmentName: await nameOf(e.departmentId), action: "CREATED", actorUserId: operatorId, before: Prisma.DbNull, after: next });
      } else {
        const prev = flagsOf(c);
        if (PM_VISIBILITY_KINDS.some((k) => prev[k] !== next[k])) {
          await tx.projectManagementDepartmentGrant.update({ where: { id: c.id }, data: { ...toColumns(next), updatedById: operatorId } });
          audit.push({ userId: targetUserId, userEmail: locked[0].email, departmentId: e.departmentId, departmentName: await nameOf(e.departmentId), action: "UPDATED", actorUserId: operatorId, before: prev, after: next });
        }
      }
    }
    if (audit.length) await tx.projectManagementGrantAuditEvent.createMany({ data: audit });
  });
}

/** Company-qualified Department options for the grant picker (active and inactive, flagged). */
export async function listPmGrantDepartmentOptions(): Promise<{ id: string; name: string; companyName: string | null; isActive: boolean }[]> {
  const rows = await prisma.department.findMany({ select: { id: true, name: true, isActive: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } } });
  return rows
    .map((d) => ({ id: d.id, name: d.name, isActive: d.isActive, companyName: d.company?.name ?? d.businessUnit?.company?.name ?? null }))
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name, "el", { sensitivity: "base" }) || (a.companyName ?? "").localeCompare(b.companyName ?? "", "el", { sensitivity: "base" }));
}
