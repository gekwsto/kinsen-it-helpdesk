"use client";

import { SearchableCheckList } from "@/components/shared/searchable-check-list";
import { DateInput } from "@/components/ui/date-input";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { WorkspaceMultiSelect } from "@/components/projects/workspace-multi-select";
import { WorkspaceCombobox } from "@/components/projects/workspace-combobox";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ChevronRight, Loader2, Plus } from "lucide-react";
import { ActivityStatus, ActivityPriority } from "@prisma/client";
import { ActivityDeleteButton } from "@/components/activities/activity-delete-button";
import { ProjectCreateDialog } from "@/components/projects/project-create-dialog";
import { ProjectDurationField, parseDurationOverride } from "@/components/projects/project-duration-field";
import { calculateWorkingDays } from "@/lib/date-only";
import { useWorkingCalendar } from "@/lib/use-working-calendar";
import { ActivityClassificationFields } from "@/components/activities/activity-classification-fields";

interface Project {
  id: string;
  title: string;
  projectRequestId: string | null;
  endDate?: string | null;
  /** The Project's "Department Belongs to" — a Project Activity inherits it. */
  departmentId?: string | null;
  department?: { id: string; name: string } | null;
  implementationWorkspaces?: { departmentId: string; department: { id: string; name: string; isActive: boolean; company?: { name: string } | null } }[];
}
interface PersistedWorkspace { departmentId: string; subDepartmentId: string | null; name: string; companyName: string | null; inactive: boolean }
interface AssignableUser { id: string; name: string | null; email: string }
interface StatusOption { status: ActivityStatus; label: string; color: string }
// The NEW, universally-required classification (see TaskType in
// prisma/schema.prisma) — no cost of its own.
interface TaskTypeOption { id: string; name: string }
// The RENAMED former "Task Type" (see TaskSubType in prisma/schema.prisma)
// — cost is nullable now; `null` means "no fixed configured cost", never
// treated as 0.
interface TaskSubTypeOption { id: string; name: string; cost: number | null }

/**
 * Shape of GET /api/activities/[id]'s JSON response, as actually consumed
 * by this client. Declared explicitly (rather than treating the fetch
 * result as `any`) so that if a future change to that route ever renames or
 * drops `canCreateProjectInDept`/`canEditActivity`, `tsc` fails loudly instead of
 * the field silently defaulting to `false`/`undefined` at runtime — closing
 * exactly the "response mapping silently drops a field" failure class.
 */
interface ActivityDetailResponse {
  /** GET's Department management UI hints (PATCH re-checks). */
  viewerCanChangeActivityBelongsTo?: boolean;
  viewerCanChangeActivityImplementedBy?: boolean;
  viewerCanManageActivityDepartmentsViaPermission?: boolean;
  error?: string;
  /** "Implemented by" (GET /api/activities/[id]). */
  implementationWorkspaces?: { departmentId: string; department: { id: string; name: string; isActive: boolean; company?: { name: string } | null }; subDepartment?: { id: string; name: string } | null }[];
  title?: string;
  description?: string | null;
  projectId?: string | null;
  status?: ActivityStatus;
  priority?: ActivityPriority;
  assignedUsers?: { id: string }[];
  startDate?: string | null;
  dueDate?: string | null;
  progress?: number | null;
  isMilestone?: boolean;
  isExtraRequirement?: boolean;
  isDayToDayTask?: boolean;
  subDepartmentId?: string | null;
  departmentId?: string | null;
  /** "Department Belongs to" (business Department). */
  department?: { id: string; name: string } | null;
  /** The department actually used to resolve status/progress config — `departmentId` when set, otherwise the app's configured legacy department. See app/api/activities/[id]/route.ts and the final report for why this is required (not `departmentId` directly) to fetch this activity's status options. */
  effectiveDepartmentId?: string | null;
  statusLabel?: string;
  statusColor?: string;
  /** Whether the current user holds project.create in this activity's department — see app/api/activities/[id]/route.ts. A UI hint only; POST /api/projects independently re-checks it. */
  canCreateProjectInDept?: boolean;
  canEditActivity?: boolean;
  /** Whether the current user holds activity.delete here — a SEPARATE, independently-grantable permission from activity.edit (see prisma/seed.ts). Governs the Danger Zone's Delete control. DELETE /api/activities/[id] independently re-checks this; this is only a UI hint. */
  canDeleteActivity?: boolean;
  /** Only present/non-null when projectId is set — carries the parent Project's own projectRequestId, the canonical server-resolved provenance signal (never a client flag). */
  project?: { id: string; title: string; projectRequestId: string | null } | null;
  expectedStartDate?: string | null;
  expectedFinishDate?: string | null;
  /** Expected Days — automatic (working days of the Expected dates) or manual when expectedDaysOverridden. */
  expectedDays?: number | null;
  expectedDaysOverridden?: boolean;
  /** Server-derived on the COMPLETED transition, never editable. */
  actualDays?: number | null;
  actualDaysOverridden?: boolean;
  ownerId?: string | null;
  owner?: { id: string; name: string | null; email: string; isActive?: boolean } | null;
  /** The NEW, universally-required Task Type classification (see TaskType in prisma/schema.prisma). */
  taskTypeId?: string | null;
  /** The RENAMED former "Task Type" (see TaskSubType in prisma/schema.prisma) — request-origin-only, same optional-elsewhere semantics as before. */
  taskSubTypeId?: string | null;
  /** Prisma.Decimal serializes to a STRING over JSON (toJSON()), never a bare number — converted client-side before use. The historical snapshot, never re-read live from the Task Sub Type's current cost. `null` means "no configured cost," never 0. */
  taskSubTypeCost?: string | number | null;
  /** Server-derived (GET /api/activities/[id] via computeActivityFinancials) — taskSubTypeCost × expectedDays. Decimal-as-string over JSON, never stored, never editable. */
  estimatedCost?: string | number | null;
  /** Server-derived — taskSubTypeCost × actualDays (0 unless currently COMPLETED). Never stored, never editable. */
  actualCost?: string | number | null;
  /** Server-derived — the Activity or its Project is terminal: taskSubTypeCost is historical and never refreshed from the master cost by a save. */
  costSnapshotFrozen?: boolean;
  /** UI hint: may change cost drivers (Total Actual Days) — activity.edit in an implementing Department. PATCH re-checks. */
  viewerCanEditCostDrivers?: boolean;
}

interface Props {
  id: string;
  /** "Department Belongs to" options — every active Department (server-resolved, same source as the Project forms). */
  belongsToDepartments?: { id: string; name: string; companyName?: string | null }[];
}

