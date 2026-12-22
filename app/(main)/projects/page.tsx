import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getCreatableDepartmentOptions, getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { NoWorkspaceState } from "@/components/workspace/workspace-gate";
import { ViewToggle } from "@/components/ui/view-toggle";
import { ProjectList } from "@/components/projects/project-list";
import { ProjectFilters } from "@/components/projects/project-filters";
import { canonicalQuery } from "@/lib/canonical-query";
import { listProjectStatusDefinitions } from "@/lib/services/project-status-service";
import { ProjectPaginationBar } from "@/components/projects/project-pagination-bar";
import { ProjectListLiveRefresh } from "@/components/projects/project-list-live-refresh";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Plus, FolderKanban } from "lucide-react";
import { getProjectTerminalConfigsForDepartments, resolveProjectTerminal } from "@/lib/status-terminal";
import { isProjectOverdue } from "@/lib/overdue";
import {
  buildProjectListQuery,
  getProjectOwnerOptions,
  getProjectMemberOptions,
  getProjectRequesterOptions,
  type ProjectListFilterParams,
} from "@/lib/services/project-query-service";
import { parsePageParam, parsePageSizeParam, computePagination, isOutOfRange } from "@/lib/pagination";
import { ExportProjectsButton } from "@/components/projects/export-projects-button";
import { getFacilitiesServicesDepartmentId, formatFacilitiesQuarterLabel } from "@/lib/services/project-facilities-service";
import { getFacilitiesImportanceGroupCounts, computeFacilitiesScorePercent } from "@/lib/services/project-scoring-service";
import { getImportanceScoreFraction, formatScorePercent } from "@/lib/project-scoring-shared";
import { getViewableActivityWhere } from "@/lib/services/project-activity-visibility-service";
import { getEffectivePmVisibility, hasAnyProjectVisibility, withGrantedDepartmentOptions } from "@/lib/services/pm-visibility-service";

// Pagination/view-only params — every FILTER/sort param (search, status,
// origin, date ranges, etc.) comes from ProjectListFilterParams, the SAME
// shape lib/services/project-query-service.ts's buildProjectListQuery
// accepts and the Excel export route (app/api/projects/export/route.ts)
// re-reads from its own request — never duplicated here.
interface SearchParams extends ProjectListFilterParams {
  page?: string;
  pageSize?: string;
  view?: string;
  departmentId?: string;
}

