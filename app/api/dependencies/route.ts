import { NextRequest, NextResponse } from "next/server";
import { buildActivityReadListWhere, canReadActivity, readableActivityIds, RESTRICTED_ACTIVITY_TITLE } from "@/lib/services/pm-visibility-service";
import { activityAccess } from "@/lib/services/workspace-authorization-service";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { createDependencySchema } from "@/lib/validations";

// GET /api/dependencies?activityId=xxx
// Returns all deps where activity is predecessor or successor
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const activityId = req.nextUrl.searchParams.get("activityId");

  let where: any;
  if (activityId) {
    const activity = await prisma.projectActivity.findUnique({
      where: { id: activityId },
      select: { id: true, departmentId: true },
    });
    if (!activity) return NextResponse.json({ error: "Activity not found" }, { status: 404 });
    // activityAccess: this Activity's own Department/Workspaces, organization-wide
    // Activity scope, or participation. Department is the real row's, never the
    // workspace or the client.
    // READ: operational access OR a read-only Project Management visibility grant.
    const canView = await canReadActivity({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, activity);
    if (!canView) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    where = { OR: [{ predecessorId: activityId }, { successorId: activityId }] };
  } else {
    // No activityId — this previously returned every dependency in the
    // system to any authenticated user. Scope to deps where at least one
    // endpoint is in an accessible department instead of trusting nothing.
    const scope = await buildActivityReadListWhere(session.user.id, session.user.role);
    if ("denied" in scope) {
      // buildActivityListWhere only denies for an explicit (here, absent)
      // requestedDepartmentId — unreachable, but fail closed regardless.
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    where = { OR: [{ predecessor: scope }, { successor: scope }] };
  }

  const deps = await prisma.activityDependency.findMany({
    where,
    include: {
      predecessor: { select: { id: true, title: true, status: true } },
      successor:   { select: { id: true, title: true, status: true } },
      createdBy:   { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  // Privacy: each endpoint is authorized independently. An endpoint the
  // viewer cannot READ is replaced by a neutral placeholder — no id, title,
  // status or link — and its id is removed from the edge too. The stored
  // dependency itself is never altered.
  const readable = await readableActivityIds(session.user.id, session.user.role, deps.flatMap((d) => [d.predecessorId, d.successorId]));
  const restricted = { id: null, title: RESTRICTED_ACTIVITY_TITLE, status: null, restricted: true };
  const masked = deps.map((d) => {
    const predOk = readable.has(d.predecessorId);
    const succOk = readable.has(d.successorId);
    return {
      ...d,
      predecessorId: predOk ? d.predecessorId : null,
      successorId: succOk ? d.successorId : null,
      predecessor: predOk ? d.predecessor : restricted,
      successor: succOk ? d.successor : restricted,
    };
  })
    // Without an activityId, an edge where NEITHER end is readable is never returned
    // (the where-clause already guarantees one readable end; kept fail-closed).
    .filter((d) => d.predecessorId !== null || d.successorId !== null);

  return NextResponse.json(masked);
}

// POST /api/dependencies
// Gated by its own dedicated `activity.dependency.manage` permission (GLOBAL
// role/custom-role grant — dependencies have no departmentId of their own,
// see ActivityDependency in prisma/schema.prisma) — not bare Role.ADMIN:
// create a new dependency with cycle detection.
export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const allowed = await hasPermission(session.user.role, "activity.dependency.manage", session.user.customRoleId);
  if (!allowed) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const body = await req.json();
  const parsed = createDependencySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid input" }, { status: 400 });
  }

  const { predecessorId, successorId, type } = parsed.data;

  if (predecessorId === successorId) {
    return NextResponse.json({ error: "An activity cannot depend on itself" }, { status: 400 });
  }

  // Verify both activities exist
  const [pred, succ] = await Promise.all([
    prisma.projectActivity.findUnique({ where: { id: predecessorId }, select: { id: true, departmentId: true } }),
    prisma.projectActivity.findUnique({ where: { id: successorId },   select: { id: true, departmentId: true } }),
  ]);
  if (!pred) return NextResponse.json({ error: "Predecessor activity not found" }, { status: 404 });
  if (!succ) return NextResponse.json({ error: "Successor activity not found" }, { status: 404 });

  // Record scope: the permission must apply to BOTH Activities (their own
  // Department / Workspaces, or organization-wide Activity scope) — a plain
  // global grant alone never reaches Activities outside the user's scope.
  const actor = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
  if (!(await activityAccess(actor, pred, "activity.dependency.manage")) || !(await activityAccess(actor, succ, "activity.dependency.manage"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // BFS cycle detection: starting from successorId, check if we can reach predecessorId
  // (which would create a cycle if we add pred→succ)
  const visited = new Set<string>();
  const queue = [successorId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === predecessorId) {
      return NextResponse.json({ error: "This dependency would create a cycle" }, { status: 409 });
    }
    if (visited.has(current)) continue;
    visited.add(current);
    const outgoing = await prisma.activityDependency.findMany({
      where: { predecessorId: current },
      select: { successorId: true },
    });
    for (const o of outgoing) queue.push(o.successorId);
  }

  const dep = await prisma.activityDependency.create({
    data: {
      predecessorId,
      successorId,
      type,
      createdById: session.user.id,
    },
    include: {
      predecessor: { select: { id: true, title: true, status: true } },
      successor:   { select: { id: true, title: true, status: true } },
    },
  });

  return NextResponse.json(dep, { status: 201 });
}
