import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin, requireAuth, hasPermission } from "@/lib/permissions";
import { createDepartmentSchema } from "@/lib/validations";
import { createDepartment } from "@/lib/services/department-service";
import { DepartmentPlacementError, resolveDepartmentPlacement } from "@/lib/services/department-placement-service";
import { invalidateOrganizationTreeCache } from "@/lib/services/organization-tree-service";

export async function GET() {
  try {
    await requireAdmin();
    const departments = await prisma.department.findMany({
      orderBy: { name: "asc" },
      include: {
        businessUnit: { select: { id: true, name: true } },
        _count: { select: { users: true, tickets: true } },
      },
    });
    return NextResponse.json(departments);
  } catch {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();
    const allowed = await hasPermission(session.user.role, "department.create", session.user.customRoleId);
    if (!allowed) return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });

    const body = await req.json();
    const data = createDepartmentSchema.parse(body);
    // Slug is auto-generated from name (collision-checked) — the request
    // shape is unchanged, this is purely an internal addition.
    // Optional Company / Business Unit — the same validation path as the
    // Department Settings form (BU must belong to the Company, name unique
    // directly under the Company).
    const placement = await resolveDepartmentPlacement(
      { companyId: data.companyId, businessUnitId: data.businessUnitId },
      null,
      data.name
    );
    const department = await createDepartment({
      ...data,
      businessUnitId: placement?.businessUnitId ?? undefined,
      companyId: placement?.companyId ?? undefined,
    });
    if (placement?.effectiveCompanyId) invalidateOrganizationTreeCache();
    const withRelations = await prisma.department.findUnique({
      where: { id: department.id },
      include: {
        businessUnit: { select: { id: true, name: true, company: { select: { id: true, name: true } } } },
        company: { select: { id: true, name: true } },
      },
    });
    return NextResponse.json(withRelations, { status: 201 });
  } catch (error: any) {
    if (error instanceof DepartmentPlacementError) {
      return NextResponse.json({ error: error.message, code: error.code, field: error.field }, { status: error.status });
    }
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    if (error?.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

// DELETE moved to [id]/route.ts (Phase 3) — now guarded by a dependents
// check (users/memberships/tickets/projects/etc.) before allowing removal.
