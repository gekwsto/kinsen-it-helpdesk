import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { previewSqlGeneralDepartmentMappingCandidate, approveSqlGeneralDepartmentMapping } from "@/lib/services/sqlgeneral-user-sync-service";
import { apiError, unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";

// GET  /api/admin/sqlgeneral-user-sync/department-mapping?sqlGeneralDepartmentId=&targetDepartmentId= — read-only candidate preview.
// POST /api/admin/sqlgeneral-user-sync/department-mapping { sqlGeneralDepartmentId, targetDepartmentId, confirmMultipleMapping?, confirmReplaceExisting? } — explicit admin approval (or replacement).
// Mirrors the Company-mapping endpoints exactly. Never infers a mapping
// from a name match; approval requires the target Department's own
// Company to already have an approved Company mapping (existence only —
// Company identity and Primary Department placement are independent),
// and never writes to the target Department's own fields, ownership, or
// hierarchy. confirmReplaceExisting re-points an already-approved
// mapping — omitted/false, that call is refused exactly as before; never
// an implicit mutation. Same organization.sqlgeneralSync permission as
// every other SQLGeneral admin action.
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const allowed = await hasPermission(session.user.role, "organization.sqlgeneralSync", session.user.customRoleId);
    if (!allowed) return forbiddenResponse("You do not have permission to view a SQLGeneral Department mapping candidate.");

    const sqlGeneralDepartmentId = req.nextUrl.searchParams.get("sqlGeneralDepartmentId");
    const targetDepartmentId = req.nextUrl.searchParams.get("targetDepartmentId");
    if (!sqlGeneralDepartmentId || !targetDepartmentId) {
      return NextResponse.json(apiError("invalid_request", "Provide both sqlGeneralDepartmentId and targetDepartmentId query params."), { status: 400 });
    }

    const candidate = await previewSqlGeneralDepartmentMappingCandidate(sqlGeneralDepartmentId, targetDepartmentId);
    return NextResponse.json(candidate);
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    console.error("[api/admin/sqlgeneral-user-sync/department-mapping] GET failed", error);
    return internalErrorResponse();
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();
    const allowed = await hasPermission(session.user.role, "organization.sqlgeneralSync", session.user.customRoleId);
    if (!allowed) return forbiddenResponse("You do not have permission to approve a SQLGeneral Department mapping.");

    const body = await req.json().catch(() => null);
    const sqlGeneralDepartmentId = typeof body?.sqlGeneralDepartmentId === "string" ? body.sqlGeneralDepartmentId.trim() : "";
    const targetDepartmentId = typeof body?.targetDepartmentId === "string" ? body.targetDepartmentId.trim() : "";
    if (!sqlGeneralDepartmentId || !targetDepartmentId) {
      return NextResponse.json(apiError("invalid_request", "Provide both sqlGeneralDepartmentId and targetDepartmentId."), { status: 400 });
    }
    const confirmMultipleMapping = body?.confirmMultipleMapping === true;
    const confirmReplaceExisting = body?.confirmReplaceExisting === true;

    // Active targets only (Department Mappings UI offers active targets
    // only; a forged request is refused the same way).
    const target = await prisma.department.findUnique({ where: { id: targetDepartmentId }, select: { isActive: true } });
    if (target && !target.isActive) {
      return NextResponse.json(apiError("mapping_rejected", `Department "${targetDepartmentId}" is inactive — a SQLGeneral Department mapping can only target an active department.`), { status: 409 });
    }

    const approve = () => approveSqlGeneralDepartmentMapping(sqlGeneralDepartmentId, targetDepartmentId, session.user.id, confirmMultipleMapping, confirmReplaceExisting);
    let result;
    try {
      result = await approve();
    } catch (err) {
      // Two concurrent approvals of the same source: sqlGeneralDepartmentId
      // is unique, so the loser's create fails — re-evaluate once against
      // the winner's row (idempotent success or the normal conflict reason),
      // never a duplicate row and never a 500.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") throw err;
      result = await approve();
    }
    if (!result.ok) return NextResponse.json(apiError("mapping_rejected", result.reason), { status: 409 });
    return NextResponse.json(result.mapping);
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    console.error("[api/admin/sqlgeneral-user-sync/department-mapping] POST failed", error);
    return internalErrorResponse();
  }
}
