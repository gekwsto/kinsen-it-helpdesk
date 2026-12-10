import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  buildTicketListWhere,
  hasAnyFullTicketView,
  getAccessibleDepartmentSummaries,
  getNavVisibilityFlags,
  canActOnEntity,
} from "@/lib/services/department-scope-service";
import { TicketKanbanBoard } from "@/components/tickets/ticket-kanban-board";
import { TicketViewToggle } from "@/components/tickets/ticket-view-toggle";
import { getActiveWorkspace } from "@/lib/services/workspace-service";
import { NoWorkspaceState } from "@/components/workspace/workspace-gate";
import { TicketTable } from "@/components/tickets/ticket-table";
import { TicketFilters } from "@/components/tickets/ticket-filters";
import { TicketListLiveRefresh } from "@/components/tickets/ticket-list-live-refresh";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { Plus, Ticket } from "lucide-react";
import { redirect } from "next/navigation";
import { parseTicketStatusGroup, buildTicketStatusGroupCondition } from "@/lib/services/ticket-status-groups";
import {
  getTicketFilterOptions,
  splitFilterParam,
  reconcileTicketFilterParam,
  getVisibleTicketAssignees,
} from "@/lib/services/ticket-filter-options-service";
import { parsePageParam, parsePageSizeParam, computePagination, isOutOfRange } from "@/lib/pagination";
import { resolveListSort } from "@/lib/list-sort";
import { TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY } from "@/lib/services/ticket-list-sort";
import { hasMergePermissionInDepartment, isOperationallyActive } from "@/lib/services/ticket-merge-service";

/**
 * Rebuilds the current URL with one or more statusId/priorityId/categoryId
 * values corrected (or removed, for `null`) — used only when a previously
 * selected filter no longer applies after the active workspace changed (see
 * reconcileTicketFilterParam). Preserves every other param (search, sort,
 * other compatible filters) and always resets to page 1, since the filtered
 * result set has genuinely changed.
 */
function buildTicketsUrlWithCorrections(
  params: SearchParams,
  corrections: Partial<Record<"statusId" | "priorityId" | "categoryId", string | null>>
): string {
  const merged = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page") continue;
    if (typeof value === "string" && value) merged.set(key, value);
  }
  for (const [key, value] of Object.entries(corrections)) {
    if (value) merged.set(key, value);
    else merged.delete(key);
  }
  merged.set("page", "1");
  return `/tickets?${merged.toString()}`;
}

/**
 * Preserves every param except `status` (dropped — its destination, /tickets/closed,
 * has its own scope and doesn't need it) and `page` (reset — a different page's
 * result set). Used only for the ?status=closed -> /tickets/closed redirect below.
 */
function buildClosedRedirectUrl(params: SearchParams): string {
  const merged = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page" || key === "status") continue;
    if (typeof value === "string" && value) merged.set(key, value);
  }
  const qs = merged.toString();
  return qs ? `/tickets/closed?${qs}` : "/tickets/closed";
}

/**
 * Canonical-page redirect target when the requested `?page=` is out of
 * range (e.g. a bookmarked page past the end, or the last row on the last
 * page was just deleted/reassigned out of scope) — preserves every other
 * param (including pageSize) exactly, same pattern as
 * app/(main)/projects/page.tsx's own buildCanonicalUrl.
 */
function buildCanonicalUrl(params: SearchParams, page: number): string {
  const canonical = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page") continue;
    if (typeof value === "string" && value) canonical.set(key, value);
  }
  canonical.set("page", String(page));
  return `/tickets?${canonical.toString()}`;
}

interface SearchParams {
  page?: string;
  pageSize?: string;
  search?: string;
  /**
   * Legacy/deep-link-only status GROUP — no longer user-selectable in the UI
   * (the old left-most "Open" dropdown was removed; see
   * components/tickets/ticket-filters.tsx). Three values still change
   * behavior here: "all" (the Dashboard's "Total Tickets" KPI card — lifts
   * the default non-closed scope so closed/cancelled-status tickets are
   * included too), "in_progress" (the Dashboard's "In Progress" KPI card —
   * ANDs in the same name-contains("Progress") condition the dashboard's own
   * count uses, via buildTicketStatusGroupCondition, and narrows the Status
   * dropdown's own option list to match — so the two can never silently
   * disagree the way a bare statusId would), and "closed" (the Dashboard's
   * "Closed Tickets" KPI card — redirects to the dedicated /tickets/closed
   * page, the actual canonical home for closed tickets). Any other value is
   * treated the same as absent: the implicit non-closed default. statusId
   * below is the real, precise, per-department filter and is unaffected by
   * this legacy param either way.
   */
  status?: string;
  statusId?: string;
  priorityId?: string;
  categoryId?: string;
  departmentId?: string;
  subDepartmentId?: string;
  assignedAgentId?: string;
  source?: string;
  createdAfter?: string;
  createdBefore?: string;
  /** Whitelisted against TICKET_SORT_KEYS — see lib/list-sort.ts and lib/services/ticket-list-sort.ts. */
  sortBy?: string;
  sortOrder?: string;
  unassigned?: string;
  myOnly?: string;
  /** "board" opts into the Kanban view; any other value (or absent) is the default table. Only coherent for a single selected department — see boardDisabled below. */
  view?: string;
}

