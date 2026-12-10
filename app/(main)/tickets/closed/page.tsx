import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildTicketListWhere, getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { getActiveWorkspace } from "@/lib/services/workspace-service";
import { NoWorkspaceState } from "@/components/workspace/workspace-gate";
import { TicketTable } from "@/components/tickets/ticket-table";
import { TicketFilters } from "@/components/tickets/ticket-filters";
import { TicketListLiveRefresh } from "@/components/tickets/ticket-list-live-refresh";
import { redirect } from "next/navigation";
import { ArchiveX } from "lucide-react";
import {
  getTicketFilterOptions,
  splitFilterParam,
  reconcileTicketFilterParam,
  getVisibleTicketAssignees,
} from "@/lib/services/ticket-filter-options-service";
import { parsePageParam, parsePageSizeParam, computePagination, isOutOfRange } from "@/lib/pagination";
import { resolveListSort } from "@/lib/list-sort";
import { TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY } from "@/lib/services/ticket-list-sort";
import { CLOSED_TICKETS_POPULATION } from "@/lib/services/ticket-status-groups";

/** Same purpose as app/(main)/tickets/page.tsx's own helper — see there for the full rationale. */
function buildClosedTicketsUrlWithCorrections(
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
  return `/tickets/closed?${merged.toString()}`;
}

/** Preserves every param except `page` — used for the out-of-range canonical redirect, same pattern as app/(main)/projects/page.tsx. */
function buildCanonicalUrl(params: SearchParams, page: number): string {
  const canonical = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page") continue;
    if (typeof value === "string" && value) canonical.set(key, value);
  }
  canonical.set("page", String(page));
  return `/tickets/closed?${canonical.toString()}`;
}

interface SearchParams {
  page?: string;
  pageSize?: string;
  search?: string;
  statusId?: string;
  priorityId?: string;
  categoryId?: string;
  departmentId?: string;
  subDepartmentId?: string;
  assignedAgentId?: string;
  /** Same "Only unassigned" special option app/(main)/tickets/page.tsx already supports — see the `assignedAgentId`/`unassigned` condition below. */
  unassigned?: string;
  /** Whitelisted against TICKET_SORT_KEYS — see lib/list-sort.ts and lib/services/ticket-list-sort.ts. */
  sortBy?: string;
  sortOrder?: string;
}

