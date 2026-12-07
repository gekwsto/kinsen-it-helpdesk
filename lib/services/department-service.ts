import { cache } from "react";
import { prisma } from "@/lib/prisma";
import type { Department } from "@prisma/client";
import type { DepartmentSummary, DepartmentWithCounts } from "@/types/department";
import { ensureStatusAndPriorityConfigForDepartment, ensureActivityProgressConfigForDepartment, ensureStarterPrioritiesForDepartment, ensureStarterStatusesForDepartment } from "@/lib/services/config-starter-data";
import { logDepartmentConfigHealth } from "@/lib/services/config-health";
import { normalizeDepartmentName } from "@/lib/services/organization-normalization";

// Slug of the department legacy (pre-Phase-1) rows fall back to for scoping
// purposes — never a raw literal id, so it stays correct if the bootstrap
// department's id ever differs across environments. Overridable so a
// deployment without an "it" department can point this at whatever their
// actual default is.
const DEFAULT_LEGACY_DEPARTMENT_SLUG = process.env.DEFAULT_DEPARTMENT_SLUG || "it";

// Pure data-access helpers for the Department entity. Callers are
// responsible for their own authorization (e.g. requireAdmin() for
// create/update/setActive) — this module has no permission checks baked in,
// matching the rest of this codebase's service-layer convention.

