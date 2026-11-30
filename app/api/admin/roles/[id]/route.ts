import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth, canManageRoleScope } from "@/lib/permissions";
import { wouldOrphanAdminAccessByDisablingRole } from "@/lib/services/role-safety-service";
import { isCustomRoleConfiguredAsDefault } from "@/lib/services/default-role-service";
import { z } from "zod";

/** Shared message/code for both PATCH(isActive:false) and DELETE below — a role configured as a default can never be removed or disabled until the default is changed/cleared first (Default Roles section on this page). */
function defaultRoleInUseResponse(defaultKinds: { asGlobalDefault: boolean; asDepartmentDefault: boolean }) {
  const parts: string[] = [];
  if (defaultKinds.asGlobalDefault) parts.push("the Default Global Role");
  if (defaultKinds.asDepartmentDefault) parts.push("the Default Department Role");
  return NextResponse.json(
    { error: `This role is currently configured as ${parts.join(" and ")} and cannot be removed or disabled. Change or clear the default first.`, code: "role_is_configured_default" },
    { status: 409 }
  );
}

const updateRoleSchema = z.object({
  name: z.string().min(2).max(50).optional(),
  description: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const role = await prisma.customRole.findUnique({ where: { id } });
    if (!role) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const allowed = await canManageRoleScope(session.user.role, session.user.customRoleId, role.scope, "update");
    if (!allowed) return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });

    const body = await req.json();
    const data = updateRoleSchema.parse(body);

    // Disabling is the one destructive-ish lever left for a built-in role
    // (they can never be hard-deleted — key is load-bearing elsewhere) —
    // guarded so it can never remove the last path to admin access. Name/
    // description edits (built-in or custom) carry no such risk and are no
    // longer restricted — `key` itself stays immutable for every role,
    // built-in or custom, since it's never part of this schema.
    if (data.isActive === false && role.isActive) {
      const wouldOrphan = await wouldOrphanAdminAccessByDisablingRole(role.key);
      if (wouldOrphan) {
        return NextResponse.json(
          { error: "Disabling this role would leave no path to admin access.", code: "cannot_remove_last_admin" },
          { status: 409 }
        );
      }
      const defaultKinds = await isCustomRoleConfiguredAsDefault(id);
      if (defaultKinds.asGlobalDefault || defaultKinds.asDepartmentDefault) {
        return defaultRoleInUseResponse(defaultKinds);
      }
    }

    const updated = await prisma.customRole.update({
      where: { id },
      data: {
        name: data.name ?? undefined,
        description: data.description !== undefined ? data.description : undefined,
        isActive: data.isActive ?? undefined,
      },
    });

    return NextResponse.json(updated);
  } catch (error: any) {
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const role = await prisma.customRole.findUnique({ where: { id } });
    if (!role) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const allowed = await canManageRoleScope(session.user.role, session.user.customRoleId, role.scope, "delete");
    if (!allowed) return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });

    // Built-in roles are never HARD-deleted — their key is a load-bearing
    // string (role translation, Microsoft mapping, hardcoded label maps
    // elsewhere) that other code assumes still resolves to a real row. This
    // is narrower than "locked": name/description/permissions all remain
    // editable above and via the permissions route — only irreversible row
    // removal is blocked. Use Disable (PATCH isActive:false) instead.
    if (role.isBuiltIn) {
      return NextResponse.json(
        { error: "Built-in roles cannot be permanently deleted. Disable it instead.", code: "builtin_role_locked" },
        { status: 409 }
      );
    }

    const defaultKinds = await isCustomRoleConfiguredAsDefault(id);
    if (defaultKinds.asGlobalDefault || defaultKinds.asDepartmentDefault) {
      return defaultRoleInUseResponse(defaultKinds);
    }

    const [usersWithRole, membershipsWithRole, globalMappingsWithRole, departmentMappingsWithRole] = await Promise.all([
      prisma.user.count({ where: { customRoleId: id } }),
      // Effective rows plus the membership v2 sources they derive from
      // (grants, placements) — a role referenced only by a source row is
      // still in use.
      Promise.all([
        prisma.departmentMembership.count({ where: { customRoleId: id } }),
        prisma.departmentAccessGrant.count({ where: { customRoleId: id } }),
        prisma.userDepartmentPlacement.count({ where: { customRoleId: id } }),
      ]).then((counts) => counts.reduce((a, b) => a + b, 0)),
      prisma.microsoftDepartmentMapping.count({ where: { globalCustomRoleId: id } }),
      prisma.microsoftDepartmentMapping.count({ where: { departmentCustomRoleId: id } }),
    ]);
    const mappingsWithRole = globalMappingsWithRole + departmentMappingsWithRole;
    const totalInUse = usersWithRole + membershipsWithRole + mappingsWithRole;
    if (totalInUse > 0) {
      const parts: string[] = [];
      if (usersWithRole > 0) parts.push(`${usersWithRole} user${usersWithRole > 1 ? "s" : ""}`);
      if (membershipsWithRole > 0) parts.push(`${membershipsWithRole} department membership${membershipsWithRole > 1 ? "s" : ""}`);
      // Never silently orphan a Microsoft mapping's role target — same
      // "prevent deletion while referenced" rule as users/memberships above,
      // extended to the newer globalCustomRoleId/departmentCustomRoleId
      // relations (see MicrosoftDepartmentMapping's schema comment).
      if (mappingsWithRole > 0) parts.push(`${mappingsWithRole} Microsoft mapping${mappingsWithRole > 1 ? "s" : ""}`);
      return NextResponse.json(
        { error: `This role is assigned to ${parts.join(" and ")} and cannot be deleted. Reassign them first.`, code: "role_in_use" },
        { status: 409 }
      );
    }

    // Remove all permission assignments for this role before deleting, in a
    // single transaction so a mid-way failure can never leave the role
    // stripped of its permissions but not yet deleted.
    await prisma.$transaction([
      prisma.rolePermission.deleteMany({ where: { roleKey: role.key } }),
      prisma.customRole.delete({ where: { id } }),
    ]);

    return new NextResponse(null, { status: 204 });
  } catch {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
}
