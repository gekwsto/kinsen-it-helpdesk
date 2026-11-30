import { NextRequest, NextResponse } from "next/server";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { getMembershipState } from "@/lib/services/membership/membership-service";

/**
 * Fresh membership state for the Edit User dialog (membership v2): placement,
 * every department with its source-owned grants / block / effective access,
 * and the stateVersion the dialog must send back as expectedVersion.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    if (!(await hasPermission(session.user.role, "user.manage", session.user.customRoleId))) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }
    const user = await prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!user) return NextResponse.json({ error: "User not found" }, { status: 404 });
    return NextResponse.json(await getMembershipState(id), { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    if (error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
