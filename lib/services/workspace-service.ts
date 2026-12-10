import { cookies } from "next/headers";
import { cache } from "react";
import { MembershipSource, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getUserDepartmentMemberships } from "@/lib/services/department-membership-service";
import { canViewAllDepartments } from "@/lib/permissions";
import { holdsGlobalScope } from "@/lib/services/global-scope-service";
import { MODULE_WORKSPACE_PERMISSION_KEYS } from "@/lib/workspace-module";
import { ALL_WORKSPACES_VALUE } from "@/types/department";
import type { ActiveWorkspaceContext, WorkspaceOption } from "@/types/department";

export { ALL_WORKSPACES_VALUE };

/** Cookie name the workspace switch endpoint (Phase 2B) writes to and this reads from. */
export const ACTIVE_WORKSPACE_COOKIE = "active_department_id";

/**
 * Hard cap on how many workspaces the switcher dropdown ever loads/renders
 * at once — both the initial (unfiltered) list AND each search result page.
 * Anything beyond this is reachable only through search, never a giant
 * unbounded list shipped to the client. See listAccessibleWorkspaces below.
 */
export const WORKSPACE_LIST_TAKE = 20;

/**
 * The accessible-workspace {id, name} list for the workspace switcher —
 * deliberately its own lightweight, TAKE-BOUNDED query, distinct from
 * listDepartments() (unbounded, used by the admin Departments management
 * page with full counts/relations) and getUserDepartmentMemberships()
 * (full membership rows, used for permission/role resolution). Used for
 * BOTH the switcher's initial (unfiltered) view and its search box — same
 * authorization rule as resolveActiveWorkspace below: a canViewAllDepartments
 * role (ADMIN/DIRECTOR) sees every active department company-wide; everyone
 * else sees only departments they hold an active membership in. The actual
 * `take`/`WHERE name ILIKE` filtering happens in the database — this never
 * fetches the full table and slices/filters in Node.
 */
export async function listAccessibleWorkspaces(
  userId: string,
  role: Role,
  options: { search?: string; take?: number; orgWideScope?: boolean } = {}
): Promise<WorkspaceOption[]> {
  const take = options.take ?? WORKSPACE_LIST_TAKE;
  const search = options.search?.trim();
  const nameFilter = search ? { name: { contains: search, mode: "insensitive" as const } } : {};

  // orgWideScope: the caller already established that this user holds an
  // organization-wide scope key for the module being browsed (see
  // getModuleWorkspace / getNavigationWorkspace). It lists Department names
  // only; every data query is still scoped by its own module's rules.
  if (canViewAllDepartments(role) || options.orgWideScope) {
    return prisma.department.findMany({
      where: { isActive: true, ...nameFilter },
      orderBy: { name: "asc" },
      take,
      select: { id: true, name: true },
    });
  }

  return prisma.department.findMany({
    where: { isActive: true, memberships: { some: { userId, isActive: true } }, ...nameFilter },
    orderBy: { name: "asc" },
    take,
    select: { id: true, name: true },
  });
}

/**
 * Whether `departmentId` is in the user's REAL, canonical accessible-
 * departments set — the SAME rule listAccessibleWorkspaces/
 * resolveActiveWorkspace already use (a global-scope role, i.e.
 * canViewAllDepartments, can access every ACTIVE department; everyone else
 * only an active DepartmentMembership's own department) — but without
 * listAccessibleWorkspaces' WORKSPACE_LIST_TAKE bound or resolveActiveWorkspace's
 * silent-fallback-to-something-else behavior. For validating ONE already-
 * known id a caller must not trust blindly (a client-submitted
 * `departmentId`, an active-workspace cookie value before it's used as a
 * default) — never for listing/display candidates, where
 * listAccessibleWorkspaces is still the right call. Added for the Project
 * Request Form's server-side department validation (see
 * lib/services/project-request-service.ts) so it can reuse this exact rule
 * instead of a second, narrower (and, as found, buggy) resolver of its own.
 */
/** A workspace choice with its Company — for the "Choose a department" panel (components/workspace/department-selection-panel.tsx). */
export interface WorkspaceChoice {
  id: string;
  name: string;
  companyId: string | null;
  companyName: string | null;
}

/**
 * The COMPLETE set of workspaces the caller may switch to, each with its
 * Company (direct, or through its Business Unit) — exactly the same
 * authorization rule as listAccessibleWorkspaces (every active department
 * for a canViewAllDepartments role / organization-wide module scope,
 * otherwise only the caller's own active memberships), just unbounded and
 * company-aware so the chooser can group, filter and search by company.
 * Identified by department id only — never by display name.
 */
