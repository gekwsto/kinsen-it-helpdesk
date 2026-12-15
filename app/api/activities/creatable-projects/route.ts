import { NextRequest, NextResponse } from "next/server";
import { requireAuth, SessionExpiredError } from "@/lib/permissions";
import { listCreatableActivityProjects } from "@/lib/services/project-access-service";

/**
 * GET /api/activities/creatable-projects?q=&take=&cursor=&projectId=
 *
 * Project discovery for Activity creation ONLY (New Activity page, Ticket
 * inline creation). Returns the Projects in which the caller may create an
 * Activity — canCreateActivityInProject semantics as one query (see
 * listCreatableActivityProjects): operational Project access + effective
 * activity.create. Read-only visibility grants never qualify. Independent of
 * the header's workspace. Generic Project listing APIs are unchanged.
 * POST /api/activities revalidates on submit.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const sp = req.nextUrl.searchParams;
    const takeRaw = Number(sp.get("take") ?? "");
    const result = await listCreatableActivityProjects(session.user.id, session.user.role, session.user.customRoleId, {
      q: sp.get("q")?.slice(0, 200) ?? null,
      take: Number.isFinite(takeRaw) && takeRaw > 0 ? takeRaw : undefined,
      cursor: sp.get("cursor") || null,
      projectId: sp.get("projectId") || null,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof SessionExpiredError) return NextResponse.json({ error: "Your session has expired. Please sign in again.", code: "SESSION_EXPIRED" }, { status: 401 });
    if (error instanceof Error && error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
