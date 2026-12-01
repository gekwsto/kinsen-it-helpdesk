import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { projectRequestAdminActionSchema } from "@/lib/validations";
import { apiError, zodErrorResponse, unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";
import { performProjectRequestAdminAction } from "@/lib/services/project-request-admin-service";

// POST — administrative management of ANY Project Request (edit details /
// destination department, reassign intermediate approvers, Administrative
// Override of the intermediate stage, skip intermediate/final approval).
// Authorization is enforced in the service, fresh from the database: the
// caller must be an ACTIVE user with the global ADMIN role — never a
// session-only or department-scoped check. Every action requires a reason
// and is recorded in ProjectRequestAuditEvent.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireAuth();
    const { id } = await params;
    const body = await req.json().catch(() => null);
    const parsed = projectRequestAdminActionSchema.safeParse(body);
    if (!parsed.success) return zodErrorResponse(parsed.error);

    const result = await performProjectRequestAdminAction(id, session.user.id, parsed.data);
    if (result.ok) return NextResponse.json({ ok: true });
    const e = result.error;
    switch (e.code) {
      case "forbidden":
        return forbiddenResponse("Only administrators can manage Project Requests this way.");
      case "not_found":
        return NextResponse.json(apiError("item_not_found", "This Project Request no longer exists."), { status: 404 });
      case "not_standard_request":
        return NextResponse.json(apiError("not_standard_request", "Historical imports are not part of the approval workflow and cannot be managed here."), { status: 409 });
      case "invalid_status":
        return NextResponse.json(apiError("invalid_status", e.message, { field: "status" }), { status: 409 });
      case "invalid_department":
        return NextResponse.json(apiError("invalid_department", e.message, { field: "departmentId" }), { status: 400 });
      case "invalid_input":
        return NextResponse.json(apiError("invalid_input", e.message, { field: e.field }), { status: 422 });
      case "no_changes":
        return NextResponse.json(apiError("no_changes", "Nothing changed."), { status: 422 });
      default:
        return internalErrorResponse();
    }
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    console.error("[api/project-requests/[id]/admin] POST failed", error);
    return internalErrorResponse();
  }
}
