import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { DepartmentRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuth, requireDepartmentPermission } from "@/lib/permissions";
import { mutateMemberships, type MembershipCommand } from "@/lib/services/membership/membership-service";
import { assertDepartmentRoleAssignable, DepartmentRoleAssignmentError } from "@/lib/services/department-membership-service";

const actionSchema = z.object({
  action: z.enum(["set_manual", "remove_manual", "block", "unblock", "confirm_legacy", "remove_legacy"]),
  departmentId: z.string().min(1),
  role: z.nativeEnum(DepartmentRole).optional(),
  customRoleId: z.string().nullable().optional(),
  reason: z.string().trim().max(500).optional(),
  /** The stateVersion the dialog shows — checked under the user lock (409 on mismatch). */
  expectedVersion: z.string().min(1),
});

/**
 * Edit User membership actions (membership v2). Every action is one
 * membership-service mutation: serialized per user, version-checked under
 * the lock, audited in the same transaction. Returns the fresh state.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    const data = actionSchema.parse(await req.json());
    const granting = data.action === "set_manual" || data.action === "confirm_legacy";
    await requireDepartmentPermission(data.departmentId, granting ? "department.user.assign" : "department.user.unassign");

    const department = await prisma.department.findUnique({ where: { id: data.departmentId }, select: { isActive: true } });
    if (!department) return NextResponse.json({ error: "Department not found" }, { status: 404 });
    if (granting && !department.isActive) {
      return NextResponse.json({ error: "Cannot assign members to an inactive department.", code: "inactive_department" }, { status: 409 });
    }

    let command: MembershipCommand;
    if (data.action === "set_manual" || (data.action === "confirm_legacy" && (data.role || data.customRoleId))) {
      if (!data.role && !data.customRoleId) return NextResponse.json({ error: "A role is required.", code: "invalid_role" }, { status: 400 });
      const current = await prisma.departmentMembership.findUnique({
        where: { userId_departmentId: { userId: id, departmentId: data.departmentId } },
        select: { role: true, customRoleId: true },
      });
      const selection = data.customRoleId ? { customRoleId: data.customRoleId } : { role: data.role! };
      await assertDepartmentRoleAssignable(selection, current, prisma);
      const role = data.customRoleId ? DepartmentRole.VIEWER : data.role!;
      command =
        data.action === "set_manual"
          ? { kind: "setManualGrant", departmentId: data.departmentId, role, customRoleId: data.customRoleId ?? null, reason: data.reason || (current ? "admin_role_change" : "admin_grant") }
          : { kind: "convertLegacyGrant", departmentId: data.departmentId, role, customRoleId: data.customRoleId ?? null, reason: data.reason || "admin_confirm_legacy" };
    } else if (data.action === "confirm_legacy") {
      command = { kind: "convertLegacyGrant", departmentId: data.departmentId, reason: data.reason || "admin_confirm_legacy" };
    } else if (data.action === "remove_manual") {
      command = { kind: "removeManualGrant", departmentId: data.departmentId, reason: data.reason || "admin_remove_manual" };
    } else if (data.action === "remove_legacy") {
      command = { kind: "removeLegacyGrant", departmentId: data.departmentId, reason: data.reason || "admin_remove_legacy" };
    } else if (data.action === "block") {
      if (!data.reason) return NextResponse.json({ error: "A reason is required to block a department.", code: "reason_required" }, { status: 400 });
      command = { kind: "suppress", departmentId: data.departmentId, reason: data.reason };
    } else {
      command = { kind: "unsuppress", departmentId: data.departmentId, reason: data.reason || "admin_unblock" };
    }

    const result = await mutateMemberships(id, { type: "ADMIN", userId: session.user.id, correlationId: `admin-membership:${id}:${Date.now()}` }, [command], {
      expectedVersion: data.expectedVersion,
    });
    if (result.status === "version_conflict") {
      return NextResponse.json(
        { error: "This user's memberships changed since you opened them (another admin or a sync). The latest state is shown — review and try again.", code: "membership_version_conflict", state: result.state },
        { status: 409 }
      );
    }
    const outcome = result.outcomes[0];
    if (outcome === "rejected_suppress_primary") {
      return NextResponse.json({ error: "The primary department can't be blocked. Change the Primary Department first.", code: "cannot_block_primary", state: result.state }, { status: 409 });
    }
    if (outcome === "not_found") {
      return NextResponse.json({ error: "There is no legacy access to confirm in this department.", code: "not_found", state: result.state }, { status: 404 });
    }
    return NextResponse.json({ outcome, state: result.state });
  } catch (error: any) {
    if (error.name === "ZodError") return NextResponse.json({ error: error.errors }, { status: 422 });
    if (error instanceof DepartmentRoleAssignmentError) {
      if (error.code === "ROLE_INACTIVE") return NextResponse.json({ error: "This role is disabled and cannot be assigned to new memberships.", code: "role_inactive" }, { status: 409 });
      return NextResponse.json({ error: "This role cannot be assigned to a Department Membership.", code: "invalid_role" }, { status: 400 });
    }
    if (error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (error.message === "Forbidden") return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
