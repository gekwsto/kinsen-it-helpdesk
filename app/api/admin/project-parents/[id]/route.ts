import { NextRequest, NextResponse } from "next/server";
import { deleteProjectParent, updateProjectParent } from "@/lib/services/project-parent-service";
import { forbiddenProjectParentAdmin, projectParentErrorResponse, requireProjectParentAdmin } from "@/lib/project-parent-route-helpers";

/**
 *  PATCH  { name?, description? } -> edit (409 duplicate_name)
 *  DELETE -> delete an UNUSED Parent (409 project_parent_in_use + linkedProjectCount). Never deletes Projects.
 */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    const { id } = await params;
    const body = await req.json();
    return NextResponse.json(await updateProjectParent(id, { name: body?.name, description: body?.description }));
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/[id] PATCH");
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    const { id } = await params;
    await deleteProjectParent(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/[id] DELETE");
  }
}