// Exported so other callers that need to derive the same slug a department
// would get (e.g. microsoft-department-autocreate-service.ts, checking for
// an existing department before creating a new one) use the identical
// algorithm rather than a second, potentially-diverging copy.
export function slugify(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Generates a unique slug for a department name, appending -2, -3, ... on collision. */
async function generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || "department";
  let candidate = base;
  let suffix = 2;
  // Bounded by the number of existing collisions — not a realistic infinite loop.
  while (
    await prisma.department.findFirst({
      where: { slug: candidate, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
      select: { id: true },
    })
  ) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export async function listDepartments(options?: { includeInactive?: boolean }): Promise<DepartmentWithCounts[]> {
  return prisma.department.findMany({
    where: options?.includeInactive ? undefined : { isActive: true },
    orderBy: { name: "asc" },
    include: {
      businessUnit: { select: { id: true, name: true } },
      _count: { select: { users: true, tickets: true } },
    },
  });
}

export async function getDepartmentById(id: string): Promise<Department | null> {
  return prisma.department.findUnique({ where: { id } });
}

export async function getDepartmentBySlug(slug: string): Promise<Department | null> {
  return prisma.department.findUnique({ where: { slug } });
}

export interface CreateDepartmentInput {
  name: string;
  description?: string | null;
  businessUnitId?: string | null;
  /**
   * Direct Company placement — used ONLY when there's no meaningful
   * BusinessUnit to nest under (always true for Microsoft Directory Sync,
   * see lib/services/organization-directory-sync-service.ts; never set
   * alongside businessUnitId in practice, though the schema doesn't hard-
   * enforce mutual exclusivity).
   */
  companyId?: string | null;
  /** Explicit slug override; auto-generated from `name` (collision-checked) if omitted. */
  slug?: string;
}

export async function createDepartment(input: CreateDepartmentInput): Promise<Department> {
  const slug = input.slug ? slugify(input.slug) : await generateUniqueSlug(input.name);
  // Department creation + its full starter configuration row set (terminal-
  // status, priority-order, activity progress, SLA priorities) are one
  // atomic operation — a department must never exist without them (see
  // lib/services/config-starter-data.ts): lib/status-terminal.ts,
  // lib/priority-config.ts, and lib/activities/activity-progress.ts's
  // resolvers all treat a missing row as a real gap, never a hardcoded-
  // default invitation.
  return prisma.$transaction(async (tx) => {
    const department = await tx.department.create({
      data: {
        name: input.name,
        normalizedName: normalizeDepartmentName(input.name),
        slug,
        description: input.description ?? null,
        businessUnitId: input.businessUnitId ?? null,
        companyId: input.companyId ?? null,
      },
    });
    await ensureStatusAndPriorityConfigForDepartment(tx, department.id);
    await ensureActivityProgressConfigForDepartment(tx, department.id);
    await ensureStarterPrioritiesForDepartment(tx, department.id);
    await ensureStarterStatusesForDepartment(tx, department.id);
    // Verifies the ensure-functions above actually left this brand-new
    // department fully configured before the transaction commits — logs
    // loudly (never silently) if not, so a regression here is caught
    // immediately rather than surfacing later as a runtime configuration
    // gap on some real activity/ticket.
    await logDepartmentConfigHealth(tx, department.id, "department creation");
    return department;
  });
}

export interface UpdateDepartmentInput {
  name?: string;
  description?: string | null;
  businessUnitId?: string | null;
  companyId?: string | null;
}

export async function updateDepartment(id: string, patch: UpdateDepartmentInput): Promise<Department> {
  return prisma.department.update({
    where: { id },
    data: {
      ...patch,
      // normalizedName is kept in lockstep with name on every rename — the
      // same rule Microsoft Directory Sync's own matching relies on (see
      // lib/services/organization-normalization.ts) — so a manual admin
      // rename can never leave it stale.
      ...(patch.name !== undefined ? { normalizedName: normalizeDepartmentName(patch.name) } : {}),
      // A department manually re-parented under a real BusinessUnit (the
      // existing admin "move to a different Business Unit" flow) is no
      // longer a direct-Company Microsoft-sync placement — clear companyId
      // so the two placement paths never both point somewhere at once (see
      // Department.companyId's schema comment).
      ...(patch.businessUnitId !== undefined && patch.businessUnitId !== null && patch.companyId === undefined ? { companyId: null } : {}),
    },
  });
}

export async function setDepartmentActive(id: string, isActive: boolean): Promise<Department> {
  return prisma.department.update({ where: { id }, data: { isActive } });
}

/**
 * Sets/clears a department's inbound-email routing address for the Pending
 * Tickets flow (see lib/services/pending-ticket-service.ts). Caller is
 * responsible for authorization (department.email.manage) and uniqueness
 * validation — this is a pure write, matching this module's convention.
 */
export async function setDepartmentInboundEmail(id: string, inboundEmail: string | null): Promise<Department> {
  return prisma.department.update({ where: { id }, data: { inboundEmail } });
}

export function toDepartmentSummary(department: DepartmentSummary): DepartmentSummary {
  return {
    id: department.id,
    name: department.name,
    slug: department.slug,
    description: department.description,
    isActive: department.isActive,
    businessUnitId: department.businessUnitId,
  };
}

/**
 * Resolves the id of the department that pre-Phase-1 rows (NULL
 * departmentId on Ticket/Project/ProjectActivity) are treated as belonging
 * to for scoping purposes, per the documented legacy-fallback rule — looked
 * up by slug, never a hardcoded id. Returns null if no such department
 * exists (e.g. a fresh environment without the bootstrap seed), in which
 * case legacy null rows are simply invisible to non-admins rather than
 * guessed at — a safe default, not a crash.
 * Request-deduplicated with React cache(), matching getPermissionsForRole.
 */
export const getDefaultLegacyDepartmentId = cache(async (): Promise<string | null> => {
  const department = await prisma.department.findUnique({
    where: { slug: DEFAULT_LEGACY_DEPARTMENT_SLUG },
    select: { id: true },
  });
  return department?.id ?? null;
});


export interface DepartmentPickerOption {
  id: string;
  name: string;
  /** The Department's Company (directly, or through its Business Unit); null when it has none. */
  companyName: string | null;
}

/**
 * Every ACTIVE Department in every Company, alphabetical, with its Company
 * name — independent of the caller's memberships, active Department or
 * permissions. For pickers whose choice grants nothing by itself (Project
 * Request "Team Concerned", a Project's "Implemented by" in Project Edit):
 * every write that uses the choice is re-validated server-side.
 */
export async function listActiveDepartmentPickerOptions(): Promise<DepartmentPickerOption[]> {
  const rows = await prisma.department.findMany({
    where: { isActive: true },
    select: { id: true, name: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } },
  });
  return rows
    .map((d) => ({ id: d.id, name: d.name, companyName: d.company?.name ?? d.businessUnit?.company?.name ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name, "el", { sensitivity: "base" }) || (a.companyName ?? "").localeCompare(b.companyName ?? "", "el", { sensitivity: "base" }));
}

/**
 * Project Request Team Concerned ids: every id must be an existing
 * Department; a NEWLY added one must be ACTIVE. Ids in `keepIds` (already on
 * the request) may stay even if their Department has since been deactivated
 * — a historical selection is never silently lost on an edit.
 */
export async function validateTeamConcernedDepartmentIds(ids: string[], keepIds: string[] = []): Promise<boolean> {
  const unique = Array.from(new Set(ids));
  if (unique.length === 0) return true;
  const rows = await prisma.department.findMany({ where: { id: { in: unique } }, select: { id: true, isActive: true } });
  if (rows.length !== unique.length) return false;
  const kept = new Set(keepIds);
  return rows.every((d) => d.isActive || kept.has(d.id));
}
