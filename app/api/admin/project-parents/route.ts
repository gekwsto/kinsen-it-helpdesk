import { NextRequest, NextResponse } from "next/server";
import { createProjectParent, listProjectParents } from "@/lib/services/project-parent-service";
import { forbiddenProjectParentAdmin, projectParentErrorResponse, requireProjectParentAdmin } from "@/lib/project-parent-route-helpers";

/**
 * Administration -> Project Parent (ADMIN only).
 *  GET  ?search= -> Parents with their linked Project count
 *  POST { name, description? } -> create (409 duplicate_name, case-insensitive)
 */
export async function GET(req: NextRequest) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    return NextResponse.json(await listProjectParents(req.nextUrl.searchParams.get("search")));
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents GET");
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    const body = await req.json();
    const parent = await createProjectParent({ name: body?.name, description: body?.description });
    return NextResponse.json({ ...parent, projectCount: 0 }, { status: 201 });
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents POST");
  }
}