/** Initial + "Load more" page size for each Kanban board column — see isBoardView's per-column query below. */
const BOARD_COLUMN_PAGE_SIZE = 30;

export default async function AllTicketsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const role = session.user.role;
  const customRoleId = session.user.customRoleId;

  // canView is the same union canFlags.canViewTickets computes for the
  // sidebar (cache()-wrapped — app/(main)/layout.tsx already computes it
  // once per render, so this call is free, not a second query) — a raw
  // hasPermission(...) call here would only see GLOBAL grants and wrongly
  // wall off a user whose ticket.view comes solely from a department
  // built-in/custom role, exactly the class of bug this mirrors for
  // Projects/Activities (see department-scope-service.ts's NavVisibilityFlags
  // doc comment).
  const navFlags = await getNavVisibilityFlags(session.user.id, role, customRoleId);
  const canView = navFlags.canViewTickets;
  // Same union sidebar's "Create Ticket" link uses — never derived from
  // canView above (VIEW does not imply CREATE).
  const canCreate = navFlags.canCreateTickets;

  if (!canView) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <Ticket className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">No access to tickets</h1>
        <p className="text-muted-foreground text-sm max-w-sm">
          You don&apos;t have permission to view tickets. Contact your administrator to request access.
        </p>
      </div>
    );
  }

  if (!(await hasAnyFullTicketView(session.user.id, role))) {
    redirect("/tickets/created-by-me");
  }

  const params = await searchParams;
  const requestedPage = parsePageParam(params.page);
  const pageSize = parsePageSizeParam(params.pageSize);
  const skip = (requestedPage - 1) * pageSize;

  // Whitelist-only, URL-driven sort — same helper Projects/Activities use.
  // An unknown/tampered sortBy or sortOrder can never reach Prisma; it just
  // falls back verbatim to TICKET_DEFAULT_ORDER_BY. `id` is always appended
  // as a secondary key by resolveListSort itself, guaranteeing fully
  // deterministic pagination even when many tickets share the exact same
  // primary sort value.
  const orderBy = resolveListSort(TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY, params.sortBy, params.sortOrder).orderBy;

  // The list's scope: an EXPLICIT ?departmentId= wins outright; absent one,
  // it defaults to the active Workspace — UNLESS "All Workspaces" is
  // selected (only reachable by a canViewAllDepartments role), which
  // explicitly expands to the full accessible union. Same precedence rule
  // as app/(main)/projects/page.tsx and app/(main)/activities/page.tsx —
  // one shared understanding of "workspace vs explicit filter vs All"
  // across every list page, confirmed with the user (see this task's own
  // audit) rather than re-derived independently here.
  //
  // A PRIOR version of this page never substituted the active workspace at
  // all (only an explicit ?departmentId= ever narrowed it), specifically to
  // avoid "All Tickets" silently meaning "my current workspace" for a user
  // who holds ticket.view.all (or multiple memberships) across several
  // departments. That guarantee still holds here: switching to "All
  // Workspaces" (or explicitly clearing the Department filter back to "All
  // Departments" — see ticket-filters.tsx) is always still a real, correct
  // full-union view — this change only makes the DEFAULT (no explicit
  // choice made yet) follow the active workspace, instead of always being
  // the union regardless of which workspace is active, matching how
  // Projects/Activities already behave and the product's own stated
  // expectation that switching workspace actually re-scopes this list.
  const activeWorkspace = await getActiveWorkspace(session.user.id, role);
  const effectiveDepartmentId = params.departmentId ?? (activeWorkspace.isAllSelected ? undefined : activeWorkspace.departmentId);

  if (activeWorkspace.departments.length === 0) {
    return <NoWorkspaceState />;
  }

  // Department-scoped visibility — validated against real membership, never
  // trusted from the URL. AND-ed alongside every other filter (not merged
  // into one object) so a search/status filter can never clobber the
  // scope's own OR clause (own-tickets-only vs full department view).
  // Kanban/board view — only coherent for a single selected department,
  // since TicketStatus (the board's own column set) is per-department (see
  // prisma/schema.prisma's TicketStatus @@unique([departmentId, name])).
  // "All Workspaces" (effectiveDepartmentId undefined) disables it; a stale
  // ?view=board URL from before switching to All Workspaces silently falls
  // back to the table below rather than erroring or redirect-looping.
  const view = params.view === "board" ? "board" : "table";
  const boardDisabled = !effectiveDepartmentId;
  const isBoardView = view === "board" && !boardDisabled;

  // Who may drag a card (department-level half only — the per-ticket
  // requester-owner bypass is evaluated client-side per card, since isOwner
  // varies per ticket and every ticket's requester.id is already fetched
  // below). Computed once here rather than once per ticket.
  const canChangeStatusBase = effectiveDepartmentId
    ? await canActOnEntity(session.user.id, role, effectiveDepartmentId, "ticket.changeStatus", false)
    : false;

  const scope = await buildTicketListWhere(session.user.id, role, effectiveDepartmentId);
  if ("denied" in scope) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <Ticket className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">Access denied</h1>
        <p className="text-muted-foreground text-sm max-w-sm">You don&apos;t have access to that department.</p>
      </div>
    );
  }

  // The legacy status-GROUP deep-link (see the SearchParams doc comment
  // above) — "closed" now belongs exclusively to the dedicated Closed
  // Tickets page. Redirecting here (rather than silently re-showing an
  // empty/wrong scope) is what actually eliminates the class of bug this
  // page had: two INDEPENDENTLY computed "which statuses are in scope"
  // answers (a coarse isClosed/name heuristic AND a precise statusId) that
  // could silently disagree and AND together into zero rows. There is now
  // exactly one scope decision on this page (isAllStatusesMode below), and
  // both the Status dropdown's own option list and the base Prisma
  // condition are derived from that SAME single value — never two
  // independently-drifting conditions that can contradict each other.
  if (parseTicketStatusGroup(params.status) === "closed") {
    redirect(buildClosedRedirectUrl(params));
  }
  // "all" (the Dashboard's "Total Tickets" KPI card) lifts the normal
  // non-closed default so closed/cancelled-status tickets are included too
  // — every other value (absent or "open") means the normal implicit
  // default scope. "in_progress" (the Dashboard's "In Progress" KPI card)
  // keeps the non-closed default AND additionally narrows to the same
  // name-contains("Progress") condition the dashboard's own count uses —
  // see isInProgressMode below.
  const statusGroup = parseTicketStatusGroup(params.status);
  const isAllStatusesMode = statusGroup === "all";
  const isInProgressMode = statusGroup === "in_progress";

  // Status/Priority/Category options for THIS workspace scope (or the
  // authorized union for "All Workspaces") — fetched once, reused both to
  // reconcile a possibly-now-invalid selected filter (below) and to render
  // the filter dropdowns further down, so switching workspaces never
  // requires a second round-trip to pick up the new option set. The Status
  // options are themselves scoped to isClosed:false (unless isAllStatusesMode
  // lifts that) — so whatever the user picks from the dropdown can NEVER
  // contradict the base scope condition below; the two are constructed from
  // the same source, not verified to agree after the fact.
  const filterOptions = await getTicketFilterOptions(
    effectiveDepartmentId,
    session.user.id,
    role,
    isAllStatusesMode
      ? {}
      : {
          statusWhere: isInProgressMode
            ? { isClosed: false, name: { contains: "Progress", mode: "insensitive" } }
            : { isClosed: false },
        }
  );

  // If the active workspace changed since statusId/priorityId/categoryId
  // were selected, a previously valid choice may no longer exist in this
  // scope. reconcileTicketFilterParam carries the selection over (by name)
  // if an equivalent option still exists, or reports null if it doesn't —
  // never leaving a stale/invalid id silently active. A one-time redirect
  // (not a client-side patch) keeps the URL itself the source of truth, so
  // Back/Forward and bookmarks stay correct.
  const [reconciledStatusId, reconciledPriorityId, reconciledCategoryId] = await Promise.all([
    reconcileTicketFilterParam("status", params.statusId, filterOptions.statuses),
    reconcileTicketFilterParam("priority", params.priorityId, filterOptions.priorities),
    reconcileTicketFilterParam("category", params.categoryId, filterOptions.categories),
  ]);
  const corrections: Partial<Record<"statusId" | "priorityId" | "categoryId", string | null>> = {};
  if (reconciledStatusId !== (params.statusId ?? null)) corrections.statusId = reconciledStatusId;
  if (reconciledPriorityId !== (params.priorityId ?? null)) corrections.priorityId = reconciledPriorityId;
  if (reconciledCategoryId !== (params.categoryId ?? null)) corrections.categoryId = reconciledCategoryId;
  if (Object.keys(corrections).length > 0) {
    redirect(buildTicketsUrlWithCorrections(params, corrections));
  }

  // Base filter: never-cancelled (unconditional, matching this page's
  // original behavior), plus the same non-closed default the Status
  // dropdown's own options are scoped to above — unless isAllStatusesMode
  // lifted it. Because both this condition and the dropdown's option list
  // are derived from the identical `isAllStatusesMode` value, a statusId the
  // user actually selected can never be outside this scope: it's always
  // implied compatible by construction, not just implied likely.
  //
  // "all" mode (the Dashboard's Total card) is the full authorized
  // population — closed, cancelled AND merged tickets included — so the
  // card's count and this list are the same set (owner decision). The
  // default active queue is unchanged: non-closed, never cancelled.
  const andConditions: any[] = [scope];
  if (!isAllStatusesMode) andConditions.push({ cancelReasonId: null }, { status: { isClosed: false } });
  if (isInProgressMode) andConditions.push(buildTicketStatusGroupCondition("in_progress"));

  if (params.myOnly === "true") {
    andConditions.push({ requesterId: session.user.id });
  }

  if (params.search) {
    const numSearch = parseInt(params.search);
    andConditions.push({
      OR: [
        { title: { contains: params.search, mode: "insensitive" } },
        { description: { contains: params.search, mode: "insensitive" } },
        { requester: { name: { contains: params.search, mode: "insensitive" } } },
        { requester: { email: { contains: params.search, mode: "insensitive" } } },
        ...(!isNaN(numSearch) ? [{ ticketNumber: numSearch }] : []),
      ],
    });
  }
  if (params.subDepartmentId) andConditions.push({ subDepartmentId: params.subDepartmentId });
  // statusId/priorityId/categoryId may carry several comma-joined real ids
  // when the selected option came from a grouped "All Workspaces" choice
  // (the same name configured in more than one authorized department) —
  // always a set of real FK ids, never a name-based match.
  if (params.statusId) andConditions.push({ statusId: { in: splitFilterParam(params.statusId) } });
  if (params.priorityId) andConditions.push({ priorityId: { in: splitFilterParam(params.priorityId) } });
  if (params.categoryId) andConditions.push({ categoryId: { in: splitFilterParam(params.categoryId) } });
  if (params.source) andConditions.push({ source: params.source });
  if (params.createdAfter || params.createdBefore) {
    andConditions.push({
      createdAt: {
        ...(params.createdAfter ? { gte: new Date(params.createdAfter) } : {}),
        ...(params.createdBefore ? { lte: new Date(params.createdBefore) } : {}),
      },
    });
  }

  // Snapshot (spread copy) of every condition EXCEPT assignedAgentId/
  // unassigned — the `Assigned to` dropdown's own OPTIONS must reflect who
  // is actually assigned among tickets this scope+filters combination can
  // see, never collapse to just whichever assignee happens to already be
  // selected (see getVisibleTicketAssignees's own doc comment).
  const assigneeOptionsWhere = { AND: [...andConditions] };

  if (params.unassigned === "true") {
    andConditions.push({ assignedAgentId: null });
  } else if (params.assignedAgentId) {
    andConditions.push({ assignedAgentId: params.assignedAgentId });
  }

  const where: any = { AND: andConditions };

  // Identical include for both views — the board needs exactly the same
  // fields the table already fetches, nothing new.
  const ticketInclude = {
    requester: { select: { id: true, name: true, email: true, image: true } },
    assignedAgent: { select: { id: true, name: true, email: true, image: true } },
    status: { select: { id: true, name: true, color: true, isClosed: true, systemKey: true } },
    priority: { select: { id: true, name: true, color: true, level: true } },
    category: { select: { id: true, name: true, color: true } },
    department: { select: { id: true, name: true } },
    project: { select: { id: true, title: true } },
    departmentChangedBy: { select: { id: true, name: true, email: true } },
    _count: { select: { messages: true, attachments: true } },
  } as const;

  let tickets: any[] = [];
  let total = 0;
  // Board view: one small page PER STATUS COLUMN (not one big unpaginated
  // fetch) — each column paginates independently via "Load more"
  // (/api/tickets?statusId=...&page=...), the same existing endpoint the
  // rest of the app's ticket search already uses. Reuses the identical
  // `andConditions` (scope, search, every other active filter) with one
  // extra AND per column: that column's own statusId — so an active Status
  // filter composes naturally (a column whose status doesn't match it is
  // just empty, not specially suppressed).
  let boardColumns: { statusId: string; tickets: any[]; total: number }[] = [];
  const [departments, agents] = await Promise.all([
    // Only departments the caller can actually filter to — never one that
    // would just 403 if picked.
    getAccessibleDepartmentSummaries(session.user.id, role, "ticket.view"),
    getVisibleTicketAssignees(assigneeOptionsWhere),
  ]);

  if (isBoardView) {
    boardColumns = await Promise.all(
      filterOptions.statuses.map(async (status) => {
        const statusId = status.ids[0];
        const colWhere = { AND: [...andConditions, { statusId }] };
        const [colTickets, colTotal] = await Promise.all([
          prisma.ticket.findMany({ where: colWhere, take: BOARD_COLUMN_PAGE_SIZE, orderBy, include: ticketInclude }),
          prisma.ticket.count({ where: colWhere }),
        ]);
        return { statusId, tickets: colTickets, total: colTotal };
      })
    );
  } else {
    [tickets, total] = await Promise.all([
      prisma.ticket.findMany({ where, skip, take: pageSize, orderBy, include: ticketInclude }),
      prisma.ticket.count({ where }),
    ]);
  }

  // Ticket Merge multi-select: computed per visible ticket, only when the
  // operator can merge in at least one listed department (otherwise the
  // selection UI is not rendered at all). Department capability = ticket.merge
  // (ADMIN/DIRECTOR exempt from the explicit grant) + ticket.changeStatus there —
  // the same rule the merge API re-checks with row locks.
  let mergeEligibility: Record<string, string | null> | undefined;
  if (!isBoardView && tickets.length > 0) {
    const actor = { userId: session.user.id, role, customRoleId };
    const deptIds = [...new Set(tickets.map((t) => t.departmentId).filter((d): d is string => !!d))];
    const allowedDepts = new Set<string>();
    for (const deptId of deptIds) {
      if ((await hasMergePermissionInDepartment(actor, deptId)) && (await canActOnEntity(session.user.id, role, deptId, "ticket.changeStatus", false))) {
        allowedDepts.add(deptId);
      }
    }
    if (allowedDepts.size > 0) {
      mergeEligibility = {};
      for (const t of tickets) {
        mergeEligibility[t.id] = !t.departmentId || !allowedDepts.has(t.departmentId)
          ? "You can't merge tickets in this department."
          : !isOperationallyActive(t)
            ? `${t.status.name} tickets can't be merged.`
            : null;
      }
    }
  }

  const pagination = computePagination(total, requestedPage, pageSize);
  // The requested page doesn't exist for this result set (a bookmarked/typed
  // page past the end, or the last row on the last page was just
  // deleted/reassigned out of scope) — canonicalize to the real last valid
  // page rather than rendering the empty skip, same pattern as
  // app/(main)/projects/page.tsx / app/(main)/admin/users/page.tsx. Doesn't
  // apply to the board (it doesn't paginate by page at all — a stale ?page=
  // left over from the table view is simply ignored there).
  if (!isBoardView && isOutOfRange(requestedPage, pagination)) {
    redirect(buildCanonicalUrl(params, pagination.page));
  }

  return (
    <div className="space-y-6">
      <TicketListLiveRefresh />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">All Tickets</h1>
          <p className="text-muted-foreground mt-1">Manage and view all support tickets</p>
        </div>
        <div className="flex items-center gap-2">
          <TicketViewToggle boardDisabled={boardDisabled} />
          {canCreate && (
            <Button asChild>
              <Link href="/tickets/new">
                <Plus className="h-4 w-4 mr-2" />
                New Ticket
              </Link>
            </Button>
          )}
        </div>
      </div>

      <TicketFilters
        options={{ ...filterOptions, departments, agents }}
        isAllTickets
        showAssigneeFilter
        currentUserId={session.user.id}
      />

      {isBoardView ? (
        <TicketKanbanBoard
          columns={boardColumns as any}
          statuses={filterOptions.statuses}
          departmentId={effectiveDepartmentId!}
          canChangeStatusBase={canChangeStatusBase}
          currentUserId={session.user.id}
          pageSize={BOARD_COLUMN_PAGE_SIZE}
        />
      ) : (
        <TicketTable
          tickets={tickets as any}
          pagination={pagination}
          showRequester
          mergeEligibility={mergeEligibility}
        />
      )}
    </div>
  );
}