export async function listAccessibleWorkspaceChoices(
  userId: string,
  role: Role,
  options: { orgWideScope?: boolean } = {}
): Promise<WorkspaceChoice[]> {
  const where =
    canViewAllDepartments(role) || options.orgWideScope
      ? { isActive: true }
      : { isActive: true, memberships: { some: { userId, isActive: true } } };
  const rows = await prisma.department.findMany({
    where,
    select: {
      id: true,
      name: true,
      company: { select: { id: true, name: true } },
      businessUnit: { select: { company: { select: { id: true, name: true } } } },
    },
  });
  return rows
    .map((d) => {
      const company = d.company ?? d.businessUnit?.company ?? null;
      return { id: d.id, name: d.name, companyId: company?.id ?? null, companyName: company?.name ?? null };
    })
    .sort((a, b) => (a.companyName ?? "\uffff").localeCompare(b.companyName ?? "\uffff", "el", { sensitivity: "base" }) || a.name.localeCompare(b.name, "el", { sensitivity: "base" }));
}

export async function isAccessibleDepartment(userId: string, role: Role, departmentId: string): Promise<boolean> {
  if (canViewAllDepartments(role)) {
    const dept = await prisma.department.findFirst({ where: { id: departmentId, isActive: true }, select: { id: true } });
    return !!dept;
  }
  const memberships = await getUserDepartmentMemberships(userId);
  return memberships.some((m) => m.departmentId === departmentId);
}

/**
 * Ensures the currently-active department is present in a (take-bounded)
 * workspace list, even when it wasn't among the first N by name — a real
 * requirement, not a nicety: without this, switching to a department that
 * happens to sort after the 20th alphabetically would make the switcher's
 * own trigger/checkmark unable to find it in `departments`, since it simply
 * wasn't in the list at all. Only ever does a SECOND query (one row, by
 * primary key) in the uncommon case it's missing — never fetches the full
 * table to check.
 */
async function ensureActiveWorkspaceIncluded(
  list: WorkspaceOption[],
  activeDepartmentId: string | null
): Promise<WorkspaceOption[]> {
  if (!activeDepartmentId || list.some((d) => d.id === activeDepartmentId)) return list;
  const active = await prisma.department.findUnique({
    where: { id: activeDepartmentId },
    select: { id: true, name: true },
  });
  return active ? [active, ...list] : list;
}

/**
 * Resolves which department a user is currently "in," given an optional
 * requested department id (e.g. from a cookie — reading/validating the
 * cookie itself is Phase 2's job when this is wired into a layout/route;
 * this function only does the resolution logic so it stays testable and
 * framework-agnostic).
 *
 * Resolution order: validated requested department > primary membership >
 * sole membership > null (null means "show the pending-setup state" if
 * `departments` is empty, or "show the workspace selector" if it has more
 * than one entry with none implicitly chosen).
 *
 * System Admins (global Role.ADMIN) bypass membership entirely and can
 * resolve to any active department, mirroring how hasPermission() already
 * special-cases ADMIN — see lib/permissions.ts.
 */
