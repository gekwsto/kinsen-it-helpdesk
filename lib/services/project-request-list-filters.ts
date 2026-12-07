/**
 * Project Request list filters — Company, Department, Status, Requester,
 * Approver — shared by all four tabs (My Requests, Awaiting My Intermediate
 * Approval, Awaiting My Approval, History) and every user.
 *
 * Filters only ever NARROW a tab's existing, authorized record scope (the
 * caller's `scopeWhere`, unchanged): the list query is
 * `AND(scopeWhere, buildProjectRequestFilterWhere(filters))`, applied
 * server-side before pagination. Filter OPTIONS are derived from the records
 * inside that same scope only, so a dropdown never reveals a Company,
 * Department, status or person the user can't already see in that tab.
 * Submitted values outside the options are dropped (treated as "All").
 */
import type { Prisma, ProjectRequestStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export interface ProjectRequestListFilters {
  companyId?: string;
  departmentId?: string;
  status?: ProjectRequestStatus;
  requesterId?: string;
  approverId?: string;
}

export const PROJECT_REQUEST_FILTER_KEYS = ["companyId", "departmentId", "status", "requesterId", "approverId"] as const;

const STATUSES: ProjectRequestStatus[] = ["PENDING_INTERMEDIATE_APPROVAL", "PENDING_APPROVAL", "APPROVED", "REJECTED", "IMPORTED"];

export function parseProjectRequestListFilters(params: Record<string, string | undefined>): ProjectRequestListFilters {
  const clean = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
  const status = clean(params.status);
  return {
    companyId: clean(params.companyId),
    departmentId: clean(params.departmentId),
    status: status && (STATUSES as string[]).includes(status) ? (status as ProjectRequestStatus) : undefined,
    requesterId: clean(params.requesterId),
    approverId: clean(params.approverId),
  };
}

/**
 * The filter clause (AND-ed onto a tab's scope by the caller). Company
 * matches a Department placed directly in the Company or through one of its
 * Business Units. Approver matches the final approver or any intermediate
 * approver assignment (whatever its state).
 */
export function buildProjectRequestFilterWhere(f: ProjectRequestListFilters): Prisma.ProjectRequestWhereInput {
  const and: Prisma.ProjectRequestWhereInput[] = [];
  if (f.companyId) and.push({ department: { OR: [{ companyId: f.companyId }, { businessUnit: { companyId: f.companyId } }] } });
  if (f.departmentId) and.push({ departmentId: f.departmentId });
  if (f.status) and.push({ status: f.status });
  if (f.requesterId) and.push({ requesterId: f.requesterId });
  if (f.approverId) and.push({ OR: [{ approverId: f.approverId }, { intermediateApprovers: { some: { approverId: f.approverId } } }] });
  return and.length > 0 ? { AND: and } : {};
}

/** A tab's scope narrowed by the filters — the one query shape every tab uses. */
export function applyProjectRequestFilters(scopeWhere: Prisma.ProjectRequestWhereInput, f: ProjectRequestListFilters): Prisma.ProjectRequestWhereInput {
  const filterWhere = buildProjectRequestFilterWhere(f);
  return Object.keys(filterWhere).length === 0 ? scopeWhere : { AND: [scopeWhere, filterWhere] };
}

export interface ProjectRequestFilterUserOption {
  id: string;
  name: string | null;
  email: string;
}

export interface ProjectRequestFilterOptions {
  companies: { id: string; name: string }[];
  /** "Department · Company" is built by the UI from name + companyName. */
  departments: { id: string; name: string; companyId: string | null; companyName: string | null; isActive: boolean }[];
  statuses: ProjectRequestStatus[];
  requesters: ProjectRequestFilterUserOption[];
  approvers: ProjectRequestFilterUserOption[];
}

const byName = (a: { name: string | null; email?: string }, b: { name: string | null; email?: string }) =>
  (a.name ?? a.email ?? "").localeCompare(b.name ?? b.email ?? "", "el", { sensitivity: "base" });

/**
 * Options for one tab: only values that occur on Project Requests inside
 * `scopeWhere` (the tab's authorized scope). Never wider than what the user
 * can already list in that tab.
 */
export async function getProjectRequestFilterOptions(scopeWhere: Prisma.ProjectRequestWhereInput): Promise<ProjectRequestFilterOptions> {
  const [deptGroups, statusGroups, requesterGroups, finalApproverGroups, intermediateApproverGroups] = await Promise.all([
    prisma.projectRequest.groupBy({ by: ["departmentId"], where: { AND: [scopeWhere, { departmentId: { not: null } }] } }),
    prisma.projectRequest.groupBy({ by: ["status"], where: scopeWhere }),
    prisma.projectRequest.groupBy({ by: ["requesterId"], where: { AND: [scopeWhere, { requesterId: { not: null } }] } }),
    prisma.projectRequest.groupBy({ by: ["approverId"], where: { AND: [scopeWhere, { approverId: { not: null } }] } }),
    prisma.projectRequestIntermediateApprover.groupBy({ by: ["approverId"], where: { projectRequest: scopeWhere } }),
  ]);
  const deptIds = deptGroups.map((g) => g.departmentId).filter((id): id is string => !!id);
  const requesterIds = requesterGroups.map((g) => g.requesterId).filter((id): id is string => !!id);
  const approverIds = Array.from(new Set([...finalApproverGroups.map((g) => g.approverId), ...intermediateApproverGroups.map((g) => g.approverId)].filter((id): id is string => !!id)));
  const userSelect = { id: true, name: true, email: true } as const;
  const [departments, requesters, approvers] = await Promise.all([
    deptIds.length
      ? prisma.department.findMany({
          where: { id: { in: deptIds } },
          select: { id: true, name: true, isActive: true, companyId: true, company: { select: { id: true, name: true } }, businessUnit: { select: { company: { select: { id: true, name: true } } } } },
        })
      : Promise.resolve([]),
    requesterIds.length ? prisma.user.findMany({ where: { id: { in: requesterIds } }, select: userSelect }) : Promise.resolve([]),
    approverIds.length ? prisma.user.findMany({ where: { id: { in: approverIds } }, select: userSelect }) : Promise.resolve([]),
  ]);
  const deptOptions = departments
    .map((d) => {
      const company = d.company ?? d.businessUnit?.company ?? null;
      return { id: d.id, name: d.name, isActive: d.isActive, companyId: company?.id ?? null, companyName: company?.name ?? null };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "el", { sensitivity: "base" }) || (a.companyName ?? "").localeCompare(b.companyName ?? "", "el", { sensitivity: "base" }));
  const companies = new Map<string, string>();
  for (const d of deptOptions) if (d.companyId && d.companyName) companies.set(d.companyId, d.companyName);
  return {
    companies: Array.from(companies, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "el", { sensitivity: "base" })),
    departments: deptOptions,
    statuses: STATUSES.filter((s) => statusGroups.some((g) => g.status === s)),
    requesters: requesters.sort(byName),
    approvers: approvers.sort(byName),
  };
}

