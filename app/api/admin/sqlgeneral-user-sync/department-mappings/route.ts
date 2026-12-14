import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { listAllSqlGeneralDepartments } from "@/lib/sqlgeneral-api-client";
import { unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";

/**
 * Read-only data for the "SQLGeneral Department Mappings" section of
 * Organization -> SQLGeneral Users (organization.sqlgeneralSync, the same
 * permission as approving a mapping). Never starts a sync run and never
 * writes anything:
 *   - sourceDepartments: SQLGeneral's own Departments list, read through
 *     the existing listAllSqlGeneralDepartments() (the same read the
 *     mapping Preview/approval already perform). A failure is returned as
 *     `source.ok: false` — persisted mappings are still listed.
 *   - mappings: every persisted SqlGeneralDepartmentMapping (there is no
 *     pending state in the model — a mapping row IS an approval).
 *   - targets: Departments a mapping can currently be approved onto under
 *     the existing rules — active, directly under a Company (the sync
 *     worker requires a direct Company), and that Company has an approved
 *     SqlGeneralCompanyMapping (approveSqlGeneralDepartmentMapping's own
 *     precondition).
 *   - focusDepartment (only with ?departmentId=): the Department Settings
 *     page's "Manage SQLGeneral Department Mappings" link target, with
 *     whether it is an eligible target and, if not, why.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const allowed = await hasPermission(session.user.role, "organization.sqlgeneralSync", session.user.customRoleId);
    if (!allowed) return forbiddenResponse("You do not have permission to view SQLGeneral Department mappings.");

    const focusDepartmentId = req.nextUrl.searchParams.get("departmentId")?.trim() || null;

    const [sourceResult, mappings, companyMappings, candidateTargets, focus] = await Promise.all([
      listAllSqlGeneralDepartments().catch((err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : String(err) })),
      prisma.sqlGeneralDepartmentMapping.findMany({
        orderBy: { approvedAt: "desc" },
        select: {
          sqlGeneralDepartmentId: true,
          approvedAt: true,
          approvedBy: { select: { id: true, name: true, email: true } },
          department: {
            select: {
              id: true,
              name: true,
              isActive: true,
              businessUnit: { select: { id: true, name: true, company: { select: { id: true, name: true } } } },
              company: { select: { id: true, name: true } },
            },
          },
        },
      }),
      prisma.sqlGeneralCompanyMapping.findMany({ select: { companyId: true } }),
      prisma.department.findMany({
        where: { isActive: true, businessUnitId: null, companyId: { not: null } },
        orderBy: { name: "asc" },
        select: { id: true, name: true, company: { select: { id: true, name: true } } },
      }),
      focusDepartmentId
        ? prisma.department.findUnique({
            where: { id: focusDepartmentId },
            select: { id: true, name: true, isActive: true, businessUnitId: true, companyId: true, company: { select: { id: true, name: true } }, businessUnit: { select: { company: { select: { id: true, name: true } } } } },
          })
        : Promise.resolve(null),
    ]);

    const mappedCompanyIds = new Set(companyMappings.map((m) => m.companyId));
    const targets = candidateTargets
      .filter((d) => d.company && mappedCompanyIds.has(d.company.id))
      .map((d) => ({ id: d.id, name: d.name, company: d.company! }));

    let focusDepartment = null;
    if (focus) {
      const ineligibleReason = !focus.isActive
        ? "This department is inactive."
        : focus.businessUnitId || !focus.companyId
          ? "This department is not directly under a company — SQLGeneral mappings require direct company placement."
          : !mappedCompanyIds.has(focus.companyId)
            ? "This department's company has no approved SQLGeneral Company mapping yet."
            : null;
      focusDepartment = { id: focus.id, name: focus.name, company: focus.company ?? focus.businessUnit?.company ?? null, eligible: ineligibleReason === null, ineligibleReason };
    }

    return NextResponse.json({
      source: sourceResult.ok ? { ok: true } : { ok: false, reason: sourceResult.reason },
      sourceDepartments: sourceResult.ok
        ? sourceResult.departments.map((d) => ({
            id: String(d.id),
            name: d.description,
            company: d.company,
            isActive: d.isActive,
            parentDepartmentId: d.parentDepartmentId === null ? null : String(d.parentDepartmentId),
          }))
        : [],
      mappings: mappings.map((m) => ({
        sqlGeneralDepartmentId: m.sqlGeneralDepartmentId,
        approvedAt: m.approvedAt,
        approvedBy: m.approvedBy,
        department: {
          id: m.department.id,
          name: m.department.name,
          isActive: m.department.isActive,
          company: m.department.company ?? m.department.businessUnit?.company ?? null,
          businessUnit: m.department.businessUnit ? { id: m.department.businessUnit.id, name: m.department.businessUnit.name } : null,
        },
      })),
      targets,
      focusDepartment,
    });
  } catch (error: any) {
    if (error?.message === "Unauthorized") return unauthorizedResponse();
    console.error("[api/admin/sqlgeneral-user-sync/department-mappings] GET failed", error);
    return internalErrorResponse();
  }
}
