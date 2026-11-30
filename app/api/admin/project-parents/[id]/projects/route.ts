import { NextRequest, NextResponse } from "next/server";
import { listParentProjects, parseAssociationBody, ProjectParentError, setProjectParent } from "@/lib/services/project-parent-service";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { forbiddenProjectParentAdmin, projectParentErrorResponse, requireProjectParentAdmin } from "@/lib/project-parent-route-helpers";

/**
 * Projects linked to one Parent (ADMIN only; any Workspace, any origin).
 *  GET    -> linked Projects
 *  POST   { projectId, expectedCurrentParentId, confirmReassign? } -> link / reassign to THIS Parent
 *  DELETE { projectId, expectedCurrentParentId } -> unlink (only if currently linked to THIS Parent)
 * Both mutations go through the shared setProjectParent.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!(await requireProjectParentAdmin())) return forbiddenProjectParentAdmin();
    const { id } = await params;
    return NextResponse.json(await listParentProjects(id));
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/[id]/projects GET");
  }
}

function readProjectId(body: any): string {
  if (typeof body?.projectId !== "string" || !body.projectId) throw new ProjectParentError("invalid_request", 400, "projectId is required.");
  return body.projectId;
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireProjectParentAdmin();
    if (!session) return forbiddenProjectParentAdmin();
    const { id } = await params;
    const body = await req.json();
    const { expectedCurrentParentId, confirmReassign } = parseAssociationBody(body);
    const result = await setProjectParent({ projectId: readProjectId(body), parentId: id, expectedCurrentParentId, confirmReassign, actorId: session.user.id, source: "admin" });
    if (result.changed) publishProjectListInvalidation();
    return NextResponse.json(result);
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/[id]/projects POST");
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireProjectParentAdmin();
    if (!session) return forbiddenProjectParentAdmin();
    const { id } = await params;
    const body = await req.json();
    const { expectedCurrentParentId } = parseAssociationBody(body);
    // Unlinking from THIS Parent only: a caller that last saw a different association is stale.
    if (expectedCurrentParentId !== id) throw new ProjectParentError("invalid_request", 400, "expectedCurrentParentId must be this Parent when unlinking.");
    const result = await setProjectParent({ projectId: readProjectId(body), parentId: null, expectedCurrentParentId, actorId: session.user.id, source: "admin" });
    if (result.changed) publishProjectListInvalidation();
    return NextResponse.json(result);
  } catch (error) {
    return projectParentErrorResponse(error, "api/admin/project-parents/[id]/projects DELETE");
  }
}