export async function resolveActiveWorkspace(
  userId: string,
  role: Role,
  requestedDepartmentId?: string | null,
  options: { orgWideScope?: boolean } = {}
): Promise<ActiveWorkspaceContext> {
  const isSystemAdmin = role === Role.ADMIN;
  const viewsAllDepartments = canViewAllDepartments(role);

  // Organization-wide module scope (project.scope.all / activity.scope.all on
  // a GLOBAL custom role), for a user who is not a view-all role. Only
  // callers browsing that module pass it (getModuleWorkspace); Tickets,
  // Ticket configuration and the Ticket dashboard never do, so their
  // workspace stays membership-only. Any active Department, or "All", may be
  // selected; with nothing selected the user's own primary/sole membership
  // stays the default context, otherwise "All Departments".
  if (!viewsAllDepartments && options.orgWideScope) {
    const listAll = await listAccessibleWorkspaces(userId, role, { orgWideScope: true });
    if (requestedDepartmentId === ALL_WORKSPACES_VALUE) {
      return { departmentId: null, isSystemAdmin: false, canViewAllDepartments: true, isAllSelected: true, departments: listAll };
    }
    const requestedValid = requestedDepartmentId
      ? await prisma.department.findFirst({ where: { id: requestedDepartmentId, isActive: true }, select: { id: true } })
      : null;
    let defaultId: string | null = null;
    if (!requestedValid) {
      const memberships = await getUserDepartmentMemberships(userId);
      defaultId = memberships.find((m) => m.isPrimary)?.departmentId ?? (memberships.length === 1 ? memberships[0].departmentId : null);
    }
    const departmentId = requestedValid?.id ?? defaultId;
    return {
      departmentId,
      isSystemAdmin: false,
      canViewAllDepartments: true,
      isAllSelected: departmentId === null,
      departments: await ensureActiveWorkspaceIncluded(listAll, departmentId),
    };
  }

  if (viewsAllDepartments) {
    if (requestedDepartmentId === ALL_WORKSPACES_VALUE) {
      const departments = await listAccessibleWorkspaces(userId, role);
      return { departmentId: null, isSystemAdmin, canViewAllDepartments: true, isAllSelected: true, departments };
    }

    // Validated by a targeted single-row lookup — NEVER by searching the
    // (now take-bounded) display list below, which would otherwise
    // incorrectly discard a valid, already-selected department just
    // because it doesn't happen to sort into the first WORKSPACE_LIST_TAKE
    // by name (see WORKSPACE_LIST_TAKE's own doc comment on this file for
    // the full "preserve the currently selected workspace" requirement).
    const requestedValid = requestedDepartmentId
      ? await prisma.department.findFirst({ where: { id: requestedDepartmentId, isActive: true }, select: { id: true } })
      : null;

    // The initial (unfiltered) display list is already ordered by name
    // ascending and take-bounded — its first entry is exactly the same
    // "first active department by name" this used to compute from the full
    // list, so no separate query is needed for this fallback.
    const departments = await listAccessibleWorkspaces(userId, role);
    const resolvedDepartmentId = requestedValid?.id ?? departments[0]?.id ?? null;

    return {
      // No valid cookie yet defaults to the first active department (not
      // "All") — an explicit, confirmed choice, not an oversight: keeps
      // System Admin's existing behavior unchanged, "All Workspaces" stays a
      // deliberate selection rather than a surprising default.
      departmentId: resolvedDepartmentId,
      isSystemAdmin,
      canViewAllDepartments: true,
      isAllSelected: false,
      departments: await ensureActiveWorkspaceIncluded(departments, resolvedDepartmentId),
    };
  }

  const memberships = await getUserDepartmentMemberships(userId);
  const primary = memberships.find((m) => m.isPrimary);

  // Pending-access gate (REQUIRED, DO #2 — broadened to close a second,
  // related gap). Distinguishes two shapes that both look like "no primary
  // membership" but must be treated oppositely:
  //
  //   - PENDING first-time placement: every membership this user holds is
  //     purely AUTOMATIC (any non-MANUAL source — Microsoft mapping or a
  //     SQLGeneral SECONDARY grant), with no primary among them at all.
  //     No human admin has ever made an explicit access decision for this
  //     user — they are, by definition, still awaiting their first
  //     verified placement (SQLGeneral, or an explicit MANUAL admin edit).
  //     They must NOT gain access through EITHER the single-membership
  //     convenience fallback below OR the "2+ memberships, ambiguous ->
  //     full union" fallback further down — both are real loopholes a
  //     purely-automatic membership set could otherwise ride through,
  //     regardless of how many such memberships happen to exist. This is
  //     deliberately independent of isSqlGeneralPrimaryPlacementEnabled():
  //     while the rollout gate is off, Microsoft still places a real
  //     primary on every trusted login (see microsoft-department-sync-
  //     service.ts), so this condition only becomes reachable once SQLGeneral
  //     is live and a user hasn't been resolved yet — exactly the window
  //     this gate exists to protect.
  //   - LEGITIMATE secondary-only access: at least one membership is
  //     MANUAL-sourced — a human admin deliberately granted this user
  //     access independent of primary placement (e.g. the pre-existing
  //     "member of A, B, C, no primary" shape — see
  //     test-ticket-list-department-scope-regression.ts's noPrimaryUser).
  //     This is untouched by this gate and keeps falling through to the
  //     existing fallbacks exactly as before — "preserve previously
  //     authorized secondary-only behavior."
  const hasAnyManualMembership = memberships.some((m) => m.source === MembershipSource.MANUAL);
  if (!primary && memberships.length > 0 && !hasAnyManualMembership) {
    return { departmentId: null, isSystemAdmin: false, canViewAllDepartments: false, isAllSelected: false, departments: [] };
  }

  const requestedValid = requestedDepartmentId
    ? memberships.find((m) => m.departmentId === requestedDepartmentId)
    : undefined;

  let departmentId: string | null = null;
  if (requestedValid) {
    departmentId = requestedValid.departmentId;
  } else if (primary) {
    departmentId = primary.departmentId;
  } else if (memberships.length === 1) {
    departmentId = memberships[0].departmentId;
  }

  // Take-bounded display list, same as the canViewAllDepartments branch
  // above — in practice a regular member's own membership count is always
  // well under WORKSPACE_LIST_TAKE, so this is a safety cap that's never
  // actually reached, not a behavior change; the switcher's search box
  // (also scoped to this user's own memberships, see listAccessibleWorkspaces)
  // is what reaches the rest in the rare case it is.
  const departments = await ensureActiveWorkspaceIncluded(await listAccessibleWorkspaces(userId, role), departmentId);

  return { departmentId, isSystemAdmin: false, canViewAllDepartments: false, isAllSelected: false, departments };
}

