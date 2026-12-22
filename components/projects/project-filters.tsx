"use client";

import { DateInput } from "@/components/ui/date-input";
import { DATE_STATUS_OPTIONS, parseDateStatus } from "@/lib/date-status-filter";
import { useState, useEffect, useMemo } from "react";
import { useUrlFilterNavigation } from "@/hooks/use-url-filter-navigation";
import { FiltersUpdating } from "@/components/shared/filters-updating";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Search,
  SlidersHorizontal,
  X,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { PROJECT_PRIORITY_LABEL } from "@/lib/project-priority";
import { WorkspaceCombobox } from "@/components/projects/workspace-combobox";

const ANY_DEPARTMENT = "all";

export interface ProjectFilterOptions {
  /**
   * Options for BOTH department filters ("Department" = Belongs to, and
   * "Implemented by"): the departments where the viewer holds project.view
   * through an active membership (every active department for
   * Administrator/Director). The Company name disambiguates same-named
   * departments. The server re-validates any id it receives.
   */
  departments: { id: string; name: string; companyName?: string | null }[];
  /** Distinct Project.owner across the viewer's authorized (and Department-narrowed) scope — see lib/services/project-query-service.ts's getProjectOwnerOptions. Never the same list as `members`. */
  owners: { id: string; name: string | null }[];
  /** Distinct Project.members across the same scope — see getProjectMemberOptions. */
  members: { id: string; name: string | null }[];
  /** Distinct actual requesters (Project -> ProjectRequest -> requester) across the same scope — see getProjectRequesterOptions. */
  requesters: { id: string; name: string | null }[];
  /** Configured Project Statuses (global, display order; inactive ones included — Projects may still use them). Filters via `?statusId=`. */
  statuses: { id: string; label: string; color: string; isActive: boolean }[];
}

interface ProjectFiltersProps {
  options: ProjectFilterOptions;
  /** canonicalQuery() of the search params this server render was produced for (see useUrlFilterNavigation). */
  renderedQuery?: string;
}

/** Expected-date filter params (stored Project.expectedStartDate / expectedFinishDate, date-only, inclusive). */
const EXPECTED_DATE_PARAMS = ["expectedStartDateAfter", "expectedStartDateBefore", "expectedFinishDateAfter", "expectedFinishDateBefore"] as const;
const ACTUAL_RANGE_PARAMS = ["startDateAfter", "startDateBefore", "dueDateAfter", "dueDateBefore"] as const;

/**
 * URL-driven filter bar for the All Projects list — same architecture as
 * components/tickets/ticket-filters.tsx (search debounced via a form submit,
 * quick-filter Selects push straight to the URL, an "advanced" collapsible
 * panel for the rest, a single active-filter-count badge, Reset returns to
 * the bare canonical route) so the two lists behave identically from a
 * user's perspective. Every push always drops `page` (a filter change
 * invalidates whatever the current page meant) — matches TicketFilters'
 * `push()` exactly.
 */
