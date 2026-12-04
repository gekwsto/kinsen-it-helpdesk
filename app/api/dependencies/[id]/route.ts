import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { activityAccess } from "@/lib/services/workspace-authorization-service";

// DELETE /api/dependencies/[id]
// Same `activity.dependency.manage` gate as POST /api/dependencies — see
// that route's own doc comment.
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const allowed = await hasPermission(session.user.role, "activity.dependency.manage", session.user.customRoleId);
  if (!allowed) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { id } = await params;

  const dep = await prisma.activityDependency.findUnique({
    where: { id },
    include: { predecessor: { select: { id: true, departmentId: true } }, successor: { select: { id: true, departmentId: true } } },
  });
  if (!dep) return NextResponse.json({ error: "Dependency not found" }, { status: 404 });
  // Same record scope as POST: the permission must apply to both Activities.
  const actor = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
  if (!(await activityAccess(actor, dep.predecessor, "activity.dependency.manage")) || !(await activityAccess(actor, dep.successor, "activity.dependency.manage"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  await prisma.activityDependency.delete({ where: { id } });
  return NextResponse.json({ success: true });
}
