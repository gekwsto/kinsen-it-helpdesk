import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import { hasEffectiveProjectPermission } from "@/lib/services/department-scope-service";
import { parseAssociationBody, setProjectParent } from "@/lib/services/project-parent-service";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { projectParentErrorResponse } from "@/lib/project-parent-route-helpers";

/**
 * Project Details -> "Link to Parent".
 *  PUT { parentId: string | null, expectedCurrentParentId: string | null, confirmReassign? }
 * - project.edit in THIS Project's own department (same gate as PATCH /api/projects/[id]).
 * - Request-origin Projects only (manual Projects: Administration only).
 * - 409 reassign_requires_confirmation / stale_parent_association; see setProjectParent.
 * Changes ONLY parentId.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    const project = await prisma.project.findUnique({ where: { id }, select: { id: true, departmentId: true } });
    if (!project) return NextResponse.json({ code: "project_not_found", error: "Project not found." }, { status: 404 });
    const canEdit = await hasEffectiveProjectPermission(session.user.id, session.user.role, session.user.customRoleId, project.departmentId, "project.edit");
    if (!canEdit) return NextResponse.json({ code: "forbidden", error: "Forbidden" }, { status: 403 });

    const body = await req.json();
    const { parentId, expectedCurrentParentId, confirmReassign } = parseAssociationBody(body);
    if (parentId === undefined) return NextResponse.json({ code: "invalid_request", error: "parentId is required (string or null)." }, { status: 400 });

    const result = await setProjectParent({
      projectId: id,
      parentId,
      expectedCurrentParentId,
      confirmReassign,
      actorId: session.user.id,
      requireRequestOrigin: true,
      source: "project_details",
    });
    if (result.changed) publishProjectListInvalidation();
    return NextResponse.json(result);
  } catch (error) {
    return projectParentErrorResponse(error, "api/projects/[id]/parent PUT");
  }
}