/**
 * Keep only values the tab actually offers ("where applicable" when a
 * selection is carried over from another tab); a Department outside the
 * selected Company is dropped too. Anything else falls back to "All".
 */
export function sanitizeProjectRequestListFilters(f: ProjectRequestListFilters, o: ProjectRequestFilterOptions): ProjectRequestListFilters {
  const companyId = f.companyId && o.companies.some((c) => c.id === f.companyId) ? f.companyId : undefined;
  const dept = f.departmentId ? o.departments.find((d) => d.id === f.departmentId) : undefined;
  return {
    companyId,
    departmentId: dept && (!companyId || dept.companyId === companyId) ? dept.id : undefined,
    status: f.status && o.statuses.includes(f.status) ? f.status : undefined,
    requesterId: f.requesterId && o.requesters.some((u) => u.id === f.requesterId) ? f.requesterId : undefined,
    approverId: f.approverId && o.approvers.some((u) => u.id === f.approverId) ? f.approverId : undefined,
  };
}

/** Query-string pairs for the active filters (pagination and tab links keep them). */
export function projectRequestFilterQuery(f: ProjectRequestListFilters): [string, string][] {
  return PROJECT_REQUEST_FILTER_KEYS.flatMap((k) => (f[k] ? [[k, f[k] as string] as [string, string]] : []));
}
