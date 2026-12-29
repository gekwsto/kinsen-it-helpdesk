import { NextRequest, NextResponse } from "next/server";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { listProjectParentOptions } from "@/lib/services/project-parent-service";
import { projectParentErrorResponse } from "@/lib/project-parent-route-helpers";

/**
 * Parent picker for Project Details ("Link to Parent"). Returns Parent
 * identity ONLY (id, name, description) — never a Parent's Projects or any
 * of their metadata, so it can't reveal sibling Projects. Limited to users
 * who hold project.edit somewhere (Project Details, Complete Project Setup)
 * or projectParent.manage (New Project — who may already list every Parent
 * through Administration); the per-Project rule is enforced by PUT
 * /api/projects/[id]/parent and by each creation route.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const allowed =
      (await hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "project.edit")) ||
      (await hasPermission(session.user.role, "projectParent.manage", session.user.customRoleId));
    if (!allowed) return NextResponse.json({ code: "forbidden", error: "Forbidden" }, { status: 403 });
    return NextResponse.json(await listProjectParentOptions(req.nextUrl.searchParams.get("search")));
  } catch (error) {
    return projectParentErrorResponse(error, "api/project-parents GET");
  }
}
