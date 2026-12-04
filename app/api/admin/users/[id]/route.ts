import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAdmin, requireAuth, hasPermission, canAssignUserToDepartment } from "@/lib/permissions";
import { updateUserRoleSchema } from "@/lib/validations";
import { translateGlobalRoleToDepartmentRole } from "@/lib/services/department-role-translation";
import { mutateMemberships, getUserPlacement, type MembershipCommand } from "@/lib/services/membership/membership-service";
import { assertGlobalRoleAssignable, GlobalRoleAssignmentError, type GlobalRoleSelection } from "@/lib/services/global-role-assignment-service";

const USER_INCLUDE = {
  department: { select: { id: true, name: true } },
  businessUnit: { select: { id: true, name: true } },
  customRole: { select: { id: true, key: true, name: true, isActive: true, isBuiltIn: true } },
  departmentMemberships: {
    include: {
      department: { select: { id: true, name: true, slug: true } },
      customRole: { select: { id: true, name: true, isActive: true } },
    },
    orderBy: { createdAt: "asc" as const },
  },
  subDepartmentMemberships: {
    where: { isActive: true },
    include: { subDepartment: { select: { id: true, name: true, departmentId: true } } },
    orderBy: { createdAt: "asc" as const },
  },
} as const;

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const body = await req.json();
    const data = updateUserRoleSchema.parse(body);
    // primaryDepartmentId is the field name the Add/Edit User UI now sends;
    // departmentId is kept only for backward compatibility with any other
    // caller. If primaryDepartmentId is explicitly present (including
    // null, to clear it), it wins over departmentId.
    const departmentId = data.primaryDepartmentId !== undefined ? data.primaryDepartmentId : data.departmentId;

    const target = await prisma.user.findUnique({ where: { id } });
    if (!target) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Admins may edit their own email/department/etc., but changing your own
    // role or active status could lock you out of the admin panel entirely.
    const isSelf = id === session.user.id;
    if (
      isSelf &&
      (data.role !== target.role || (data.isActive !== undefined && data.isActive !== target.isActive))
    ) {
      return NextResponse.json(
        { error: "You cannot change your own role or active status" },
        { status: 400 }
      );
    }

    if (data.email !== undefined) {
      const existing = await prisma.user.findFirst({
        where: { email: data.email, NOT: { id } },
        select: { id: true },
      });
      if (existing) {
        return NextResponse.json(
          { error: "A user with this email already exists." },
          { status: 409 }
        );
      }
    }

    const canManageUsers = await hasPermission(session.user.role, "user.manage", session.user.customRoleId);

    // Account-level fields (role/status/email/custom global role) always
    // require user.manage — department.user.assign alone only covers the
    // department-assignment side effect below, never these.
    const touchesAccountFields =
      data.role !== target.role ||
      (data.isActive !== undefined && data.isActive !== target.isActive) ||
      (data.email !== undefined && data.email !== target.email) ||
      (data.customRoleId !== undefined && data.customRoleId !== target.customRoleId);
    if (touchesAccountFields && !canManageUsers) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }

    // Primary Department = the user's organizational PLACEMENT (membership
    // v2). Compared against the placement itself — never the User.departmentId
    // mirror, which can legitimately differ (e.g. a blocked placement
    // department is never mirrored there).
    const currentPlacement = await getUserPlacement(id);
    const currentPrimaryId = currentPlacement?.departmentId ?? null;
    const departmentSettingToValue = departmentId !== undefined && departmentId !== null && departmentId !== currentPrimaryId;
    const departmentClearing = departmentId === null && currentPrimaryId !== null;

    if (departmentClearing && !canManageUsers) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }

    // Locking/unlocking primary-placement authority is an explicit,
    // deliberately gated admin action (REQUIRED DO #4) — the SAME
    // permission that gates every other account-level field, never the
    // narrower department-assignment permission alone.
    if (data.primaryDepartmentLocked !== undefined && !canManageUsers) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }

    if (departmentSettingToValue) {
      const department = await prisma.department.findUnique({ where: { id: departmentId! }, select: { id: true } });
      if (!department) {
        return NextResponse.json({ error: "Department not found", code: "invalid_department" }, { status: 400 });
      }
      if (!canManageUsers) {
        const allowed = await canAssignUserToDepartment(session.user.role, session.user.customRoleId, session.user.id, departmentId!);
        if (!allowed) {
          return NextResponse.json({ error: "You don't have access to assign users to this department", code: "missing_permission" }, { status: 403 });
        }
      }
    }

    // An actual role change from this dialog is a deliberate admin decision
    // — mark it as a manual override so the next Microsoft login sync
    // leaves it alone (rule: manual overrides are never overwritten by
    // sync). Resubmitting the same role unchanged (the form always sends
    // `role`) does NOT flip this — only a real change counts, so fixing an
    // unrelated field like email doesn't silently lock out Microsoft sync.
    // The Global Role is the PAIR (role, customRoleId): assigning or changing
    // a custom Global Role keeps `role` at USER, so comparing `role` alone
    // left such an assignment sync-eligible and the next Microsoft sign-in
    // silently replaced it (Global Project Management regression).
    const nextCustomRoleId = data.customRoleId !== undefined ? (data.customRoleId ?? null) : target.customRoleId;
    // ...or the admin explicitly confirms the CURRENT Global Role
    // ("Keep this Global Role" in the Edit User dialog): the only way to
    // protect an assignment that already exists unprotected, without
    // changing its role id. Saving other fields never implies it.
    const isRoleChange = data.role !== target.role || nextCustomRoleId !== target.customRoleId || data.protectGlobalRole === true;

    // Never trust the submitted role/customRoleId at face value — a Role
    // enum value being accepted by z.nativeEnum(Role) does not mean it is
    // currently assignable (see the ghost DIRECTOR production scenario:
    // Role.DIRECTOR exists in the enum, but has no active, mirrored
    // CustomRole row). "Unchanged" (re-saving the user's current role) is
    // never blocked, so an existing user already on a disabled/ghost role
    // stays readable/manageable.
    const roleSelection: GlobalRoleSelection = data.customRoleId
      ? { customRoleId: data.customRoleId }
      : { role: data.role };
    await assertGlobalRoleAssignable(roleSelection, { role: target.role, customRoleId: target.customRoleId }, prisma);

    // Membership changes (placement, keep-previous-access, lock) are ONE
    // membership-service mutation: serialized per user, version-checked under
    // the lock, audited atomically. Applied before the account fields so a
    // stale view (409) changes nothing at all.
    const membershipCommands: MembershipCommand[] = [];
    if (departmentSettingToValue) {
      membershipCommands.push({
        kind: "setPlacement",
        departmentId: departmentId!,
        source: "MANUAL",
        role: translateGlobalRoleToDepartmentRole(data.role),
        customRoleId: null,
        keepPreviousDepartmentAccess: data.keepPreviousDepartmentAccess ?? true,
      });
    } else if (departmentClearing) {
      membershipCommands.push({ kind: "clearPlacement", keepPreviousDepartmentAccess: data.keepPreviousDepartmentAccess ?? true });
    }
    // Applied AFTER any department change above, so a request that changes
    // the primary department AND locks it in the same save locks the NEW
    // placement. Silently no-ops if the user has no placement at all (e.g.
    // still pending first SQLGeneral placement) — nothing to lock yet.
    if (data.primaryDepartmentLocked !== undefined) {
      membershipCommands.push({ kind: "setPlacementLock", locked: data.primaryDepartmentLocked });
    }
    if (membershipCommands.length > 0 || data.expectedMembershipVersion !== undefined) {
      const result = await mutateMemberships(id, { type: "ADMIN", userId: session.user.id, correlationId: `admin-user-patch:${id}:${Date.now()}` }, membershipCommands, {
        expectedVersion: data.expectedMembershipVersion,
      });
      if (result.status === "version_conflict") {
        return NextResponse.json(
          { error: "This user's memberships were changed by someone else (or by a sync) since you opened them. Review the current state and try again.", code: "membership_version_conflict", membershipState: result.state },
          { status: 409 }
        );
      }
    }

    await prisma.user.update({
      where: { id },
      data: {
        role: data.role,
        isActive: data.isActive,
        // User.departmentId is owned by the membership service (placement
        // mirror) — never written here.
        businessUnitId: data.businessUnitId,
        customRoleId: data.customRoleId !== undefined ? data.customRoleId : undefined,
        email: data.email,
        ...(isRoleChange
          ? { globalRoleSource: "MANUAL", globalRoleUpdatedAt: new Date(), globalRoleMicrosoftMappingId: null }
          : {}),
      },
    });

    const user = await prisma.user.findUnique({ where: { id }, include: USER_INCLUDE });

    return NextResponse.json(user);
  } catch (error: any) {
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    if (error instanceof GlobalRoleAssignmentError) {
      if (error.code === "ROLE_INACTIVE") {
        return NextResponse.json({ error: "The selected global role is disabled and cannot be assigned.", code: "role_inactive" }, { status: 409 });
      }
      return NextResponse.json({ error: "Invalid global role.", code: "invalid_role" }, { status: 400 });
    }
    if (error.message === "Forbidden" || error.message === "Unauthorized") {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }
    // Race-condition fallback: two concurrent requests could both pass the
    // pre-check above before either write commits.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return NextResponse.json(
        { error: "A user with this email already exists." },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAdmin();

    if (id === session.user.id) {
      return NextResponse.json({ error: "You cannot delete your own account" }, { status: 400 });
    }

    const ticketCount = await prisma.ticket.count({ where: { requesterId: id } });
    if (ticketCount > 0) {
      return NextResponse.json(
        { error: `This user has ${ticketCount} ticket(s). Deactivate them instead of deleting.` },
        { status: 409 }
      );
    }

    await prisma.user.delete({ where: { id } });
    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    if (error.message === "Forbidden" || error.message === "Unauthorized") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
