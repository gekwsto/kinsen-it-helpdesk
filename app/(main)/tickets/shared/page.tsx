import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import {
  buildSharedTicketsWhere,
  getNavVisibilityFlags,
  getSharedTicketDepartmentIds,
} from "@/lib/services/department-scope-service";
import { TicketTable } from "@/components/tickets/ticket-table";
import { TicketFilters } from "@/components/tickets/ticket-filters";
import { TicketListLiveRefresh } from "@/components/tickets/ticket-list-live-refresh";
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { Plus, Ticket } from "lucide-react";
import { redirect } from "next/navigation";
import {
  getTicketFilterOptionsForDepartments,
  splitFilterParam,
  getVisibleTicketAssignees,
} from "@/lib/services/ticket-filter-options-service";
import { parsePageParam, parsePageSizeParam, computePagination, isOutOfRange } from "@/lib/pagination";
import { resolveListSort } from "@/lib/list-sort";
import { TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY } from "@/lib/services/ticket-list-sort";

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
  unassigned?: string;
  source?: string;
  createdAfter?: string;
  createdBefore?: string;
  sortBy?: string;
  sortOrder?: string;
}

/** Filter params whose presence means "the user narrowed the list" (drives the empty-state wording). */
const NARROWING_PARAMS: (keyof SearchParams)[] = [
  "search", "statusId", "priorityId", "categoryId", "departmentId", "subDepartmentId",
  "assignedAgentId", "unassigned", "source", "createdAfter", "createdBefore",
];

/** Preserves every param except `page` — same pattern as the other ticket-list pages. */
function buildCanonicalUrl(params: SearchParams, page: number): string {
  const canonical = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (key === "page") continue;
    if (typeof value === "string" && value) canonical.set(key, value);
  }
  canonical.set("page", String(page));
  return `/tickets/shared?${canonical.toString()}`;
}

/**
 * Shared Tickets — real Ticket rows explicitly shared (shareWithDepartment)
 * with one of the user's eligible departments, any status. The scope comes
 * ONLY from buildSharedTicketsWhere (active memberships in active
 * departments whose effective role grants ticket.view; independent of the
 * header's active workspace); every filter below only narrows it, and the
 * filter options, counts and pagination are all derived from the same scope.
 * Each listed ticket is one canViewTicket lets the user open — this page
 * grants no other right (edit/status/assign/reply/notes/share/merge/delete
 * stay governed by the ticket's own record-level rules).
 */
