import { NextRequest, NextResponse } from "next/server";
import { searchLinkableProjects } from "@/lib/services/project-parent-service";
import { forbiddenProjectParentAdmin, projectParentErrorResponse, requireProjectParentAdmin } from "@/lib/project-parent-route-helpers";

/** ADMIN only: search Projects across every Workspace, with each one's current Parent (for the reassignment confirmation). */
export async function GET(req: NextRequest) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    return NextResponse.json(await searchLinkableProjects(req.nextUrl.searchParams.get("search")));
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/linkable-projects GET");
  }
}
