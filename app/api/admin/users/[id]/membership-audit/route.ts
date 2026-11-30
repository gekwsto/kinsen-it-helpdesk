import { NextRequest, NextResponse } from "next/server";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";

/** Membership history (append-only audit trail), newest first, paged by `cursor`. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    if (!(await hasPermission(session.user.role, "user.manage", session.user.customRoleId))) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }
    const take = Math.min(Number(req.nextUrl.searchParams.get("take") ?? 50) || 50, 200);
    const cursor = req.nextUrl.searchParams.get("cursor");
    const events = await prisma.membershipAuditEvent.findMany({
      where: { userId: id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const actorIds = [...new Set(events.map((e) => e.actorUserId).filter((x): x is string => !!x))];
    const actors = actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true, email: true } }) : [];
    const actorById = new Map(actors.map((a) => [a.id, a.name ?? a.email]));
    return NextResponse.json({
      events: events.slice(0, take).map((e) => ({ ...e, actorName: e.actorUserId ? actorById.get(e.actorUserId) ?? null : null })),
      nextCursor: events.length > take ? events[take - 1].id : null,
    });
  } catch (error: any) {
    if (error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