export function ActivityEditClient({ id, belongsToDepartments = [] }: Props) {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Working Days Calendar for the Expected Days preview (null until loaded).
  const workingCalendar = useWorkingCalendar();
  const [projects, setProjects] = useState<Project[]>([]);
  // Owner options — eligible in the implementation Workspaces (unchanged rule).
  const [assignableUsers, setAssignableUsers] = useState<AssignableUser[]>([]);
  // True once the eligible-user list for the current selection has loaded, so
  // a stored Owner is only labelled "(not eligible)" when that is known.
  const [assignableLoaded, setAssignableLoaded] = useState(false);
  // Related Users options — every ACTIVE user across the organization (GET
  // /api/users), plus this Activity's current Related Users (kept even if
  // since deactivated; never offered as NEW selections). PATCH re-checks.
  const [activeUsers, setActiveUsers] = useState<AssignableUser[]>([]);
  const [persistedRelatedUsers, setPersistedRelatedUsers] = useState<AssignableUser[]>([]);
  useEffect(() => {
    fetch("/api/users")
      .then((r) => (r.ok ? r.json() : []))
      .then((u) => setActiveUsers(Array.isArray(u) ? u : []))
      .catch(() => setActiveUsers([]));
  }, []);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [projectId, setProjectId] = useState("");
  // "Implemented by" — this Activity's own implementation Workspaces.
  const [persistedWorkspaces, setPersistedWorkspaces] = useState<PersistedWorkspace[]>([]);
  const [implementedBy, setImplementedBy] = useState<string[]>([]);
  const [standaloneWorkspaceOptions, setStandaloneWorkspaceOptions] = useState<{ id: string; name: string; companyName?: string | null }[]>([]);
  // "Department Belongs to" — editable for a standalone Activity's editor
  // (legacy rule), or for ANY Activity (standalone or Project) when the
  // viewer holds activity.department.manage on it (GET's flags; PATCH
  // enforces both). "Implemented by": activity.edit in the owning
  // Department, or the same permission path.
  const [belongsToId, setBelongsToId] = useState("");
  const [persistedProjectId, setPersistedProjectId] = useState("");
  const [canChangeBelongsTo, setCanChangeBelongsTo] = useState(false);
  const [canChangeImplementedBy, setCanChangeImplementedBy] = useState(false);
  const [departmentsViaPermission, setDepartmentsViaPermission] = useState(false);
  const [persistedDepartment, setPersistedDepartment] = useState<{ id: string; name: string } | null>(null);
  // The current status' own label/color — kept selectable when the
  // department's enabled statuses are reloaded after a Belongs-to change.
  const [currentStatusDisplay, setCurrentStatusDisplay] = useState<StatusOption | null>(null);
  const [status, setStatus] = useState<ActivityStatus>(ActivityStatus.TODO);
  const [priority, setPriority] = useState<ActivityPriority>(ActivityPriority.MEDIUM);
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [progress, setProgress] = useState<number | null>(0);
  const [isMilestone, setIsMilestone] = useState(false);
  // Classification — independent, optional flags (both may be set).
  const [isExtraRequirement, setIsExtraRequirement] = useState(false);
  const [isDayToDayTask, setIsDayToDayTask] = useState(false);
  const [subDepartments, setSubDepartments] = useState<{ id: string; name: string }[]>([]);
  const [subDepartmentId, setSubDepartmentId] = useState("");
  const [statusOptions, setStatusOptions] = useState<StatusOption[]>([]);
  const [activityDepartmentId, setActivityDepartmentId] = useState<string | null>(null);
  const [canCreateProjectInDept, setCanCreateProjectInDept] = useState(false);
  const [canDeleteActivity, setCanDeleteActivity] = useState(false);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  // Same deferred/pending-selection pattern reused verbatim from the Ticket
  // inline creation flow (components/tickets/ticket-form.tsx) and from
  // ActivityNewForm above — a just-created Project can't be selected in the
  // same commit as adding it to `projects`, see those files' own doc
  // comments for the full Radix SelectBubbleInput explanation.
  const [pendingProjectSelection, setPendingProjectSelection] = useState<string | null>(null);

  // Expected Start/Finish — editable (optionally) for EVERY Activity.
  const [expectedStartDate, setExpectedStartDate] = useState("");
  const [expectedFinishDate, setExpectedFinishDate] = useState("");
  // Request-origin-only — shown/editable (optionally; never required on
  // edit, unlike at initial request-origin creation) whenever the
  // CURRENTLY SELECTED project (see isRequestOrigin below, reactive off
  // `projects`/`projectId`, same as ActivityNewForm) itself originates from
  // a Project Request.
  const [ownerId, setOwnerId] = useState("");
  // The Owner as loaded (for the "unchanged" check and the labelled option).
  const [storedOwner, setStoredOwner] = useState<{ id: string; name: string | null; email: string; isActive?: boolean } | null>(null);
  // Task Type (NEW, required for every Activity — not just request-origin).
  const [taskTypeId, setTaskTypeId] = useState("");
  const [taskTypes, setTaskTypes] = useState<TaskTypeOption[]>([]);
  // Task Sub Type (RENAMED former "Task Type" — request-origin-only, same
  // optional-elsewhere semantics as before this rename).
  const [taskSubTypeId, setTaskSubTypeId] = useState("");
  const [taskSubTypes, setTaskSubTypes] = useState<TaskSubTypeOption[]>([]);
  // Manual Estimated Cost — only meaningful (and only ever honored
  // server-side) when the currently-selected Task Sub Type has NO
  // configured cost. Pre-filled from this Activity's own existing snapshot
  // once taskSubTypes loads (see the fetch below); cleared whenever the
  // user switches Task Sub Type in this form, so a stale value never
  // silently carries over to a different subtype.
  const [manualEstimatedCost, setManualEstimatedCost] = useState("");
  // Closed work: the stored (historical) cost snapshot for the Activity's own
  // Task Sub Type — shown instead of that Sub Type's CURRENT master cost.
  const [historicalCost, setHistoricalCost] = useState<{ taskSubTypeId: string; cost: number } | null>(null);
  // Expected Days — every Activity, same semantics as the Project-level
  // Expected Total Initial Days (shared ProjectDurationField): automatic =
  // working days of the Expected dates; manual = an override kept across
  // date changes. Sent (as expectedDaysOverride) only when the mode or the
  // manual value actually changed.
  const [expectedDays, setExpectedDays] = useState<number | null>(null);
  const [expectedDaysOverridden, setExpectedDaysOverridden] = useState(false);
  const [expectedDaysManualText, setExpectedDaysManualText] = useState<string | null>(null);
  const [loadedExpectedDates, setLoadedExpectedDates] = useState<{ start: string; finish: string }>({ start: "", finish: "" });
  // Total Actual Days — every Activity and every status, the same
  // automatic/manual contract as Expected Days on the Activity's own
  // Start/Due dates. Sent (as actualDaysOverride) only when the mode or the
  // manual value actually changed; an automatic value follows Start/Due
  // changes server-side.
  const [actualDays, setActualDays] = useState<number | null>(null);
  const [actualDaysOverridden, setActualDaysOverridden] = useState(false);
  const [actualDaysManualText, setActualDaysManualText] = useState<string | null>(null);
  const [loadedActualDates, setLoadedActualDates] = useState<{ start: string; due: string }>({ start: "", due: "" });
  // Explicit "Calculate from Start/Due Date" for an automatic Activity with
  // no stored value (e.g. a historical Completed Activity the migration left
  // empty on purpose) — sent as a reset (actualDaysOverride: null).
  const [canEditActualDays, setCanEditActualDays] = useState(true);
  const [actualDaysCalculate, setActualDaysCalculate] = useState(false);
  // Server-derived, read-only display values — never sent back on PATCH.
  const [estimatedCost, setEstimatedCost] = useState<number | null>(null);
  const [actualCost, setActualCost] = useState<number | null>(null);

  useEffect(() => {
    fetch(`/api/activities/${id}`)
      .then((r) => (r.ok ? (r.json() as Promise<ActivityDetailResponse>) : null))
      .then((activity) => {
        if (activity && !activity.error) {
          setTitle(activity.title ?? "");
          setDescription(activity.description ?? "");
          setProjectId(activity.projectId ?? "");
          setStatus(activity.status ?? ActivityStatus.TODO);
          setPriority(activity.priority ?? ActivityPriority.MEDIUM);
          setSelectedUserIds((activity.assignedUsers ?? []).map((usr: any) => usr.id));
          setPersistedRelatedUsers((activity.assignedUsers ?? []).map((usr: any) => ({ id: usr.id, name: usr.name ?? null, email: usr.email })));
          setStartDate(activity.startDate ? activity.startDate.substring(0, 10) : "");
          setDueDate(activity.dueDate ? activity.dueDate.substring(0, 10) : "");
          setProgress(activity.progress ?? null);
          setIsMilestone(activity.isMilestone ?? false);
          setIsExtraRequirement(activity.isExtraRequirement ?? false);
          setIsDayToDayTask(activity.isDayToDayTask ?? false);
          setSubDepartmentId(activity.subDepartmentId ?? "");
          setActivityDepartmentId(activity.departmentId ?? null);
          setBelongsToId(activity.departmentId ?? "");
          setPersistedProjectId(activity.projectId ?? "");
          setCanChangeBelongsTo(activity.viewerCanChangeActivityBelongsTo === true);
          setCanChangeImplementedBy(activity.viewerCanChangeActivityImplementedBy === true);
          setDepartmentsViaPermission(activity.viewerCanManageActivityDepartmentsViaPermission === true);
          setPersistedDepartment(activity.department ?? null);
          if (activity.status) setCurrentStatusDisplay({ status: activity.status, label: activity.statusLabel ?? activity.status, color: activity.statusColor ?? "#94a3b8" });
          const ws: PersistedWorkspace[] = (activity.implementationWorkspaces ?? []).map((w: any) => ({ departmentId: w.departmentId, subDepartmentId: w.subDepartment?.id ?? null, name: w.department.name, companyName: w.department.company?.name ?? null, inactive: !w.department.isActive }));
          setPersistedWorkspaces(ws);
          setImplementedBy(ws.map((w) => w.departmentId));
          // Every active Department of every Company (implementation needs no
          // permission in the implementing Department).
          fetch("/api/departments")
            .then((r) => (r.ok ? r.json() : []))
            .then((d) => setStandaloneWorkspaceOptions(Array.isArray(d) ? d : []))
            .catch(() => {});
          setCanCreateProjectInDept(activity.canCreateProjectInDept ?? false);
          setCanDeleteActivity(activity.canDeleteActivity ?? false);

          setExpectedStartDate(activity.expectedStartDate ? activity.expectedStartDate.substring(0, 10) : "");
          setExpectedFinishDate(activity.expectedFinishDate ? activity.expectedFinishDate.substring(0, 10) : "");
          setOwnerId(activity.ownerId ?? "");
          setStoredOwner(activity.owner ?? null);
          setTaskTypeId(activity.taskTypeId ?? "");
          setTaskSubTypeId(activity.taskSubTypeId ?? "");
          setHistoricalCost(
            activity.costSnapshotFrozen && activity.taskSubTypeId && activity.taskSubTypeCost !== null && activity.taskSubTypeCost !== undefined
              ? { taskSubTypeId: activity.taskSubTypeId, cost: Number(activity.taskSubTypeCost) }
              : null
          );
          setExpectedDays(typeof activity.expectedDays === "number" ? activity.expectedDays : null);
          setExpectedDaysOverridden(!!activity.expectedDaysOverridden);
          setExpectedDaysManualText(activity.expectedDaysOverridden ? (typeof activity.expectedDays === "number" ? String(activity.expectedDays) : "") : null);
          setLoadedExpectedDates({ start: activity.expectedStartDate ? activity.expectedStartDate.substring(0, 10) : "", finish: activity.expectedFinishDate ? activity.expectedFinishDate.substring(0, 10) : "" });
          setActualDays(typeof activity.actualDays === "number" ? activity.actualDays : null);
          setActualDaysOverridden(!!activity.actualDaysOverridden);
          setActualDaysManualText(activity.actualDaysOverridden ? (typeof activity.actualDays === "number" ? String(activity.actualDays) : "") : null);
          setCanEditActualDays(activity.viewerCanEditCostDrivers !== false);
          setLoadedActualDates({ start: activity.startDate ? activity.startDate.substring(0, 10) : "", due: activity.dueDate ? activity.dueDate.substring(0, 10) : "" });
          setEstimatedCost(activity.estimatedCost !== null && activity.estimatedCost !== undefined ? Number(activity.estimatedCost) : null);
          setActualCost(activity.actualCost !== null && activity.actualCost !== undefined ? Number(activity.actualCost) : null);
          fetch("/api/task-types")
            .then((r) => (r.ok ? r.json() : []))
            .then((t) => setTaskTypes(Array.isArray(t) ? t : []))
            .catch(() => {});
          fetch("/api/task-sub-types")
            .then((r) => (r.ok ? r.json() : []))
            .then((t) => {
              const list: TaskSubTypeOption[] = Array.isArray(t) ? t : [];
              setTaskSubTypes(list);
              // Pre-fill the manual Estimated Cost input with this
              // Activity's own existing snapshot — but ONLY when the
              // currently-selected Task Sub Type genuinely has no
              // configured cost; the configured cost otherwise remains
              // authoritative and this field stays hidden/empty.
              const current = list.find((st) => st.id === activity.taskSubTypeId);
              if (current && current.cost === null && activity.taskSubTypeCost !== null && activity.taskSubTypeCost !== undefined) {
                setManualEstimatedCost(String(Number(activity.taskSubTypeCost)));
              }
            })
            .catch(() => {});

          // Eligible assignees/sub-departments/projects all depend on the
          // activity's own department — fetched once we know it, not in
          // parallel with the activity itself. The Project dropdown must
          // only ever offer projects from this same department (never
          // company-wide) — GET /api/projects already supports this via
          // ?departmentId=, the same scoping buildProjectListWhere applies
          // everywhere else.
          if (activity.departmentId) {
            fetch(`/api/departments/${activity.departmentId}/sub-departments`)
              .then((r) => (r.ok ? r.json() : []))
              .then((sd) => setSubDepartments(Array.isArray(sd) ? sd : []));
            // Any Project the viewer can see — linking validates the
            // Activity's Workspaces against the Project's (server-side).
            fetch(`/api/projects?limit=100`)
              .then((r) => (r.ok ? r.json() : null))
              .then((p) => setProjects(Array.isArray(p?.projects) ? p.projects : []));
          } else {
            // Legacy deptless activity — no single department to scope by;
            // falls back to whatever the viewer can already see, same as
            // before (still scoped to their own accessible departments by
            // buildProjectListWhere, never unscoped).
            fetch("/api/users?assignableFor=activity")
              .then((r) => (r.ok ? r.json() : []))
              .then((u) => { setAssignableUsers(Array.isArray(u) ? u : []); setAssignableLoaded(true); });
            fetch("/api/projects?limit=100")
              .then((r) => (r.ok ? r.json() : null))
              .then((p) => setProjects(Array.isArray(p?.projects) ? p.projects : []));
          }

          // Status options are resolved off the EFFECTIVE department
          // (`effectiveDepartmentId` — `departmentId` when set, otherwise
          // the app's configured legacy department; see the GET route) —
          // deliberately OUTSIDE the if/else above. Gating this fetch on
          // the raw, possibly-null `departmentId` (as the assignees/
          // sub-departments/projects fetches above intentionally still do)
          // meant a legacy Activity (departmentId: null) never fetched its
          // status options at all, leaving this Select permanently empty —
          // the same root cause the Quick Status dropdown had; see the
          // final report. Only ENABLED statuses are offered for selection —
          // but if this activity's CURRENT status has since been disabled,
          // it must still appear (using its own historical label/color,
          // already returned by GET /api/activities/[id] above) so the
          // dropdown doesn't silently drop the activity's real, current
          // value.
          if (activity.effectiveDepartmentId) {
            fetch(`/api/departments/${activity.effectiveDepartmentId}/activity-statuses`)
              .then((r) => (r.ok ? r.json() : []))
              .then((s) => {
                const enabled: StatusOption[] = Array.isArray(s) ? s.map((row: any) => ({ status: row.status, label: row.label, color: row.color })) : [];
                const hasCurrent = enabled.some((o) => o.status === activity.status);
                setStatusOptions(
                  hasCurrent || !activity.status
                    ? enabled
                    : [...enabled, { status: activity.status, label: activity.statusLabel ?? activity.status, color: activity.statusColor ?? "#94a3b8" }]
                );
              });
          }
        }
      })
      .finally(() => setLoading(false));
  }, [id]);

  useEffect(() => {
    if (pendingProjectSelection && projects.some((p) => p.id === pendingProjectSelection)) {
      setProjectId(pendingProjectSelection);
      setPendingProjectSelection(null);
    }
  }, [projects, pendingProjectSelection]);

  const handleProjectCreated = (project: { id: string; title: string }) => {
    // Insert + auto-select only — creation and linking are separate
    // operations here. The Activity itself is NOT auto-saved; the user
    // still presses "Save Changes" normally, and if that later fails the
    // newly-created Project is left exactly as-is (never deleted).
    setProjects((prev) => (prev.some((p) => p.id === project.id) ? prev : [...prev, { id: project.id, title: project.title, projectRequestId: null, departmentId: activityDepartmentId, department: persistedDepartment }]));
    setPendingProjectSelection(project.id);
    // Its "Implemented by" Workspaces (this Activity's options) — from the server.
    fetch(`/api/projects/${project.id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((pp) => {
        if (!pp?.id) return;
        setProjects((prev) => prev.map((x) => (x.id === pp.id ? { ...x, departmentId: pp.departmentId ?? x.departmentId, department: pp.department ?? x.department, implementationWorkspaces: pp.implementationWorkspaces ?? [] } : x)));
      })
      .catch(() => {});
  };

  const toggleUser = (userId: string) => {
    setSelectedUserIds((prev) =>
      prev.includes(userId) ? prev.filter((x) => x !== userId) : [...prev, userId]
    );
  };

  // Reactive off the CURRENTLY SELECTED project in the dropdown (not just
  // the activity's original project) — same derivation as ActivityNewForm,
  // so picking a different, request-origin project mid-edit (a relink)
  // reflects this block immediately too. PATCH /api/activities/[id]
  // independently re-derives/enforces the identical rule server-side for
  // that relink case.
  const selectedProject = projects.find((p) => p.id === projectId);
  // "Department Belongs to": a standalone Activity's own (editable) choice;
  // under a Project, the Project's department (inherited, shown fixed).
  // Every active Department (same as the Project forms) plus the current one
  // (kept displayable even if since deactivated).
  const belongsToOptions = [
    ...(persistedDepartment && !belongsToDepartments.some((o) => o.id === persistedDepartment.id) ? [{ id: persistedDepartment.id, name: persistedDepartment.name, companyName: null }] : []),
    ...belongsToDepartments,
  ];
  // The Belongs-to picker is offered for a standalone Activity, and — on the
  // activity.department.manage path — for a Project Activity too, including
  // while its Project is being changed in the same save (owner-approved):
  // a newly selected Project's Department is the DEFAULT until the user picks
  // one; an explicit pick is kept and sent, so the server keeps it instead of
  // inheriting the destination Project's. Without the permission a Project
  // move keeps the legacy inherit-the-Project rule (fixed display).
  const [belongsToTouched, setBelongsToTouched] = useState(false);
  const projectChangedInForm = projectId !== persistedProjectId;
  const belongsToPickerShown = !projectId || departmentsViaPermission;
  useEffect(() => {
    if (!departmentsViaPermission || belongsToTouched) return;
    if (!projectChangedInForm) {
      if (belongsToId !== (activityDepartmentId ?? "")) setBelongsToId(activityDepartmentId ?? "");
      return;
    }
    const d = selectedProject?.departmentId;
    if (projectId && d && d !== belongsToId) setBelongsToId(d);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [departmentsViaPermission, belongsToTouched, projectChangedInForm, projectId, selectedProject?.departmentId]);
  const belongsToChanged =
    belongsToPickerShown && canChangeBelongsTo && !!belongsToId &&
    (belongsToId !== (activityDepartmentId ?? "") || (departmentsViaPermission && projectChangedInForm && !!projectId));
  // Department-dependent data reloaded after a Belongs-to change (the
  // initial load above already fetched the persisted department's).
  useEffect(() => {
    if (!belongsToChanged) return;
    setSubDepartmentId("");
    let cancelled = false;
    Promise.all([
      fetch(`/api/departments/${belongsToId}/sub-departments`).then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetch(`/api/departments/${belongsToId}/activity-statuses`).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    ]).then(([sd, st]) => {
      if (cancelled) return;
      setSubDepartments(Array.isArray(sd) ? sd : []);
      const enabled: StatusOption[] = Array.isArray(st) ? st.map((row: any) => ({ status: row.status, label: row.label, color: row.color })) : [];
      setStatusOptions(!currentStatusDisplay || enabled.some((o) => o.status === currentStatusDisplay.status) ? enabled : [...enabled, currentStatusDisplay]);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [belongsToId, belongsToChanged]);
  // "Implemented by" options — with or without a Project (independent of the
  // Project's own Workspaces): the Activity's current Workspaces (an inactive
  // one stays listed, never newly selectable) plus every active Department of
  // every Company.
  const workspaceOptions = [
    ...persistedWorkspaces.map((w) => ({ id: w.departmentId, name: w.name, companyName: w.companyName, inactive: w.inactive })),
    ...standaloneWorkspaceOptions.filter((o) => !persistedWorkspaces.some((w) => w.departmentId === o.id)),
  ];
  const workspacesChanged = implementedBy.slice().sort().join(",") !== persistedWorkspaces.map((w) => w.departmentId).sort().join(",");
  // Assignees/Owner eligible in ANY of the selected implementation Workspaces.
  const implementedByKey = implementedBy.slice().sort().join(",");
  useEffect(() => {
    if (implementedBy.length === 0) return;
    setAssignableLoaded(false);
    Promise.all(implementedBy.map((w) => fetch(`/api/users?assignableFor=activity&departmentId=${w}`).then((r) => (r.ok ? r.json() : [])).catch(() => [])))
      .then((lists) => {
        const byId = new Map<string, any>();
        for (const l of lists) if (Array.isArray(l)) for (const u of l) if (!byId.has(u.id)) byId.set(u.id, u);
        setAssignableUsers([...byId.values()]);
        setAssignableLoaded(true);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implementedByKey]);
  const isRequestOrigin = !!selectedProject?.projectRequestId;
  // Purely a non-blocking UI note — see ActivityNewForm's identical
  // derivation for why this is never validated/enforced server-side.
  const dueDateExceedsProjectEnd = !!(dueDate && selectedProject?.endDate && new Date(dueDate) > new Date(selectedProject.endDate));

  // Same derivation as ActivityNewForm — whether the CURRENTLY SELECTED
  // Task Sub Type has no configured cost, requiring a manual Estimated
  // Cost. PATCH /api/activities/[id] independently re-derives this
  // server-side off the database row; never trusted from the client.
  const selectedTaskSubType = taskSubTypes.find((t) => t.id === taskSubTypeId);
  const taskSubTypeNeedsManualCost = !!selectedTaskSubType && selectedTaskSubType.cost === null;

  const handleSubmit = async (e: React.FormEvent) => {
    if (implementedBy.length === 0) {
      e.preventDefault();
      toast.error("Select at least one implementing department.");
      return;
    }
    e.preventDefault();
    if (!title.trim()) {
      toast.error("Title is required");
      return;
    }
    if (expectedStartDate && expectedFinishDate && new Date(expectedFinishDate) < new Date(expectedStartDate)) {
      toast.error("Expected Finish cannot be before Expected Start.");
      return;
    }
    const expectedDaysParsed = parseDurationOverride(expectedDaysManualText);
    if (expectedDaysManualText !== null && (!expectedDaysManualText.trim() || !expectedDaysParsed.ok)) {
      toast.error("Expected Days must be a whole, non-negative number of days.");
      return;
    }
    // Manual value set/changed -> send it; manual -> automatic -> send null
    // (reset); otherwise omit (an automatic value follows date changes
    // server-side, a manual one stays as stored).
    const expectedDaysOverridePayload =
      expectedDaysManualText !== null
        ? !expectedDaysOverridden || expectedDaysParsed.ok && expectedDaysParsed.value !== expectedDays
          ? { expectedDaysOverride: expectedDaysParsed.ok ? expectedDaysParsed.value : null }
          : {}
        : expectedDaysOverridden
        ? { expectedDaysOverride: null }
        : {};
    const actualDaysParsed = parseDurationOverride(actualDaysManualText);
    if (actualDaysManualText !== null && (!actualDaysManualText.trim() || !actualDaysParsed.ok)) {
      toast.error("Total Actual Days must be a whole, non-negative number of days.");
      return;
    }
    if (!isMilestone && startDate && dueDate && new Date(startDate) > new Date(dueDate)) {
      toast.error("Start date cannot be after due date.");
      return;
    }
    // Same rule as Expected Days: manual value set/changed -> send it;
    // manual -> automatic -> send null (reset); otherwise omit.
    const actualDaysOverridePayload =
      actualDaysManualText !== null
        ? !actualDaysOverridden || (actualDaysParsed.ok && actualDaysParsed.value !== actualDays)
          ? { actualDaysOverride: actualDaysParsed.ok ? actualDaysParsed.value : null }
          : {}
        : actualDaysOverridden || actualDaysCalculate
        ? { actualDaysOverride: null }
        : {};
    if (taskSubTypeNeedsManualCost) {
      const parsed = Number(manualEstimatedCost);
      if (!manualEstimatedCost.trim() || !Number.isFinite(parsed) || parsed < 0) {
        toast.error("Enter a valid Estimated Cost — the selected Task Sub Type has no fixed configured cost.");
        return;
      }
    }
    setSaving(true);
    try {
      const res = await fetch(`/api/activities/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          description: description || undefined,
          // "Implemented by" — only when changed; kept associations keep their implementation Sub-department.
          ...(workspacesChanged
            ? { implementationWorkspaces: implementedBy.map((departmentId) => ({ departmentId, subDepartmentId: persistedWorkspaces.find((w) => w.departmentId === departmentId)?.subDepartmentId ?? null })) }
            : {}),
          // Explicit null (not undefined) when cleared — undefined is
          // dropped by JSON.stringify, which would silently leave the
          // activity's existing project untouched instead of making it
          // Standalone.
          projectId: projectId || null,
          // "Department Belongs to" — only for a standalone Activity, only when changed.
          ...(belongsToChanged ? { departmentId: belongsToId } : {}),
          status,
          priority,
          assignedUserIds: selectedUserIds,
          startDate: isMilestone ? (dueDate || undefined) : (startDate || undefined),
          dueDate: dueDate || undefined,
          // progress is not sent — it's derived server-side from status
          // (per-department configurable, never manually editable).
          isMilestone,
          isExtraRequirement,
          isDayToDayTask,
          // Expected Start/Finish — every Activity; explicit null when cleared.
          // The server recalculates Expected Days only when a date actually
          // changes (and never for a request-origin Activity's manual value).
          expectedStartDate: expectedStartDate || null,
          expectedFinishDate: expectedFinishDate || null,
          // Expected Days — every Activity (see expectedDaysOverridePayload).
          ...expectedDaysOverridePayload,
          // Total Actual Days — every Activity (see actualDaysOverridePayload).
          ...actualDaysOverridePayload,
          subDepartmentId: subDepartmentId || null,
          // Task Type (NEW) — required on this route's own schema whenever
          // the key is present at all, so only ever sent when there's a
          // real selection (never `null`/empty — that would just fail
          // validation). Omitted when blank (a legacy Activity that never
          // had one yet and the user hasn't picked one in THIS edit) so an
          // otherwise-unrelated edit is never forced to backfill it.
          taskTypeId: taskTypeId || undefined,
          // Task Sub Type (RENAMED former "Task Type") — optional on edit
          // (unlike initial request-origin creation, which stays strictly
          // required — see createActivitySchema is NOT weakened). Always
          // sent as a full snapshot: an empty field becomes an explicit
          // `null` ("clear it"), never `undefined` ("leave untouched") and
          // never left to collapse to 0/NaN. Sent whenever the block is
          // relevant (current OR newly-selected project is request-origin)
          // so a relink that fills in the metadata in the same request
          // works; otherwise omitted entirely so a normal/manual Project's
          // Activity edit never even mentions these keys.
          // Owner — omitted when unchanged on a manual Activity (so a
          // stored, no-longer-eligible Owner never blocks an unrelated
          // edit); null clears; a new id is validated server-side.
          ...(isRequestOrigin || ownerId !== (storedOwner?.id ?? "") ? { ownerId: ownerId || null } : {}),
          ...(isRequestOrigin || taskSubTypeId
            ? {
                taskSubTypeId: taskSubTypeId || null,
                // Only meaningful when the selected Task Sub Type has no
                // configured cost — the server independently re-derives
                // this and silently ignores it otherwise (the configured
                // cost always wins). Resent even when unchanged, same
                // convention as taskSubTypeId above; the server's own
                // re-snapshot is idempotent when the value hasn't moved.
                ...(taskSubTypeNeedsManualCost ? { manualEstimatedCost: Number(manualEstimatedCost) } : {}),
              }
            : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to update activity");
      }
      // Access is recalculated from the saved Departments: a Department change
      // can remove the editor's only access path — say so and go to the list.
      const stillVisible = await fetch(`/api/activities/${id}`, { cache: "no-store" }).then((r) => r.ok).catch(() => true);
      if (!stillVisible) {
        toast.success("Activity updated. You no longer have access to this activity after the department change.");
        router.push("/activities");
        return;
      }
      toast.success("Activity updated");
      router.push(`/activities/${id}`);
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update activity");
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    // No max-width cap (previously max-w-2xl, then max-w-4xl) — a fixed
    // Tailwind cap always clamps at SOME fixed px value regardless of how
    // much room <main> actually has (measured: 720px of unused width at a
    // 1920px viewport, 1360px at 2560px). Fills whatever <main> gives it
    // instead (page padding is <main>'s own p-4 sm:p-6 in
    // app/(main)/layout.tsx, untouched here) — this form's own internal
    // grids distribute that width proportionally on their own.
    <div className="space-y-6">
      <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Link href="/activities" className="hover:text-foreground">Activities</Link>
        <ChevronRight className="h-4 w-4" />
        <Link href={`/activities/${id}`} className="hover:text-foreground truncate max-w-[200px]">
          {title}
        </Link>
        <ChevronRight className="h-4 w-4" />
        <span className="text-foreground font-medium">Edit</span>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Edit Activity</CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="title">Title *</Label>
              <Input
                id="title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Status</Label>
                <Select value={status} onValueChange={(v) => setStatus(v as ActivityStatus)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {statusOptions.map((s) => (
                      <SelectItem key={s.status} value={s.status}>
                        {s.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label>Priority</Label>
                <Select value={priority} onValueChange={(v) => setPriority(v as ActivityPriority)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.values(ActivityPriority).map((p) => (
                      <SelectItem key={p} value={p}>{p}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Project (with its inline "New" button) and Sub-Department
                grouped in one responsive row — both are
                classification/assignment selects for this Activity.
                Column count adapts to whether Sub-Department is actually
                rendered, so Project never ends up sharing a row with a
                visually empty trailing cell. */}
            {/* Same layout/order as the Project forms: "Department Belongs
                to" (one) then "Implemented by" (one or more) — independent. */}
            {!belongsToPickerShown ? (
              <div className="space-y-2" data-testid="activity-belongs-to-field">
                <Label>Department Belongs to</Label>
                <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm" data-testid="activity-belongs-to-fixed">
                  {projectId === persistedProjectId
                    ? persistedDepartment?.name ?? "The project's department"
                    : selectedProject?.department?.name ?? (selectedProject?.departmentId === activityDepartmentId ? persistedDepartment?.name : null) ?? "The project's department"}
                </div>
                <p className="text-xs text-muted-foreground">
                  {projectId === persistedProjectId
                    ? "The department to which this activity belongs. Changing it for a project activity requires the permission to manage activity departments."
                    : "The department to which this activity belongs — inherited from the selected project."}
                </p>
              </div>
            ) : (
              <div className="space-y-2" data-testid="activity-belongs-to-field">
                <Label htmlFor="activity-belongs-to">
                  Department Belongs to <span className="text-destructive">*</span>
                </Label>
                <WorkspaceCombobox
                  id="activity-belongs-to"
                  workspaces={belongsToOptions}
                  alwaysShowCompany
                  value={belongsToId}
                  onChange={(v) => {
                    setBelongsToId(v);
                    setBelongsToTouched(true);
                  }}
                  disabled={saving || !canChangeBelongsTo}
                  placeholder="Select a department"
                  searchPlaceholder="Search departments…"
                  emptyText="No departments available."
                  noMatchText="No departments match your search."
                />
                <p className="text-xs text-muted-foreground">
                  {canChangeBelongsTo
                    ? "The department to which this activity belongs. Any active department of any company can be selected."
                    : "The department to which this activity belongs. Changing it requires the permission to manage activity departments."}
                </p>
              </div>
            )}

            <div className="space-y-2" data-testid="activity-implemented-by-field">
              <Label htmlFor="activity-implemented-by">
                Implemented by <span className="text-destructive">*</span>
              </Label>
              <WorkspaceMultiSelect
                id="activity-implemented-by"
                options={workspaceOptions}
                alwaysShowCompany
                value={implementedBy}
                onChange={setImplementedBy}
                disabled={saving || !canChangeImplementedBy}
                placeholder="Select departments"
                invalid={implementedBy.length === 0}
                aria-describedby="activity-implemented-by-help"
              />
              <p id="activity-implemented-by-help" className={implementedBy.length === 0 ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {implementedBy.length === 0
                  ? "Select at least one implementing department."
                  : canChangeImplementedBy
                    ? "Select the department(s) responsible for implementing this activity. Any active department of any company can be selected."
                    : "The department(s) responsible for implementing this activity. Changing them requires activity edit rights in the department this activity belongs to, or the permission to manage activity departments."}
              </p>
            </div>

            <div className={`grid grid-cols-1 gap-4 ${subDepartments.length > 0 ? "sm:grid-cols-2" : ""}`}>
              <div className="space-y-2">
                <Label htmlFor="activity-project">Project</Label>
                <div className="flex gap-1.5">
                  <Select value={projectId || ""} onValueChange={setProjectId}>
                    <SelectTrigger id="activity-project">
                      <SelectValue placeholder="Standalone" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="">Standalone</SelectItem>
                      {projects.map((p) => (
                        <SelectItem key={p.id} value={p.id}>{p.title}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1"
                    disabled={!activityDepartmentId || !canCreateProjectInDept || belongsToChanged}
                    title={
                      !activityDepartmentId
                        ? "Select a department first."
                        : belongsToChanged
                        ? "Save the Department Belongs to change first."
                        : !canCreateProjectInDept
                        ? "You don't have permission to create projects in this department."
                        : undefined
                    }
                    onClick={() => setProjectDialogOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Only projects in this activity&apos;s department are listed.
                </p>
              </div>

              {subDepartments.length > 0 && (
                <div className="space-y-2">
                  <Label>Sub-Department (optional)</Label>
                  <Select value={subDepartmentId || "__none__"} onValueChange={(v) => setSubDepartmentId(v === "__none__" ? "" : v)}>
                    <SelectTrigger>
                      <SelectValue placeholder="None" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">None</SelectItem>
                      {subDepartments.map((sd) => (
                        <SelectItem key={sd.id} value={sd.id}>{sd.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="task-type">
                Task Type <span className="text-destructive">*</span>
              </Label>
              <Select value={taskTypeId || "__none__"} onValueChange={(v) => setTaskTypeId(v === "__none__" ? "" : v)}>
                <SelectTrigger id="task-type">
                  <SelectValue placeholder="Select a Task Type…" />
                </SelectTrigger>
                <SelectContent>
                  {/* "__none__" only ever appears for a legacy Activity that
                      predates this field — picking it keeps taskTypeId
                      omitted from the PATCH body (an unrelated edit is
                      never forced to backfill it); choosing a real Task
                      Type here is how such an Activity gets one. */}
                  {!taskTypeId && <SelectItem value="__none__">None (legacy)</SelectItem>}
                  {taskTypes.map((t) => (
                    <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Expected Dates — every Activity (optional on edit). Expected
                Days below: automatic (recalculated by the server when a date
                changes) or manual (kept across date changes) — every origin. */}
            <div className="space-y-4 rounded-lg border p-4 bg-muted/20" data-testid="activity-expected-dates">
              <div>
                <h3 className="text-sm font-semibold">Expected Dates</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Optional planning baseline, shown in the Expected Gantt and Resource Planning views.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="expected-start">Expected Start</Label>
                  <DateInput id="expected-start" value={expectedStartDate} onChange={(e) => setExpectedStartDate(e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="expected-finish">Expected Finish</Label>
                  <DateInput id="expected-finish" value={expectedFinishDate} onChange={(e) => setExpectedFinishDate(e.target.value)} />
                </div>
              </div>
              {/* Same shared duration field as the Project forms. In
                  automatic mode it shows the stored value until a date
                  changes (the server only recalculates on a date change),
                  then the new working-day calculation. */}
              <ProjectDurationField
                id="expected-days"
                label="Expected Days"
                calculatedValue={
                  expectedStartDate === loadedExpectedDates.start && expectedFinishDate === loadedExpectedDates.finish && !expectedDaysOverridden && expectedDays !== null
                    ? expectedDays
                    : workingCalendar && calculateWorkingDays(expectedStartDate || null, expectedFinishDate || null, workingCalendar)
                }
                manualText={expectedDaysManualText}
                onManualTextChange={setExpectedDaysManualText}
                sourceLabel="Expected Start/Finish"
                disabled={saving}
              />
            </div>

            {/* Request-origin-only — only ever shown for an Activity whose
                (current or newly-selected) project originates from a
                Project Request. Every field here is OPTIONAL on edit
                (unlike at initial creation, which stays strictly
                required). */}
            {isRequestOrigin && (
              <div className="space-y-4 rounded-lg border p-4 bg-muted/20">
                <div>
                  <h3 className="text-sm font-semibold">Project Request Setup</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">Metadata from this Activity's request-origin Project.</p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="estimated-cost">Estimated Cost</Label>
                    <Input
                      id="estimated-cost"
                      type="text"
                      inputMode="none"
                      readOnly
                      aria-readonly="true"
                      tabIndex={-1}
                      value={estimatedCost !== null ? `${estimatedCost.toFixed(2)} EUR` : ""}
                      placeholder="Not set"
                      className="cursor-default bg-muted/40"
                    />
                    <p className="text-xs text-muted-foreground">Task Sub Type cost × Expected Days. Calculated automatically.</p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="actual-cost">Actual Cost</Label>
                    <Input
                      id="actual-cost"
                      type="text"
                      inputMode="none"
                      readOnly
                      aria-readonly="true"
                      tabIndex={-1}
                      value={actualCost !== null ? `${actualCost.toFixed(2)} EUR` : ""}
                      placeholder="Not set until completion"
                      className="cursor-default bg-muted/40"
                    />
                    <p className="text-xs text-muted-foreground">Task Sub Type cost × Actual Days. Clears when reopened.</p>
                  </div>
                </div>

                {/* Task Sub Type and Owner grouped in one responsive row —
                    both are simple selects. Task Sub Type can grow taller
                    when its conditional manual-cost sub-field appears;
                    Owner's column just has extra space below it then,
                    the same as any other uneven-height grid row. */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label>Task Sub Type</Label>
                    <Select
                      value={taskSubTypeId || "__none__"}
                      onValueChange={(v) => {
                        setTaskSubTypeId(v === "__none__" ? "" : v);
                        // Switching Task Sub Type always invalidates any
                        // previously-entered/pre-filled manual Estimated
                        // Cost — it must never silently carry over to a
                        // different subtype (fixed-cost or another
                        // null-cost one).
                        setManualEstimatedCost("");
                      }}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder="None" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none__">None</SelectItem>
                        {taskSubTypes.map((t) => (
                          <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {/* Informational preview of what will be (re-)snapshotted
                        if this Activity is saved — never the authoritative
                        value; the server independently re-derives it from
                        the database. */}
                    {historicalCost && historicalCost.taskSubTypeId === taskSubTypeId ? (
                      <p className="text-xs text-muted-foreground" data-testid="activity-task-sub-type-cost">
                        Cost: {historicalCost.cost.toFixed(2)} EUR (historical — closed work keeps its cost)
                      </p>
                    ) : (
                      selectedTaskSubType && selectedTaskSubType.cost !== null && (
                        <p className="text-xs text-muted-foreground" data-testid="activity-task-sub-type-cost">Cost: {selectedTaskSubType.cost.toFixed(2)} EUR</p>
                      )
                    )}
                    {taskSubTypeNeedsManualCost && (
                      <div className="space-y-2 pt-1">
                        <Label htmlFor="manual-estimated-cost">
                          Estimated Cost <span className="text-destructive">*</span>
                        </Label>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">€</span>
                          <Input
                            id="manual-estimated-cost"
                            type="number"
                            min="0"
                            step="0.01"
                            className="pl-7"
                            placeholder="0.00"
                            value={manualEstimatedCost}
                            onChange={(e) => setManualEstimatedCost(e.target.value)}
                          />
                        </div>
                        <p className="text-xs text-muted-foreground">
                          This Task Sub Type has no fixed configured cost — enter the estimated cost for this Activity.
                        </p>
                      </div>
                    )}
                  </div>

                </div>
              </div>
            )}

            {/* Owner — every Activity (manual and standalone too). Options:
                users assignable in a selected Implemented by Department; the
                STORED Owner stays listed (labelled) even if since
                deactivated or no longer eligible, and is kept unless changed. */}
            <div className="space-y-2">
              <Label htmlFor="activity-owner">Owner</Label>
              <Select value={ownerId || "__none__"} onValueChange={(v) => setOwnerId(v === "__none__" ? "" : v)}>
                <SelectTrigger id="activity-owner" data-testid="activity-owner-select">
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none__">None</SelectItem>
                  {storedOwner && !assignableUsers.some((u) => u.id === storedOwner.id) && (
                    <SelectItem value={storedOwner.id}>
                      {storedOwner.name ?? storedOwner.email} {storedOwner.isActive === false ? "(inactive)" : assignableLoaded ? "(not eligible)" : ""}
                    </SelectItem>
                  )}
                  {assignableUsers.map((u) => (
                    <SelectItem key={u.id} value={u.id}>{u.name ?? u.email}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {isRequestOrigin ? "Required for Activities of a Project Request." : "Optional."} Users who can be assigned Activities in a selected Implemented by department.
              </p>
            </div>

            <div className="space-y-2">
              <Label>{isRequestOrigin ? "Related Users" : "Assigned Users"}</Label>
              <p className="text-xs text-muted-foreground">
                Any active user in the organization can be selected.
              </p>
              <SearchableCheckList
                id="activity-assigned-users"
                testId="activity-assigned-users"
                items={[
                  ...activeUsers.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email })),
                  // Current Related Users no longer active — kept (and removable), never new.
                  ...persistedRelatedUsers
                    .filter((p) => !activeUsers.some((u) => u.id === p.id))
                    .map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email, inactive: true })),
                ]}
                selected={selectedUserIds}
                onToggle={toggleUser}
                searchPlaceholder="Search users by name or email…"
                emptyText="No active users found."
                noMatchText={(q) => `No users match "${q}".`}
              />
            </div>

            <div className="flex items-start gap-3 p-3 rounded-md border bg-muted/30">
              <input
                type="checkbox"
                id="isMilestone"
                className="h-4 w-4 mt-0.5 rounded"
                checked={isMilestone}
                onChange={(e) => setIsMilestone(e.target.checked)}
              />
              <div>
                <Label htmlFor="isMilestone" className="cursor-pointer font-medium">Mark as Milestone</Label>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Milestones appear as a diamond marker on the Gantt timeline at a single date.
                </p>
              </div>
            </div>

            <ActivityClassificationFields
              isExtraRequirement={isExtraRequirement}
              isDayToDayTask={isDayToDayTask}
              onExtraRequirementChange={setIsExtraRequirement}
              onDayToDayTaskChange={setIsDayToDayTask}
              disabled={saving}
            />

            {isMilestone ? (
              <div className="space-y-2">
                <Label htmlFor="dueDate">Milestone Date</Label>
                <DateInput
                  id="dueDate"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                />
                {dueDateExceedsProjectEnd && (
                  <p className="text-xs text-amber-700 dark:text-amber-400">
                    This is after the Project&apos;s own end date.
                  </p>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="startDate">Start Date</Label>
                  <DateInput
                    id="startDate"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="dueDate">Due Date</Label>
                  <DateInput
                    id="dueDate"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                  />
                  {dueDateExceedsProjectEnd && (
                    <p className="text-xs text-amber-700 dark:text-amber-400">
                      This is after the Project&apos;s own end date.
                    </p>
                  )}
                </div>
                {/* Total Actual Days — same shared duration field as
                    Expected Days. In automatic mode it shows the stored
                    value until Start/Due changes, then the new working-day
                    calculation (the server recalculates only on a date
                    change). Any status — reopening never clears it. */}
                <div className="sm:col-span-2">
                  <ProjectDurationField
                    id="actual-days"
                    label="Total Actual Days"
                    calculatedValue={
                      startDate === loadedActualDates.start && dueDate === loadedActualDates.due && !actualDaysOverridden && !actualDaysCalculate
                        ? actualDays
                        : workingCalendar && calculateWorkingDays(startDate || null, dueDate || null, workingCalendar)
                    }
                    manualText={actualDaysManualText}
                    onManualTextChange={setActualDaysManualText}
                    sourceLabel="Start/Due Date"
                    disabled={saving || !canEditActualDays}
                  />
                  {!canEditActualDays && (
                    <p className="mt-1 text-xs text-muted-foreground" data-testid="actual-days-readonly">
                      Read-only — changing Total Actual Days requires activity edit rights in an implementing Department. Date changes still recalculate it automatically.
                    </p>
                  )}
                  {canEditActualDays && !actualDaysOverridden && !actualDaysCalculate && actualDaysManualText === null && actualDays === null && startDate && dueDate && startDate === loadedActualDates.start && dueDate === loadedActualDates.due && (
                    <button
                      type="button"
                      data-testid="actual-days-calculate"
                      onClick={() => setActualDaysCalculate(true)}
                      disabled={saving}
                      className="mt-1 text-xs text-primary hover:underline disabled:opacity-50"
                    >
                      No value stored yet — calculate from Start/Due Date
                    </button>
                  )}
                </div>
              </div>
            )}

            {!isMilestone && (
              <div className="space-y-2">
                <Label>Progress</Label>
                {progress === null ? (
                  <p className="text-sm text-amber-700">
                    Configuration required — no progress percentage is configured for this status in this department.
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {progress}% — calculated automatically from status
                  </p>
                )}
              </div>
            )}

            <div className="flex gap-3 pt-2">
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Save Changes
              </Button>
              <Button type="button" variant="outline" onClick={() => router.back()}>
                Cancel
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {activityDepartmentId && (
        <ProjectCreateDialog
          open={projectDialogOpen}
          onOpenChange={setProjectDialogOpen}
          departmentId={activityDepartmentId}
          departmentName={persistedDepartment?.name}
          onCreated={handleProjectCreated}
        />
      )}

      {canDeleteActivity && (
        <Card className="border-destructive/30">
          <CardHeader className="pb-3">
            <CardTitle className="text-sm text-destructive">Danger Zone</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground mb-3">
              Permanently delete this activity. This action cannot be undone.
            </p>
            <ActivityDeleteButton
              activityId={id}
              activityTitle={title}
              projectId={projectId || null}
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