export default async function SharedTicketsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const userId = session.user.id;
  const role = session.user.role;
  const customRoleId = session.user.customRoleId;

  // Same flag that shows / hides the "Shared Tickets" sidebar entry (request-cached, shared with the layout),
  // so the menu item and this page always agree: effective ticket.view from the global role or any active membership.
  const [navFlags, canCreate] = await Promise.all([
    getNavVisibilityFlags(userId, role, customRoleId),
    hasPermission(role, "ticket.create", customRoleId),
  ]);
  const canView = navFlags.canViewTickets;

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

  const params = await searchParams;
  const requestedPage = parsePageParam(params.page);
  const pageSize = parsePageSizeParam(params.pageSize);
  const skip = (requestedPage - 1) * pageSize;
  const orderBy = resolveListSort(TICKET_SORT_KEYS, TICKET_DEFAULT_ORDER_BY, params.sortBy, params.sortOrder).orderBy;

  const [eligibleDepartmentIds, baseScope] = await Promise.all([
    getSharedTicketDepartmentIds(userId, role),
    buildSharedTicketsWhere(userId, role, params.departmentId),
  ]);
  // Status/category/sub-department options belong to each ticket's DESTINATION department, which (with
  // requester-department sharing) usually differs from the department it is shared with — so derive them
  // from the destination departments actually present in the authorized shared scope.
  const optionDepartmentIds = (
    await prisma.ticket.findMany({ where: { AND: [baseScope, { departmentId: { not: null } }] }, distinct: ["departmentId"], select: { departmentId: true } })
  ).map((t) => t.departmentId as string);

  const andConditions: any[] = [baseScope];
  if (params.search) {
    const numSearch = parseInt(params.search);
    andConditions.push({
      OR: [
        { title: { contains: params.search, mode: "insensitive" } },
        { description: { contains: params.search, mode: "insensitive" } },
        ...(!isNaN(numSearch) ? [{ ticketNumber: numSearch }] : []),
      ],
    });
  }
  if (params.subDepartmentId) andConditions.push({ subDepartmentId: params.subDepartmentId });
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
  // Snapshot before the assignee condition — the assignee options must not be narrowed by the current assignee selection.
  const assigneeOptionsWhere = { AND: [...andConditions] };
  if (params.unassigned === "true") {
    andConditions.push({ assignedAgentId: null });
  } else if (params.assignedAgentId) {
    andConditions.push({ assignedAgentId: params.assignedAgentId });
  }
  const where: any = { AND: andConditions };

  // Status filter: active statuses of the scope's departments, PLUS inactive status definitions that
  // in-scope shared tickets still reference (this list shows every status, so they must be filterable).
  // Read-only: no status definition is changed. Labelled "(inactive)"; grouped by name like the active ones.
  const inactiveReferencedStatuses = optionDepartmentIds.length
    ? prisma.ticketStatus.findMany({
        where: { departmentId: { in: optionDepartmentIds }, isActive: false, tickets: { some: baseScope } },
        orderBy: [{ order: "asc" }, { name: "asc" }],
        select: { id: true, name: true, color: true },
      })
    : Promise.resolve([] as { id: string; name: string; color: string }[]);

  const [tickets, total, filterOptions, departments, agents, inactiveStatuses] = await Promise.all([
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
    getTicketFilterOptionsForDepartments(optionDepartmentIds),
    eligibleDepartmentIds.length > 0
      ? prisma.department.findMany({ where: { id: { in: eligibleDepartmentIds } }, select: { id: true, name: true }, orderBy: { name: "asc" } })
      : Promise.resolve([] as { id: string; name: string }[]),
    getVisibleTicketAssignees(assigneeOptionsWhere),
    inactiveReferencedStatuses,
  ]);
  const inactiveByName = new Map<string, { ids: string[]; color: string }>();
  for (const st of inactiveStatuses) {
    const g = inactiveByName.get(st.name) ?? { ids: [], color: st.color };
    g.ids.push(st.id);
    inactiveByName.set(st.name, g);
  }
  const statusOptions = [
    ...filterOptions.statuses,
    ...Array.from(inactiveByName, ([name, g]) => ({ ids: g.ids, value: g.ids.join(","), name: `${name} (inactive)`, color: g.color })),
  ];

  const pagination = computePagination(total, requestedPage, pageSize);
  if (isOutOfRange(requestedPage, pagination)) {
    redirect(buildCanonicalUrl(params, pagination.page));
  }

  // Empty-state wording: "nothing shared yet" vs "your filters matched nothing".
  const isNarrowed = NARROWING_PARAMS.some((k) => !!params[k]);
  let emptyMessage = "No tickets have been shared with your departments yet.";
  if (total === 0 && isNarrowed) {
    const anyShared = await prisma.ticket.count({ where: await buildSharedTicketsWhere(userId, role) });
    if (anyShared > 0) emptyMessage = "No shared tickets match your filters.";
  }

  return (
    <div className="space-y-6">
      <TicketListLiveRefresh />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Shared Tickets</h1>
          <p className="text-muted-foreground mt-1">Tickets shared with your departments</p>
        </div>
        {canCreate && (
          <Button asChild>
            <Link href="/tickets/new">
              <Plus className="h-4 w-4 mr-2" />
              New Ticket
            </Link>
          </Button>
        )}
      </div>

      <TicketFilters options={{ ...filterOptions, statuses: statusOptions, departments, agents }} showAssigneeFilter />

      <TicketTable tickets={tickets as any} pagination={pagination} showRequester emptyMessage={emptyMessage} />
    </div>
  );
}