/**
 * Phase 2B: reads the active-workspace cookie and resolves it the same way
 * an explicitly-passed department id already was — an invalid/stale cookie
 * (department no longer accessible, since revoked, etc.) is simply not
 * matched by resolveActiveWorkspace's own lookup and falls through to the
 * primary/sole-membership fallback, so there's nothing extra to validate or
 * clean up here. Callers (Server Components, Route Handlers) can call this
 * directly; Client Components consume the result via ActiveWorkspaceProvider
 * (components/workspace/active-workspace-provider.tsx), hydrated from a
 * single server-side call to this function in app/(main)/layout.tsx.
 */
// Wrapped in React's `cache()` for request-level deduplication: every
// listing page under app/(main)/ (dashboard, tickets, projects, activities,
// pending, closed) independently calls this again with the SAME (userId,
// role) the layout already resolved, since each Server Component only ever
// sees its own props, never the layout's local variables — without this,
// every navigation paid for the department/membership query twice (once in
// the layout, once in the page) in the exact same render pass. `cache()`
// only memoizes for the lifetime of one request/render — never across
// requests or users — so this is a pure duplicate-work removal, not a
// persistence mechanism.
export const getActiveWorkspace = cache(async (userId: string, role: Role): Promise<ActiveWorkspaceContext> => {
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value ?? null;
  return resolveActiveWorkspace(userId, role, cookieValue);
});

/**
 * getActiveWorkspace for a page/endpoint that browses ONE module, identified
 * by its gating permission (project.view, activity.view, project.create,
 * resourcePlanning.view, …). Identical to getActiveWorkspace unless the user
 * holds organization-wide scope for that key (holdsGlobalScope), in which
 * case every Department and "All Departments" resolve without membership.
 * The module's own list/record rules still scope every query.
 */
export const getModuleWorkspace = cache(async (userId: string, role: Role, permissionKey: string): Promise<ActiveWorkspaceContext> => {
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value ?? null;
  const orgWideScope = !canViewAllDepartments(role) && (await holdsGlobalScope(userId, role, permissionKey));
  return resolveActiveWorkspace(userId, role, cookieValue, { orgWideScope });
});

/**
 * Both workspace contexts the shared header switcher may need, so it can show
 * the workspace the CURRENT page really uses (lib/workspace-module.ts maps
 * the path to its module key):
 *  - `membership`: what Ticket and other membership pages resolve
 *    (getActiveWorkspace);
 *  - `orgWide`: for a non-view-all user holding organization-wide scope for
 *    at least one module key, the every-Department context those module
 *    pages resolve (getModuleWorkspace), plus exactly which keys it applies
 *    to. Null otherwise.
 * One cookie backs both: a non-member selection made on a Project page is
 * kept for Project pages, while Ticket pages show (and use) the membership
 * workspace instead of pretending to be in it.
 */
export const getHeaderWorkspaces = cache(async (
  userId: string,
  role: Role
): Promise<{ membership: ActiveWorkspaceContext; orgWide: { context: ActiveWorkspaceContext; permissionKeys: string[] } | null }> => {
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(ACTIVE_WORKSPACE_COOKIE)?.value ?? null;
  const membership = await resolveActiveWorkspace(userId, role, cookieValue);
  if (canViewAllDepartments(role)) return { membership, orgWide: null };
  const held = await Promise.all(MODULE_WORKSPACE_PERMISSION_KEYS.map(async (key) => ((await holdsGlobalScope(userId, role, key)) ? key : null)));
  const permissionKeys = held.filter((k): k is (typeof MODULE_WORKSPACE_PERMISSION_KEYS)[number] => k !== null);
  if (permissionKeys.length === 0) return { membership, orgWide: null };
  const context = await resolveActiveWorkspace(userId, role, cookieValue, { orgWideScope: true });
  return { membership, orgWide: { context, permissionKeys } };
});