export default async function ClosedTicketsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  // Same union sidebar's "Closed Tickets" link uses (navFlags.canViewClosedTickets)
  // — department-scoped OR global ticket.closed.view. Previously hardcoded
  // to isAdmin(role) — ADMIN was (and by default still is, via the seed
  // migration's default grant) the only role with this permission, but it
  // is now a real, independently grantable key rather than a role check;
  // buildTicketListWhere below already scopes the actual list correctly
  // for any non-ADMIN grantee (own-view/full-view split), so opening this
  // up needed no other change.
  const closedNavFlags = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  if (!closedNavFlags.canViewClosedTickets) redirect("/dashboard");

  const params = await searchParams;
  const requestedPage = parsePageParam(params.page);
  const pageSize = parsePageSizeParam(params.pageSize);
  const skip = (requestedPage - 1) * pageSize;

  // Whitelist-only, URL-driven sort — see app/(main)/tickets/page.tsx's
  // identical comment.
  const orderBy = resolveListSort(TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY, params.sortBy, params.sortOrder).orderBy;

  // Same precedence rule as app/(main)/tickets/page.tsx (see its own doc
  // comment for the full history): an explicit ?departmentId= wins
  // outright; absent one, the list now follows the active Workspace;
  // "All Workspaces" (canViewAllDepartments roles only) explicitly expands
  // to the full accessible union.
  const activeWorkspace = await getActiveWorkspace(session.user.id, session.user.role);
  const effectiveDepartmentId = params.departmentId ?? (activeWorkspace.isAllSelected ? undefined : activeWorkspace.departmentId);

  if (activeWorkspace.departments.length === 0) {
    return <NoWorkspaceState />;
  }

  const scope = await buildTicketListWhere(session.user.id, session.user.role, effectiveDepartmentId);
  if ("denied" in scope) redirect("/dashboard");

  // Same workspace-scoped options + reconciliation pattern as
  // app/(main)/tickets/page.tsx — this list's Status options are further
  // narrowed to isClosed:true statuses only, matching what this page shows.
  const filterOptions = await getTicketFilterOptions(effectiveDepartmentId, session.user.id, session.user.role, {
    // The system-managed Merged status is not offered here: merged
    // children are not part of this page's population (see below).
    statusWhere: { isClosed: true, systemKey: null },
  });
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
    redirect(buildClosedTicketsUrlWithCorrections(params, corrections));
  }

  // Base filter: all tickets with a closed status OR with a cancel reason,
  // excluding merged children — the identical population the Dashboard's
  // Closed KPI counts (CLOSED_TICKETS_POPULATION). Merged children stay
  // reachable via All Tickets → All statuses + the Merged status filter, My
  // Tickets and their own detail/history pages.
  const andConditions: any[] = [scope, CLOSED_TICKETS_POPULATION];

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
  if (params.statusId) andConditions.push({ statusId: { in: splitFilterParam(params.statusId) } });
  if (params.priorityId) andConditions.push({ priorityId: { in: splitFilterParam(params.priorityId) } });
  if (params.categoryId) andConditions.push({ categoryId: { in: splitFilterParam(params.categoryId) } });

  // Snapshot BEFORE assignedAgentId/unassigned — see getVisibleTicketAssignees's
  // own doc comment for why the option list must never be derived from a
  // where-clause that already narrows to the currently selected assignee.
  const assigneeOptionsWhere = { AND: [...andConditions] };

  // Same "Only unassigned" precedence as app/(main)/tickets/page.tsx: the
  // toggle and the dropdown are mutually exclusive in the UI (selecting one
  // clears the other's param), but if both were somehow present in the URL,
  // "unassigned" wins rather than silently ANDing into an impossible
  // (assignedAgentId = both null and some id) condition.
  if (params.unassigned === "true") {
    andConditions.push({ assignedAgentId: null });
  } else if (params.assignedAgentId) {
    andConditions.push({ assignedAgentId: params.assignedAgentId });
  }

  const where: any = { AND: andConditions };

  const [tickets, total, departments, agents] = await Promise.all([
    prisma.ticket.findMany({
      where,
      skip,
      take: pageSize,
      orderBy,
      include: {
        requester: { select: { id: true, name: true, email: true, image: true } },
        assignedAgent: { select: { id: true, name: true, email: true, image: true } },
        status: { select: { id: true, name: true, color: true } },
        priority: { select: { id: true, name: true, color: true, level: true } },
        category: { select: { id: true, name: true, color: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, title: true } },
        _count: { select: { messages: true, attachments: true } },
      },
    }),
    prisma.ticket.count({ where }),
    prisma.department.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    getVisibleTicketAssignees(assigneeOptionsWhere),
  ]);

  const pagination = computePagination(total, requestedPage, pageSize);
  if (isOutOfRange(requestedPage, pagination)) {
    redirect(buildCanonicalUrl(params, pagination.page));
  }

  return (
    <div className="space-y-6">
      <TicketListLiveRefresh />
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-muted">
          <ArchiveX className="h-5 w-5 text-muted-foreground" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Closed Tickets</h1>
          <p className="text-muted-foreground mt-0.5">
            All resolved, closed, and cancelled tickets
          </p>
        </div>
      </div>

      <TicketFilters
        options={{ ...filterOptions, departments, agents }}
        showAssigneeFilter
      />

      <TicketTable
        tickets={tickets as any}
        pagination={pagination}
        showRequester={true}
      />
    </div>
  );
}
