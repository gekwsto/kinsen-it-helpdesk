import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { taskSubTypeSchema } from "@/lib/validations";
import { lockTaskSubTypeCostForUpdate, propagateTaskSubTypeCost, taskSubTypeCostChanged } from "@/lib/services/task-sub-type-cost-service";
import { apiError, zodErrorResponse, unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";

async function requireTaskSubTypeManageAccess() {
  const session = await requireAuth();
  const allowed = await hasPermission(session.user.role, "taskType.manage", session.user.customRoleId);
  if (!allowed) throw new Error("Forbidden");
  return session;
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireTaskSubTypeManageAccess();
    const { id } = await params;
    const body = await req.json();
    const parsed = taskSubTypeSchema.partial().safeParse(body);
    if (!parsed.success) return zodErrorResponse(parsed.error);

    if (parsed.data.name) {
      const existing = await prisma.taskSubType.findUnique({ where: { name: parsed.data.name }, select: { id: true } });
      if (existing && existing.id !== id) {
        return NextResponse.json(apiError("name_taken", "A Task Sub Type with this name already exists.", { field: "name" }), { status: 409 });
      }
    }

    // Master update + cost propagation in ONE transaction (see
    // lib/services/task-sub-type-cost-service.ts): the row is locked FOR
    // UPDATE, then — only when `cost` is supplied AND genuinely changes to a
    // non-null value (0 included) — every OPEN Activity of a non-terminal
    // Project (or standalone) is re-priced; terminal Activities and every
    // Activity of a terminal Project keep their historical snapshot. `cost`
    // absent -> untouched; `cost: null` -> cleared (no re-pricing); renaming
    // or (de)activating never re-prices. Any failure rolls back everything.
    const { type, costPropagation } = await prisma.$transaction(async (tx) => {
      const locked = await lockTaskSubTypeCostForUpdate(tx, id);
      if (!locked) throw Object.assign(new Error("Not found"), { code: "P2025" });
      const type = await tx.taskSubType.update({
        where: { id },
        data: parsed.data,
        include: { _count: { select: { activities: true } } },
      });
      const costChanging = parsed.data.cost !== undefined && taskSubTypeCostChanged(locked.cost, type.cost);
      const costPropagation = costChanging && type.cost !== null ? await propagateTaskSubTypeCost(tx, id, type.cost) : null;
      return { type, costPropagation };
    }, { timeout: 60_000, maxWait: 15_000 });
    return NextResponse.json({ ...type, cost: type.cost === null ? null : Number(type.cost), costPropagation });
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    if (error.message === "Forbidden") return forbiddenResponse("You do not have permission to manage Task Sub Types.");
    if (error.code === "P2025") return NextResponse.json(apiError("item_not_found", "This Task Sub Type no longer exists."), { status: 404 });
    console.error("[api/admin/task-sub-types/[id]] PATCH failed", error);
    return internalErrorResponse();
  }
}

// Hard delete, blocked while any Activity still references this type (409
// item_in_use) — never a cascading delete of the referencing Activities
// themselves (no orphaned/broken Activity history). Deactivate (PATCH
// isActive:false) is the reversible, always-available action; this is for
// removing a type that was never actually used.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requireTaskSubTypeManageAccess();
    const { id } = await params;

    const existing = await prisma.taskSubType.findUnique({
      where: { id },
      include: { _count: { select: { activities: true } } },
    });
    if (!existing) return NextResponse.json(apiError("item_not_found", "This Task Sub Type no longer exists."), { status: 404 });

    if (existing._count.activities > 0) {
      return NextResponse.json(
        apiError("item_in_use", `This Task Sub Type is used by ${existing._count.activities} Activity(ies) and cannot be deleted. Deactivate it instead.`),
        { status: 409 }
      );
    }

    await prisma.taskSubType.delete({ where: { id } });
    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    if (error.message === "Forbidden") return forbiddenResponse("You do not have permission to manage Task Sub Types.");
    if (error.code === "P2003") {
      return NextResponse.json(apiError("item_in_use", "This Task Sub Type is still referenced and cannot be deleted. Deactivate it instead."), { status: 409 });
    }
    console.error("[api/admin/task-sub-types/[id]] DELETE failed", error);
    return internalErrorResponse();
  }
}