function buildCanonicalUrl(params: SearchParams, page: number): string {
  const canonical = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page") continue;
    if (typeof value === "string" && value) canonical.set(key, value);
  }
  canonical.set("page", String(page));
  return `/projects?${canonical.toString()}`;
}

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const params = await searchParams;

  // Same union canFlags.canViewProjects computes for the sidebar
  // (cache()-wrapped, so this reuses app/(main)/layout.tsx's already-computed
  // result within the same render) — a raw hasPermission(...) call only sees
  // GLOBAL grants and would wrongly deny a user whose project.view comes
  // solely from a department built-in/custom role.
  const projectsNavFlags = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  // canViewProjectLists = canViewProjects OR personal record-level access
  // (Audience / Responsible People / request-origin Owner): such a user needs
  // no Department membership to reach the list; buildProjectListQuery below
  // still decides every row.
  const canView = projectsNavFlags.canViewProjectLists;
  if (!canView) {
    redirect("/dashboard");
  }
  // Never derived from canView above — VIEW does not imply CREATE. This
  // page's own "New Project" button (below) previously had NO gate at all,
  // rendering unconditionally for any user who could reach this page —
  // the exact in-page counterpart of the sidebar's "New Project" bug.
  const canCreate = projectsNavFlags.canCreateProjects;

  // The header's active department is used ONLY for the "no department
  // access at all" state — it never scopes this list.
  const activeWorkspace = await getModuleWorkspace(session.user.id, session.user.role, "project.view");
  const pmVisibility = await getEffectivePmVisibility(session.user.id, session.user.role);
  // Not shown to a user whose access is personal record-level only — they
  // have Projects to list even without any Department.
  if (projectsNavFlags.canViewProjects && !activeWorkspace.departmentId && !activeWorkspace.isAllSelected && activeWorkspace.departments.length === 0 && !hasAnyProjectVisibility(pmVisibility)) {
    return <NoWorkspaceState />;
  }

  // Decoupled from the header's active department: without an explicit
  // ?departmentId= the list is the union of every Project the user may view
  // across ALL their authorized departments (buildProjectListWhere). An
  // explicit ?departmentId= is validated against real permission inside
  // buildProjectListQuery (never trusted as-is) — it can narrow results,
  // never widen access. The Excel export resolves it identically.
  const effectiveDepartmentId = params.departmentId || undefined;

  const query = await buildProjectListQuery(session.user.id, session.user.role, effectiveDepartmentId, params);
  if (query.denied) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <FolderKanban className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">Access denied</h1>
        <p className="text-muted-foreground text-sm max-w-sm">
          {query.reason === "no_project_access" ? "You don\u2019t have permission to view Projects." : <>You don&apos;t have access to that department.</>}
        </p>
      </div>
    );
  }
  const { where, orderBy, scope } = query;

  // "No projects yet" (empty state, nothing to filter) vs "No projects
  // match your filters" (data exists, current filters just exclude it all)
  // — andConditions itself now lives inside buildProjectListQuery, so the
  // distinction is re-derived here from the raw filter params instead.
  const hasActiveFilters = Object.entries(params).some(([key, value]) => {
    if (key === "page" || key === "pageSize" || key === "view" || key === "departmentId") return false;
    return typeof value === "string" && value.length > 0;
  });

  const requestedPage = parsePageParam(params.page);
  const pageSize = parsePageSizeParam(params.pageSize);

  // Only the two queries that must see an identical snapshot (rows + the
  // total they're paginated against) go inside $transaction, matching
  // app/(main)/admin/users/page.tsx's reference pattern. Department
  // summaries/users are independent filter-option data — fetched in
  // parallel, but NOT inside the array-form $transaction, which requires
  // every element to be a raw PrismaPromise (getAccessibleDepartmentSummaries
  // is a composed service call, not one, and would break at runtime there).
  // Activity counts include only Activities this viewer may see (project-activity-visibility-service).
  const viewableActivityWhere = await getViewableActivityWhere(session.user.id, session.user.role);
  const [[projects, totalCount], departments, owners, members, requesters, projectStatuses] = await Promise.all([
    prisma.$transaction([
      prisma.project.findMany({
        where,
        // id as a secondary sort key guarantees a fully deterministic order
        // even when two projects share the exact same primary sort value —
        // required for stable pagination (no row ever skipped or duplicated
        // across pages purely due to a value collision). orderBy is either
        // the canonical default (no/invalid ?sortBy=) or one whitelisted
        // column (PROJECT_SORT_KEYS in project-query-service.ts), always
        // with the same id tie-breaker — see lib/list-sort.ts.
        orderBy,
        skip: (requestedPage - 1) * pageSize,
        take: pageSize,
        include: {
          owner: { select: { id: true, name: true, image: true } },
          statusDefinition: { select: { id: true, label: true, color: true, isActive: true } },
          // Authoritative full Owner set (always contains `owner` above —
          // see Project.owners' own schema doc comment) and Audience — both
          // small, bounded relations (same cost profile as `members`
          // already selected below), added ONLY so the list preview can
          // show them without a second per-row fetch. Empty for every
          // manual Project.
          owners: { select: { id: true, name: true, image: true } },
          audience: { select: { id: true, name: true, image: true } },
          department: { select: { id: true, name: true } },
          implementationWorkspaces: { select: { departmentId: true, department: { select: { name: true, isActive: true, company: { select: { name: true } } } } }, orderBy: { department: { name: "asc" } } },
          members: { select: { id: true, name: true, image: true } },
          // Cheap nullable to-one relation — lets the list preview link
          // back to the originating Project Request without a second
          // fetch; null for every manual Project.
          // requester: the ACTUAL requester of the originating Request
          // (shown in the list's Requester column). Only the requester's
          // display fields — nothing else of the Request is read here.
          projectRequest: { select: { id: true, title: true, requester: { select: { id: true, name: true, image: true } } } },
          _count: { select: { activities: { where: viewableActivityWhere } } },
        },
      }),
      prisma.project.count({ where }),
    ]),
    // Department filter options (both "Department" and "Implemented by"):
    // only the departments where the user holds project.view through an
    // ACTIVE membership (every active department for Administrator/
    // Director), with Company names to disambiguate same-named ones.
    // Plus Departments covered by read-only visibility grants.
    getCreatableDepartmentOptions(session.user.id, session.user.role, "project.view").then((o) => withGrantedDepartmentOptions(o, session.user.id, session.user.role, "project")),
    // Owner/Member filter-dropdown options — built from the REAL Project.owner/
    // Project.members relations, scoped by the exact same authorized+department
    // `scope` the main list query above uses as its own base condition (never a
    // disconnected, hardcoded-role User query — see getProjectOwnerOptions'
    // own doc comment). Independent of `where` (which also carries status/
    // priority/date/etc. filters) so the option lists stay stable as those
    // OTHER filters change — only Department narrows them, per spec.
    getProjectOwnerOptions(scope),
    getProjectMemberOptions(scope),
    getProjectRequesterOptions(scope),
    listProjectStatusDefinitions(),
  ]);

  const pagination = computePagination(totalCount, requestedPage, pageSize);
  if (isOutOfRange(requestedPage, pagination)) {
    redirect(buildCanonicalUrl(params, pagination.page));
  }

  // Overdue is derived, never stored — resolved fresh against each project's
  // department's current terminal-status configuration (lib/status-terminal.ts),
  // bulk-loaded once for the current page's departments only (no N+1).
  const terminalConfigs = await getProjectTerminalConfigsForDepartments(
    projects.map((p) => p.departmentId).filter((id): id is string => !!id)
  );
  const now = new Date();
  // Facilities Services-only — id comparison, never a display-name match;
  // same rule as the Project Overview page and Gantt. Resolved ONCE, not
  // per row.
  const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
  // ONE grouped query for the whole page, never per-row — see
  // lib/services/project-scoring-service.ts's own doc comment. Skipped
  // entirely (stays {}) when no Project on this page is even in
  // Facilities, which computeFacilitiesScorePercent already treats as
  // "Not set" for every row either way, so no extra conditional is needed.
  const facilitiesImportanceGroupCounts = await getFacilitiesImportanceGroupCounts();
  // Project.budget/estimatedCost/actualCost no longer exist as DB columns
  // at all (removed — see
  // prisma/migrations/20261005090000_remove_project_budget_and_cost_columns);
  // the Decimal-crossing-the-RSC-boundary conversion this spread used to
  // need for them is gone along with the columns themselves.
  const projectsWithOverdue = projects.map((p) => {
    const isFacilitiesServicesWorkspace = !!facilitiesServicesDepartmentId && p.implementationWorkspaces.some((w) => w.departmentId === facilitiesServicesDepartmentId);
    return {
      ...p,
      overdue: isProjectOverdue(p.endDate, resolveProjectTerminal(terminalConfigs, p.departmentId, p.status), now),
      // startDate/endDate (already spread from `p` above) stay exactly the
      // derived boundary dates every sort/filter/overdue calculation
      // already reads — completely unchanged. These two are ADDITIONAL,
      // display-only labels ProjectList shows INSTEAD of the formatted
      // exact date, only for a Project currently in Facilities Services
      // with Quarter precision — never affecting what's sorted/filtered.
      facilitiesStartLabel: isFacilitiesServicesWorkspace ? formatFacilitiesQuarterLabel(p.facilitiesStartQuarter, p.facilitiesStartYear) : null,
      facilitiesEndLabel: isFacilitiesServicesWorkspace ? formatFacilitiesQuarterLabel(p.facilitiesEndQuarter, p.facilitiesEndYear) : null,
      // Project Scoring — pre-formatted here (pure, synchronous, against
      // the one already-fetched group-count map above), same "server
      // computes, client just renders a string" convention as the two
      // labels above.
      facilitiesProjectImportanceOverall: isFacilitiesServicesWorkspace ? p.facilitiesProjectImportanceOverall : null,
      facilitiesImportanceScoreLabel: isFacilitiesServicesWorkspace ? formatScorePercent(getImportanceScoreFraction(p.facilitiesProjectImportanceOverall)) : null,
      facilitiesProjectScore: isFacilitiesServicesWorkspace ? p.facilitiesProjectScore : null,
      facilitiesScoreLabel: isFacilitiesServicesWorkspace
        ? formatScorePercent(computeFacilitiesScorePercent(p.facilitiesProjectImportanceOverall, p.facilitiesProjectScore, facilitiesImportanceGroupCounts))
        : null,
    };
  });

  return (
    <div className="space-y-6">
      <ProjectListLiveRefresh />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Projects</h1>
          <p className="text-muted-foreground mt-1">
            Manage IT projects and initiatives
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ViewToggle defaultView="list" />
          <ExportProjectsButton />
          {canCreate && (
            <Button asChild>
              <Link href="/projects/new">
                <Plus className="h-4 w-4 mr-2" />
                New Project
              </Link>
            </Button>
          )}
        </div>
      </div>

      <ProjectFilters options={{ departments, owners, members, requesters, statuses: projectStatuses }} renderedQuery={canonicalQuery(params as Record<string, string | string[] | undefined>)} />

      {projects.length === 0 ? (
        <div className="text-center py-20">
          <FolderKanban className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
          <p className="text-muted-foreground">
            {totalCount === 0 && !hasActiveFilters ? "No projects yet." : "No projects match your filters."}
          </p>
          <Button asChild className="mt-4">
            <Link href="/projects/new">Create First Project</Link>
          </Button>
        </div>
      ) : (
        <>
          <ProjectList projects={projectsWithOverdue} defaultView="list" />
          <ProjectPaginationBar pagination={pagination} />
        </>
      )}
    </div>
  );
}
