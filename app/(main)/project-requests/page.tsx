import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Plus } from "lucide-react";
import { parsePageParam, parsePageSizeParam, computePagination } from "@/lib/pagination";
import { resolveApprovalScope, buildAwaitingMyApprovalWhere, buildAwaitingMyIntermediateApprovalWhere, buildHistoryWhere } from "@/lib/services/project-request-service";
import { ProjectRequestTable } from "@/components/project-requests/project-request-table";
import { AdminHistoryFilters } from "@/components/project-requests/admin-history-filters";
import { isActiveGlobalAdmin, parseAdminHistoryFilters, buildAdminHistoryWhere, getAdminHistoryFilterOptions } from "@/lib/services/project-request-admin-service";
import { hasExplicitGlobalGrant, APPROVE_PERMISSION_KEY } from "@/lib/services/project-request-approver-eligibility-service";
import { Role } from "@prisma/client";
import { cn } from "@/lib/utils";
import type { Prisma } from "@prisma/client";

const TABS = [
  { key: "mine", label: "My Requests" },
  { key: "awaitingIntermediate", label: "Awaiting My Intermediate Approval" },
  { key: "awaiting", label: "Awaiting My Approval" },
  { key: "history", label: "History" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

function resolveTab(raw: string | undefined): TabKey {
  return TABS.some((t) => t.key === raw) ? (raw as TabKey) : "mine";
}

interface SearchParams {
  tab?: string;
  page?: string;
  pageSize?: string;
  // Administrator History filters (ignored for everyone else).
  companyId?: string;
  departmentId?: string;
  status?: string;
  requesterId?: string;
  approverId?: string;
}

export default async function ProjectRequestsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const params = await searchParams;
  const tab = resolveTab(params.tab);
  const requestedPage = parsePageParam(params.page);
  const pageSize = parsePageSizeParam(params.pageSize);
  const skip = (requestedPage - 1) * pageSize;

  // Every visibility rule below is derived from real, server-verified facts
  // (requesterId === me, effective projectRequest.approve for the request's
  // own department, or read-all scope — a view-all role or
  // projectRequest.scope.all (readsAllProjectRequests), History only,
  // see buildHistoryWhere) — never the active workspace. Approval queues and
  // row actions come from the approve scope alone.
  const scope = await resolveApprovalScope(session.user.id, session.user.role, session.user.customRoleId);
  // Global ADMIN — re-checked fresh from the database (role + isActive),
  // never the session snapshot alone. Only ADMIN gets the all-requests
  // History and the Manage entry point; every other user's tabs are
  // computed exactly as before.
  const isAdmin = await isActiveGlobalAdmin(session.user.id);
  const adminFilters = parseAdminHistoryFilters(params as Record<string, string | undefined>);
  const adminHistory = isAdmin && tab === "history";
  // ADMIN's ORDINARY final-approval entitlement (explicit global grant, or a
  // membership grant — scope.approveDepartmentIds comes from memberships, no
  // bypass). Without it, quick Approve/Reject is withheld: the decision must
  // be an audited Administrative Override from the request's page.
  const adminOrdinaryGlobalApprove = session.user.role === Role.ADMIN ? await hasExplicitGlobalGrant(session.user.role, session.user.customRoleId, APPROVE_PERMISSION_KEY) : true;

  let where: Prisma.ProjectRequestWhereInput;
  if (tab === "mine") {
    where = { requesterId: session.user.id };
  } else if (tab === "awaitingIntermediate") {
    where = buildAwaitingMyIntermediateApprovalWhere(session.user.id);
  } else if (tab === "awaiting") {
    where = buildAwaitingMyApprovalWhere(session.user.id, scope);
  } else if (adminHistory) {
    where = buildAdminHistoryWhere(adminFilters);
  } else {
    where = buildHistoryWhere(session.user.id, scope);
  }

  const [requests, total, filterOptions] = await Promise.all([
    prisma.projectRequest.findMany({
      where,
      skip,
      take: pageSize,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      include: {
        projectType: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        requester: { select: { id: true, name: true, email: true } },
        approver: { select: { id: true, name: true, email: true } },
        finalApprovalSkippedBy: { select: { id: true, name: true, email: true } },
        intermediateApprovers: {
          include: { approver: { select: { id: true, name: true, email: true } } },
          orderBy: { createdAt: "asc" },
        },
        project: { select: { id: true, title: true } },
        // The administrator who rejected by Administrative Override (if any) —
        // so the preview never shows such a rejection as "Not recorded".
        auditEvents: {
          where: { action: "INTERMEDIATE_OVERRIDE_REJECTED" },
          select: { createdAt: true, reason: true, actor: { select: { name: true, email: true } } },
          take: 1,
        },
      },
    }),
    prisma.projectRequest.count({ where }),
    adminHistory ? getAdminHistoryFilterOptions() : Promise.resolve(null),
  ]);

  const pagination = computePagination(total, requestedPage, pageSize);

  const tabHref = (key: TabKey) => `/project-requests?tab=${key}`;
  const pageHref = (page: number) => {
    const q = new URLSearchParams({ tab, page: String(page) });
    if (adminHistory) for (const [k, v] of Object.entries(adminFilters)) if (v) q.set(k, v);
    return `/project-requests?${q.toString()}`;
  };

  // Per-row canDecideNow from the SAME scope already resolved above for the
  // "awaiting"/"history" where-clauses — zero additional queries (no
  // per-row permission lookup, no N+1). A row is decidable now iff it's
  // still PENDING_APPROVAL AND this user's scope covers its department
  // (global grant -> every department; department-scoped grant -> only
  // those departments) — the exact same rule buildAwaitingMyApprovalWhere
  // already encodes, just evaluated per already-fetched row instead of in
  // SQL.
  // A department-less (HISTORICAL_IMPORT) row is never in a department-scoped approve scope.
  const inApproveScope = (departmentId: string | null) => departmentId !== null && scope.approveDepartmentIds.includes(departmentId);
  const rowsWithActions = requests.map((r) => ({
    ...r,
    canDecideNow:
      r.status === "PENDING_APPROVAL" &&
      (scope.hasGlobalApprove || inApproveScope(r.departmentId)) &&
      (session.user.role !== Role.ADMIN || adminOrdinaryGlobalApprove || inApproveScope(r.departmentId)),
    // INTERMEDIATE stage — the exact rule buildAwaitingMyIntermediateApprovalWhere
    // encodes (request still PENDING_INTERMEDIATE_APPROVAL AND this viewer's
    // own selected-approver row is still PENDING), evaluated on the
    // already-included intermediateApprovers — zero additional queries. UI
    // convenience only: decideIntermediateApproval re-checks selection,
    // isActive and status on every submit.
    canDecideIntermediateNow:
      r.status === "PENDING_INTERMEDIATE_APPROVAL" &&
      r.intermediateApprovers.some((a) => a.approver.id === session.user.id && a.status === "PENDING"),
    // Administrator entry point to the request's management page (History
    // tab only). The detail page and every admin mutation re-check ADMIN
    // server-side; this only renders the link.
    canManage: adminHistory,
    // Same scope, applied at the Project-setup stage instead of the decision
    // stage: APPROVED + no Project yet + this viewer currently holds
    // projectRequest.approve for the row's own department — not tied to
    // whoever originally made the decision. See ApprovalActions'
    // canCompleteSetup and createProjectFromApprovedRequest's doc comment.
    canCompleteSetup:
      r.status === "APPROVED" && !r.project && (scope.hasGlobalApprove || inApproveScope(r.departmentId)),
  }));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Project Requests</h1>
          <p className="text-muted-foreground mt-1">Requests to start a new Project, and their approval status</p>
        </div>
        <Button asChild>
          <Link href="/project-requests/new">
            <Plus className="h-4 w-4 mr-2" />
            New Request
          </Link>
        </Button>
      </div>

      <div className="flex items-center gap-1 border-b">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={tabHref(t.key)}
            className={cn(
              "px-3 py-2 text-sm font-medium border-b-2 -mb-px transition-colors",
              tab === t.key ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            {t.label}
          </Link>
        ))}
      </div>

      {adminHistory && filterOptions && (
        <AdminHistoryFilters
          companies={filterOptions.companies}
          departments={filterOptions.departments}
          requesters={filterOptions.requesters}
          approvers={filterOptions.approvers}
          values={adminFilters}
        />
      )}

      <ProjectRequestTable
        requests={rowsWithActions}
        emptyMessage={
          tab === "mine"
            ? "You haven't submitted any Project Requests yet."
            : tab === "awaitingIntermediate"
            ? "Nothing is awaiting your intermediate approval."
            : tab === "awaiting"
            ? "Nothing is awaiting your approval."
            : adminHistory
            ? "No Project Requests match these filters."
            : "No decided requests to show."
        }
      />

      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Showing {pagination.startIndex}–{pagination.endIndex} of {pagination.totalCount}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={!pagination.hasPreviousPage} asChild={pagination.hasPreviousPage}>
              {pagination.hasPreviousPage ? <Link href={pageHref(pagination.page - 1)}>Previous</Link> : <span>Previous</span>}
            </Button>
            <Button variant="outline" size="sm" disabled={!pagination.hasNextPage} asChild={pagination.hasNextPage}>
              {pagination.hasNextPage ? <Link href={pageHref(pagination.page + 1)}>Next</Link> : <span>Next</span>}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