export function ProjectFilters({ options, renderedQuery }: ProjectFiltersProps) {
  // Shared URL-filter navigation (also used by Gantt / Resource Planning):
  // rapid successive changes compose on top of still-pending ones instead of
  // being rebuilt from the last *rendered* URL, and stale/lost server renders
  // are recovered (docs/known-issues.md KI-2).
  const { push: navigate, param, isPending, searchParams, pending } = useUrlFilterNavigation({ renderedQuery });

  const [showAdvanced, setShowAdvanced] = useState(() =>
    !!(
      searchParams.get("status") ||
      searchParams.get("statusId") ||
      searchParams.get("priority") ||
      searchParams.get("ownerId") ||
      searchParams.get("memberId") ||
      searchParams.get("requesterId") ||
      searchParams.get("departmentId") ||
      searchParams.get("subDepartmentId") ||
      searchParams.get("belongsToDepartmentId") ||
      searchParams.get("startDateAfter") ||
      searchParams.get("startDateBefore") ||
      searchParams.get("dueDateAfter") ||
      searchParams.get("dueDateBefore") ||
      searchParams.get("createdAfter") ||
      searchParams.get("createdBefore") ||
      EXPECTED_DATE_PARAMS.some((k) => searchParams.get(k)) ||
      !!parseDateStatus(searchParams.get("actualDateStatus")) ||
      !!parseDateStatus(searchParams.get("expectedDateStatus")) ||
      searchParams.get("hasActivities") === "true" ||
      searchParams.get("activityStatus") ||
      searchParams.get("activityOverdue") === "true"
    )
  );

  const [search, setSearch] = useState(searchParams.get("search") ?? "");

  const get = (key: string) => param(key) ?? "";

  // Every filter change invalidates the current page.
  const push = (updates: Record<string, string | null>) => navigate({ ...updates, page: null });

  // Date Status (lib/date-status-filter.ts): "No dates" clears and disables
  // only its own group's range inputs — the other date group is untouched.
  const actualNone = parseDateStatus(get("actualDateStatus")) === "none";
  const expectedNone = parseDateStatus(get("expectedDateStatus")) === "none";
  const handleDateStatus = (key: "actualDateStatus" | "expectedDateStatus", value: string) => {
    const status = parseDateStatus(value) ?? null;
    const ranges = key === "actualDateStatus" ? ACTUAL_RANGE_PARAMS : EXPECTED_DATE_PARAMS;
    push({ [key]: status, ...(status === "none" ? Object.fromEntries(ranges.map((k) => [k, null])) : {}) });
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    push({ search: search || null });
  };

  // "Any department" = every authorized department (the server's unfiltered
  // union), regardless of the header's active department.
  const departmentFilterOptions = useMemo(() => [{ id: ANY_DEPARTMENT, name: "Any department" }, ...options.departments], [options.departments]);

  const handleSelect = (key: string, value: string) => {
    push({ [key]: value === "all" ? null : value });
  };

  // Owner/Member options are Department-scoped (see getProjectOwnerOptions/
  // getProjectMemberOptions) — a person id valid under the PREVIOUS
  // department can be meaningless (or, worse, silently stale/misleading)
  // under the new one, so both are cleared alongside subDepartmentId on
  // every Department change, whether narrowing to a specific department or
  // clearing back to "Any department".
  const handleDepartmentSelect = (value: string) => {
    push({ departmentId: value === "all" ? null : value, subDepartmentId: null, ownerId: null, memberId: null, requesterId: null });
  };

  const [subDepartments, setSubDepartments] = useState<{ id: string; name: string }[]>([]);
  const selectedDepartmentId = get("departmentId");

  useEffect(() => {
    if (!selectedDepartmentId) {
      setSubDepartments([]);
      return;
    }
    fetch(`/api/departments/${selectedDepartmentId}/sub-departments`)
      .then((r) => (r.ok ? r.json() : []))
      .then((opts) => setSubDepartments(Array.isArray(opts) ? opts : []))
      .catch(() => setSubDepartments([]));
  }, [selectedDepartmentId]);

  const handleToggle = (key: string, checked: boolean) => {
    push({ [key]: checked ? "true" : null });
  };

  const resetAll = () => {
    setSearch("");
    // Clear every committed and still-pending param -> the bare canonical route.
    const cleared: Record<string, string | null> = {};
    for (const k of [...searchParams.keys(), ...Object.keys(pending)]) cleared[k] = null;
    navigate(cleared);
  };

  const activeFilterCount = [
    get("status"),
    get("statusId"),
    get("statusGroup"),
    get("overdue") === "true" ? "1" : "",
    get("priority"),
    get("origin"),
    get("ownerId"),
    get("memberId"),
    get("requesterId"),
    get("departmentId"),
    get("subDepartmentId"),
    get("belongsToDepartmentId"),
    get("startDateAfter"),
    get("startDateBefore"),
    get("dueDateAfter"),
    get("dueDateBefore"),
    get("createdAfter"),
    get("createdBefore"),
    ...EXPECTED_DATE_PARAMS.map((k) => get(k)),
    parseDateStatus(get("actualDateStatus")) ? "1" : "",
    parseDateStatus(get("expectedDateStatus")) ? "1" : "",
    get("hasActivities") === "true" ? "1" : "",
    get("activityStatus"),
    get("activityOverdue") === "true" ? "1" : "",
  ].filter(Boolean).length;

  const hasAnyFilter = !!(get("search") || activeFilterCount > 0);

  return (
    <div className="space-y-3 rounded-lg border bg-card p-4">
      {/* Row 1: Search + Reset */}
      <div className="flex items-center gap-2">
        <form onSubmit={handleSearchSubmit} className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search by title or description…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-8 h-9"
          />
          {search && (
            <button
              type="button"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => { setSearch(""); push({ search: null }); }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </form>

        <FiltersUpdating show={isPending} testId="project-filters-updating" />
        {hasAnyFilter && (
          <Button variant="ghost" size="sm" className="h-9 text-muted-foreground" onClick={resetAll}>
            <X className="h-3.5 w-3.5 mr-1" />
            Reset
          </Button>
        )}
      </div>

      {/* Row 2: Quick filters */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Active/Completed (terminal-status group) */}
        <Select value={get("statusGroup") || "all"} onValueChange={(v) => handleSelect("statusGroup", v)}>
          <SelectTrigger className="h-8 w-[140px] text-xs">
            <SelectValue placeholder="Active/Completed" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Active + Completed</SelectItem>
            <SelectItem value="active">Active only</SelectItem>
            <SelectItem value="completed">Completed only</SelectItem>
          </SelectContent>
        </Select>

        {/* Priority */}
        <Select value={get("priority") || "all"} onValueChange={(v) => handleSelect("priority", v)}>
          <SelectTrigger className="h-8 w-[130px] text-xs">
            <SelectValue placeholder="Priority" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All priorities</SelectItem>
            {[3, 2, 1].map((p) => (
              <SelectItem key={p} value={String(p)}>{PROJECT_PRIORITY_LABEL[p]}</SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Origin — canonical source of truth is Project.projectRequestId (see app/(main)/projects/page.tsx), never inferred from title/members/owner count. */}
        <Select value={get("origin") || "all"} onValueChange={(v) => handleSelect("origin", v)}>
          <SelectTrigger className="h-8 w-[140px] text-xs">
            <SelectValue placeholder="Origin" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All</SelectItem>
            <SelectItem value="request">From Request</SelectItem>
            <SelectItem value="manual">Manual</SelectItem>
          </SelectContent>
        </Select>

        <Button
          size="sm"
          variant={get("overdue") === "true" ? "default" : "outline"}
          className="h-8 text-xs"
          onClick={() => handleToggle("overdue", get("overdue") !== "true")}
        >
          Overdue only
        </Button>

        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs ml-auto"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
          More filters
          {activeFilterCount > 0 && (
            <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
              {activeFilterCount}
            </Badge>
          )}
          {showAdvanced ? <ChevronUp className="h-3 w-3 ml-1" /> : <ChevronDown className="h-3 w-3 ml-1" />}
        </Button>
      </div>

      {showAdvanced && (
        <>
          <Separator />
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            {/* Exact status */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Status</Label>
              <Select value={get("statusId") || "all"} onValueChange={(v) => handleSelect("statusId", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Project status filter">
                  <SelectValue placeholder="Any status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any status</SelectItem>
                  {options.statuses.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} aria-hidden="true" />
                        {s.label}
                        {!s.isActive && <span className="text-muted-foreground">(inactive)</span>}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Owner */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Owner</Label>
              <Select value={get("ownerId") || "all"} onValueChange={(v) => handleSelect("ownerId", v)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Any owner" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any owner</SelectItem>
                  {options.owners.map((u) => (
                    <SelectItem key={u.id} value={u.id}>{u.name ?? u.id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Member */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Member</Label>
              <Select value={get("memberId") || "all"} onValueChange={(v) => handleSelect("memberId", v)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Any member" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any member</SelectItem>
                  {options.members.map((u) => (
                    <SelectItem key={u.id} value={u.id}>{u.name ?? u.id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Requester — the actual requester of the originating Project Request */}
            <div className="space-y-1" data-testid="filter-requester">
              <Label className="text-xs text-muted-foreground">Requester</Label>
              <Select value={get("requesterId") || "all"} onValueChange={(v) => handleSelect("requesterId", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Requester">
                  <SelectValue placeholder="Any requester" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any requester</SelectItem>
                  {options.requesters.map((u) => (
                    <SelectItem key={u.id} value={u.id}>{u.name ?? u.id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Department (Belongs to) — business ownership, independent of the "Implemented by" filter below */}
            <div className="space-y-1" data-testid="filter-belongs-to">
              <Label className="text-xs text-muted-foreground" htmlFor="project-filter-belongs-to">Department</Label>
              <WorkspaceCombobox
                id="project-filter-belongs-to"
                workspaces={departmentFilterOptions}
                value={get("belongsToDepartmentId") || ANY_DEPARTMENT}
                onChange={(v) => handleSelect("belongsToDepartmentId", v)}
                placeholder="Any department"
              />
            </div>

            {/* Implemented by — implementation department */}
            <div className="space-y-1" data-testid="filter-workspace">
              <Label className="text-xs text-muted-foreground" htmlFor="project-filter-workspace">Implemented by</Label>
              <WorkspaceCombobox
                id="project-filter-workspace"
                workspaces={departmentFilterOptions}
                value={get("departmentId") || ANY_DEPARTMENT}
                onChange={handleDepartmentSelect}
                placeholder="Any department"
              />
            </div>

            {selectedDepartmentId && subDepartments.length > 0 && (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Implemented by Sub-Department</Label>
                <Select value={get("subDepartmentId") || "all"} onValueChange={(v) => handleSelect("subDepartmentId", v)}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="Any sub-department" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Any sub-department</SelectItem>
                    {subDepartments.map((sd) => (
                      <SelectItem key={sd.id} value={sd.id}>{sd.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Actual Date Status</Label>
              <Select value={parseDateStatus(get("actualDateStatus")) ?? "any"} onValueChange={(v) => handleDateStatus("actualDateStatus", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Actual Date Status" data-testid="filter-actualDateStatus">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Any dates</SelectItem>
                  {DATE_STATUS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Start date range */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Starts after</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("startDateAfter")} onChange={(e) => push({ startDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Starts before</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("startDateBefore")} onChange={(e) => push({ startDateBefore: e.target.value || null })} />
            </div>

            {/* Due date range */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Due after</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("dueDateAfter")} onChange={(e) => push({ dueDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Due before</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("dueDateBefore")} onChange={(e) => push({ dueDateBefore: e.target.value || null })} />
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected Date Status</Label>
              <Select value={parseDateStatus(get("expectedDateStatus")) ?? "any"} onValueChange={(v) => handleDateStatus("expectedDateStatus", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Expected Date Status" data-testid="filter-expectedDateStatus">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Any dates</SelectItem>
                  {DATE_STATUS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Expected date range (stored expected dates only — never actual dates) */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected starts after</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedStartDateAfter" disabled={expectedNone} value={get("expectedStartDateAfter")} onChange={(e) => push({ expectedStartDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected starts before</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedStartDateBefore" disabled={expectedNone} value={get("expectedStartDateBefore")} onChange={(e) => push({ expectedStartDateBefore: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected finishes after</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedFinishDateAfter" disabled={expectedNone} value={get("expectedFinishDateAfter")} onChange={(e) => push({ expectedFinishDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected finishes before</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedFinishDateBefore" disabled={expectedNone} value={get("expectedFinishDateBefore")} onChange={(e) => push({ expectedFinishDateBefore: e.target.value || null })} />
            </div>

            {/* Created date range */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Created after</Label>
              <DateInput className="h-8 text-xs" value={get("createdAfter")} onChange={(e) => push({ createdAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Created before</Label>
              <DateInput className="h-8 text-xs" value={get("createdBefore")} onChange={(e) => push({ createdBefore: e.target.value || null })} />
            </div>
          </div>

          {/* Activity-based toggles */}
          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              variant={get("hasActivities") === "true" ? "default" : "outline"}
              className="h-7 text-xs"
              onClick={() => handleToggle("hasActivities", get("hasActivities") !== "true")}
            >
              Has activities
            </Button>
            <Select value={get("activityStatus") || "any"} onValueChange={(v) => handleSelect("activityStatus", v === "any" ? "all" : v)}>
              <SelectTrigger className="h-7 w-[190px] text-xs">
                <SelectValue placeholder="Activity completion" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Any activity completion</SelectItem>
                <SelectItem value="completed">Has completed activity</SelectItem>
                <SelectItem value="incomplete">Has incomplete activity</SelectItem>
              </SelectContent>
            </Select>
            <Button
              size="sm"
              variant={get("activityOverdue") === "true" ? "default" : "outline"}
              className="h-7 text-xs"
              onClick={() => handleToggle("activityOverdue", get("activityOverdue") !== "true")}
            >
              Has overdue activity
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
