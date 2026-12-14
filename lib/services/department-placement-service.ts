import { OrganizationNodeSource } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { normalizeDepartmentName } from "@/lib/services/organization-normalization";

/**
 * Department placement in the organization tree: Company -> (optional)
 * Business Unit -> Department. A department's EFFECTIVE Company is its
 * Business Unit's Company when it has one, otherwise its direct
 * `companyId` (the direct-Company placement Microsoft/SQLGeneral sync uses).
 *
 * The single validation path for both Create Department and the Department
 * Settings form (PATCH /api/admin/departments/[id]) — the two can never
 * drift. Only ever changes WHERE the department sits: the Department row
 * (id) and every associated record (members, tickets, projects, mappings,
 * sub-departments…) stay exactly as they are.
 *
 * Rules
 *  - A Business Unit, when given, must exist and belong to the selected
 *    Company (if a Company is also given). Placement = that BU (companyId
 *    is cleared — the two are mutually exclusive by convention).
 *  - No Business Unit (optional) = direct placement under the Company.
 *  - Changing the Company without naming a Business Unit keeps the current
 *    Business Unit only if it belongs to the new Company; an incompatible
 *    one is cleared (server-side mirror of the form's own clearing).
 *  - A Company, once the department has one, can't be removed (only changed).
 *  - Direct placement respects the (companyId, normalizedName) uniqueness
 *    backstop — a clear 409 instead of a database error.
 *  - Synchronization safeguard (SQLGeneral-imported departments only —
 *    importSource SQLGENERAL; verified by
 *    scripts/test-department-reassignment-sqlgeneral-sync.ts). SQLGeneral
 *    sync stores no source identifier on the Department row; it finds a
 *    department either through an approved SqlGeneralDepartmentMapping (by
 *    department ID, Company-independent) or, without one, by
 *    (direct companyId, normalized name):
 *      · no approved mapping -> its placement can't change at all: moving it
 *        to another Company OR into a Business Unit makes the next sync
 *        auto-create a same-named duplicate under the source Company and
 *        move its synced users' primary placement / HR grant onto it;
 *      · approved mapping -> it may change Company, but must stay directly
 *        under a Company: the sync refuses a mapped target without a direct
 *        companyId ("approved_department_mapping_company_missing"), so its
 *        users would stop syncing.
 */
export class DepartmentPlacementError extends Error {
  constructor(public status: number, public code: string, message: string, public field?: string) {
    super(message);
  }
}

export interface PlacementInput {
  /** undefined = not submitted. */
  companyId?: string;
  /** undefined = not submitted; null = explicitly no Business Unit. */
  businessUnitId?: string | null;
}

export interface CurrentPlacement {
  id: string;
  name: string;
  businessUnitId: string | null;
  companyId: string | null;
  importSource: OrganizationNodeSource | null;
}

export interface ResolvedPlacement {
  businessUnitId: string | null;
  companyId: string | null;
  effectiveCompanyId: string | null;
  companyChanged: boolean;
}

export async function getEffectiveCompanyId(placement: { businessUnitId: string | null; companyId: string | null }): Promise<string | null> {
  if (placement.businessUnitId) {
    const bu = await prisma.businessUnit.findUnique({ where: { id: placement.businessUnitId }, select: { companyId: true } });
    return bu?.companyId ?? null;
  }
  return placement.companyId;
}

/**
 * Validates a requested placement and returns the exact
 * { businessUnitId, companyId } pair to write — or null when nothing
 * placement-related was submitted. `current` is null for a new department.
 */
export async function resolveDepartmentPlacement(
  input: PlacementInput,
  current: CurrentPlacement | null,
  departmentName: string
): Promise<ResolvedPlacement | null> {
  if (input.companyId === undefined && input.businessUnitId === undefined) return null;

  const currentEffectiveCompanyId = current ? await getEffectiveCompanyId(current) : null;

  if (input.companyId !== undefined) {
    const company = await prisma.company.findUnique({ where: { id: input.companyId }, select: { id: true } });
    if (!company) throw new DepartmentPlacementError(400, "company_not_found", "The selected company does not exist.", "companyId");
  }

  let businessUnitId: string | null;
  let effectiveCompanyId: string | null;

  if (input.businessUnitId) {
    const bu = await prisma.businessUnit.findUnique({ where: { id: input.businessUnitId }, select: { id: true, companyId: true } });
    if (!bu) throw new DepartmentPlacementError(400, "business_unit_not_found", "The selected business unit does not exist.", "businessUnitId");
    if (input.companyId !== undefined && bu.companyId !== input.companyId) {
      throw new DepartmentPlacementError(400, "business_unit_company_mismatch", "The selected business unit does not belong to the selected company.", "businessUnitId");
    }
    businessUnitId = bu.id;
    effectiveCompanyId = bu.companyId;
  } else {
    effectiveCompanyId = input.companyId ?? currentEffectiveCompanyId;
    if (input.businessUnitId === null) {
      businessUnitId = null;
    } else {
      // Company submitted, Business Unit not: keep the current one only if compatible.
      const keep = current?.businessUnitId && (await getEffectiveCompanyId({ businessUnitId: current.businessUnitId, companyId: null })) === effectiveCompanyId;
      businessUnitId = keep ? current!.businessUnitId : null;
    }
    if (!businessUnitId && !effectiveCompanyId) {
      if (currentEffectiveCompanyId) {
        throw new DepartmentPlacementError(400, "company_required", "A department that belongs to a company can't be left without one — choose a company.", "companyId");
      }
      // A department that never had a company and gets none: nothing to place.
      return { businessUnitId: null, companyId: null, effectiveCompanyId: null, companyChanged: false };
    }
  }

  const companyChanged = !!current && effectiveCompanyId !== currentEffectiveCompanyId;
  const nextCompanyId = businessUnitId ? null : effectiveCompanyId;
  const placementChanged = !!current && (businessUnitId !== current.businessUnitId || nextCompanyId !== current.companyId);

  if (placementChanged && current!.importSource === OrganizationNodeSource.SQLGENERAL) {
    const approvedMappings = await prisma.sqlGeneralDepartmentMapping.count({ where: { departmentId: current!.id } });
    if (approvedMappings === 0) {
      throw new DepartmentPlacementError(
        409,
        "sync_managed_department",
        "This department is managed by SQLGeneral Organization Sync and has no approved SQLGeneral Department mapping, so the sync finds it by company and name. Moving it to another company or into a business unit would make the next sync re-create it under its current company and move its synced users there. Approve a SQLGeneral Department mapping for it first (POST /api/admin/sqlgeneral-user-sync/department-mapping), then move it.",
        "companyId"
      );
    }
    if (businessUnitId) {
      throw new DepartmentPlacementError(
        409,
        "sync_managed_department_business_unit",
        "This department is managed by SQLGeneral Organization Sync, which requires its departments to sit directly under a company. Placing it in a business unit would make the sync refuse its users. Choose a company without a business unit.",
        "businessUnitId"
      );
    }
  }

  const companyId = nextCompanyId;
  if (companyId) {
    const normalizedName = normalizeDepartmentName(departmentName);
    const clash = await prisma.department.findFirst({
      where: { companyId, normalizedName, ...(current ? { NOT: { id: current.id } } : {}) },
      select: { id: true },
    });
    if (clash) {
      throw new DepartmentPlacementError(409, "department_name_conflict", "The selected company already has a department with this name directly under it. Rename one of them or choose a business unit.", "companyId");
    }
  }

  return { businessUnitId, companyId, effectiveCompanyId, companyChanged };
}
