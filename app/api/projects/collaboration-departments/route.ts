import { NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { sessionExpiredResponse, unauthorizedResponse } from "@/lib/api-errors";
import { getProjectCollaborationDepartmentIds } from "@/lib/services/project-edit-authorization-service";

/**
 * GET /api/projects/collaboration-departments — the SIGNED-IN user's own
 * Department id sets for the Project collaboration rule (project.edit /
 * project.view), used by the quick Create Project dialog to decide whether to
 * offer its Attachments section exactly like the standalone New Project form
 * (canUploadToNewProject). Only ever about the caller; grants nothing — every
 * upload is re-checked by POST /api/projects/[id]/attachments (canEditProject).
 */
export async function GET() {
  try {
    const session = await requireAuth();
    return NextResponse.json(await getProjectCollaborationDepartmentIds({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }));
  } catch (error: any) {
    if (error?.name === "SessionExpiredError") return sessionExpiredResponse();
    if (error?.message === "Unauthorized") return unauthorizedResponse();
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
