"use client";

import { SearchableCheckList } from "@/components/shared/searchable-check-list";
import { DateInput } from "@/components/ui/date-input";
import { useState, useEffect, useRef } from "react";
import { calculateWorkingDays } from "@/lib/date-only";
import { useWorkingCalendar } from "@/lib/use-working-calendar";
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
import { ProjectCreateDialog } from "@/components/projects/project-create-dialog";
import { useCreateWithAttachments } from "@/hooks/use-create-with-attachments";
import { PendingAttachmentsField } from "@/components/attachments/pending-attachments-field";
import { PostCreateUploadPanel } from "@/components/attachments/post-create-upload-panel";
import { ActivityClassificationFields } from "@/components/activities/activity-classification-fields";
import { ProjectDurationField, parseDurationOverride } from "@/components/projects/project-duration-field";

// projectRequestId is the canonical, server-resolved provenance signal —
// present on every /api/projects row already (a plain scalar column, never
// select-limited there) — reused here verbatim to show/require the
// request-origin fields below, never a client-invented flag.
interface Project {
  id: string;
  title: string;
  projectRequestId: string | null;
  endDate?: string | null;
  /** The Project's "Department Belongs to" — a Project Activity INHERITS it (POST /api/activities enforces). */
  departmentId?: string | null;
  department?: { id: string; name: string } | null;
  /** Company of the Project's Department (label only). */
  companyName?: string | null;
  /** "Implemented by" of the Project — informational only; an Activity's Workspaces are independent of it. */
  implementationWorkspaces?: { departmentId: string; department: { id: string; name: string; isActive: boolean; company?: { name: string } | null } }[];
}
interface AssignableUser { id: string; name: string | null; email: string }
interface SubDepartmentOption { id: string; name: string }
interface StatusOption { status: ActivityStatus; label: string; color: string }
// The NEW, universally-required classification (see TaskType in
// prisma/schema.prisma) — no cost of its own.
interface TaskTypeOption { id: string; name: string }
// The RENAMED former "Task Type" (see TaskSubType in prisma/schema.prisma)
// — cost is nullable now; `null` means "no fixed configured cost", never
// treated as 0.
interface TaskSubTypeOption { id: string; name: string; cost: number | null }

export interface CreatedActivity {
  id: string;
  title: string;
  projectId: string | null;
  project: { id: string; title: string } | null;
  /** Server-computed: may the creator open the new Activity? (false → nextHref points elsewhere). */
  viewerCanView?: boolean;
  /** Server-computed accessible destination after creation. */
  nextHref?: string;
}

interface ActivityNewFormProps {
  /** Active workspace department — drives which users are shown as eligible assignees; may be null (no workspace resolved yet), matching what POST /api/activities itself falls back to. */
  departmentId: string | null;
  /**
   * "standalone" (default) — the full /activities/new page experience:
   * project list is unscoped (existing behavior, unchanged), success
   * redirects to /activities/{id}.
   * "inline" — embedded in a modal (e.g. from the Ticket create/link flow):
   * `departmentId` is REQUIRED and is always sent explicitly to POST
   * /api/activities (never relies on the active-workspace fallback), the
   * Project choices are scoped to that SAME department only (an activity
   * can never attach to a project from another department — POST
   * /api/activities itself rejects that mismatch; this just never offers
   * the invalid choice), and success calls `onCreated` instead of
   * navigating away.
   */
  mode?: "standalone" | "inline";
  /** Preselects this project — in inline mode, the Ticket's currently-selected project; in standalone mode, the ?projectId= the server page already resolved/validated (see app/(main)/activities/new/page.tsx). Still changeable afterward (the Project selector is never locked); changing it re-derives every Project-dependent field (request-origin block, eligible owner/related-users) from the newly-selected Project, the same way it already does on first load. */
  preselectedProjectId?: string | null;
  /**
   * "Implemented by" options for a STANDALONE Activity — the Workspaces where
   * the user may create Activities (server-resolved). A Project Activity's
   * options are its Project's own implementation Workspaces instead.
   */
  implementationOptions?: { id: string; name: string; companyName?: string | null }[];
  /**
   * Standalone mode only — "Department Belongs to" options: the departments
   * where the user may create Activities (server-resolved, the same set POST
   * /api/activities' resolveDepartmentForCreate accepts), with Company names
   * for same-named departments. Same WorkspaceCombobox as New Project.
   */
  belongsToOptions?: { id: string; name: string; companyName?: string | null }[];
  /** Standalone mode only — initial "Department Belongs to", resolved by the page exactly like New Project's preselection. */
  defaultDepartmentId?: string;
  /**
   * Standalone mode only — server-computed capability sets per department
   * (the form only checks membership; POST routes re-check):
   *  - editableDepartmentIds: effective activity.edit -> this Activity's
   *    Attachments (an upload is authorized by activity.edit in the business
   *    Department OR any implementation Workspace);
   *  - projectCreateDepartmentIds: project.create -> "+ New Project" (the
   *    nested dialog creates into this Activity's Department Belongs to);
   *  - projectEditDepartmentIds: project.edit -> that dialog's Attachments.
   */
  editableDepartmentIds?: string[];
  projectCreateDepartmentIds?: string[];
  projectEditDepartmentIds?: string[];
  /**
   * Inline mode only — whether the current user holds effective activity.edit
   * for the fixed `departmentId` (computed by the caller:
   * ticket-form.tsx/ticket-actions.tsx). Governs the Attachments section;
   * POST /api/activities/[id]/attachments re-checks regardless.
   */
  canUploadAttachments?: boolean | null;
  /**
   * Inline mode only — the user may create here ONLY a Project-linked
   * Activity (Project access + activity.create in another scope; the
   * approved Project-linked rule), not a standalone one (which still needs
   * activity.create in this department). Hides "No project" and requires a
   * Project. UX only — POST /api/activities re-checks regardless.
   */
  requireProject?: boolean;
  /**
   * Standalone mode, preselected Project only — server-computed: the user
   * can't list Projects of the preselected Project's Department (they reach
   * that Project through Audience/Owner access). Skip the list request and
   * load just the preselected Project (GET /api/projects/[id] re-checks).
   */
  projectListUnavailable?: boolean;
  /**
   * Standalone mode only — server-computed: Departments where the user may
   * create a STANDALONE Activity (activity.create there). Outside them only
   * a Project-linked Activity is possible, so "No project" is hidden and a
   * Project is required. Omitted → no restriction (unchanged behaviour).
   */
  standaloneDepartmentIds?: string[];
  /**
   * Inline mode only — called whenever it becomes unsafe (or safe again) to
   * silently dismiss the enclosing dialog via Escape/backdrop-click/close-
   * button: true from the moment the Activity has been created with
   * attachments still pending/failed, until the upload phase is fully
   * resolved. The dialog shell (ActivityCreateDialog) is what actually
   * blocks the close; this form only ever reports the state.
   */
  onLockChange?: (locked: boolean) => void;
  onCreated?: (activity: CreatedActivity) => void;
  onCancel?: () => void;
}

/** Select sentinel for "No owner" (Radix Select forbids an empty value). */
const OWNER_NONE = "__none__";

export function ActivityNewForm({ departmentId, mode = "standalone", preselectedProjectId, implementationOptions = [], belongsToOptions = [], defaultDepartmentId, editableDepartmentIds = [], projectCreateDepartmentIds = [], projectEditDepartmentIds = [], canUploadAttachments = null, requireProject = false, projectListUnavailable: _projectListUnavailable = false, standaloneDepartmentIds, onLockChange, onCreated, onCancel }: ActivityNewFormProps) {
  // "Department Belongs to" — standalone, no Project selected. Independent of
  // "Implemented by" (neither is ever derived from the other), same as Projects.
  const [belongsToId, setBelongsToId] = useState<string>(defaultDepartmentId ?? "");
  const [belongsToError, setBelongsToError] = useState<string | null>(null);
  // An explicit "Department Belongs to" pick is never overwritten by a later
  // Project selection (owner-approved: an Activity may belong to another
  // Department than its Project). Until then a selected Project's own
  // Department is the default.
  const [belongsToTouched, setBelongsToTouched] = useState(false);
  // "Implemented by" — explicit, starts EMPTY (never copied from the
  // business Department or from all of the Project's Workspaces).
  const [implementedBy, setImplementedBy] = useState<string[]>([]);
  const [implementedByError, setImplementedByError] = useState<string | null>(null);
  // "Implemented by" options when the caller didn't pass them (e.g. the
  // inline dialog): every active Department of every Company — the same
  // list GET /api/departments returns (implementation needs no permission
  // in the implementing Department).
  const [fetchedImplementationOptions, setFetchedImplementationOptions] = useState<{ id: string; name: string; companyName?: string | null }[] | null>(null);
  useEffect(() => {
    if (implementationOptions.length > 0) return;
    fetch("/api/departments")
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => setFetchedImplementationOptions(Array.isArray(d) ? d : []))
      .catch(() => setFetchedImplementationOptions([]));
  }, [implementationOptions.length]);
  const router = useRouter();
  const inline = mode === "inline";
  const [saving, setSaving] = useState(false);
  const attachments = useCreateWithAttachments<CreatedActivity>((id) => `/api/activities/${id}`);

  // Reports "safe to silently dismiss the dialog right now" to the inline
  // dialog shell — locked from the moment creation succeeded WITH
  // attachments to upload, until either every upload succeeded or the user
  // explicitly continued. Never fires in standalone mode (no dialog to guard).
  useEffect(() => {
    if (!inline) return;
    onLockChange?.(attachments.createdEntity !== null && attachments.entries.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inline, attachments.createdEntity, attachments.entries.length]);
  const [projects, setProjects] = useState<Project[]>([]);
  // Owner options — eligible in the selected implementation Workspaces (unchanged rule).
  const [assignableUsers, setAssignableUsers] = useState<AssignableUser[]>([]);
  // Related Users options — every ACTIVE user across the organization
  // (GET /api/users: active users only; no Company/Department/membership
  // filter). POST /api/activities re-checks (areActiveRelatedUsers).
  const [relatedUserOptions, setRelatedUserOptions] = useState<AssignableUser[]>([]);
  useEffect(() => {
    fetch("/api/users")
      .then((r) => (r.ok ? r.json() : []))
      .then((u) => setRelatedUserOptions(Array.isArray(u) ? u : []))
      .catch(() => setRelatedUserOptions([]));
  }, []);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  // Applied once `projects` actually contains it (see the effect below) —
  // never set synchronously at mount. Radix Select's hidden native-<select>
  // autofill sync (SelectBubbleInput) can fire a spurious empty-value
  // change event when the controlled value points at an id whose
  // <SelectItem> isn't registered in the DOM yet (true here at mount, since
  // `projects` starts empty and is only populated once the fetch below
  // resolves) — see components/tickets/ticket-form.tsx's identical fix for
  // the full explanation.
  const [projectId, setProjectId] = useState("");
  const [status, setStatus] = useState<ActivityStatus>(ActivityStatus.TODO);
  const [priority, setPriority] = useState<ActivityPriority>(ActivityPriority.MEDIUM);
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [subDepartments, setSubDepartments] = useState<SubDepartmentOption[]>([]);
  const [subDepartmentId, setSubDepartmentId] = useState("");
  const [statusOptions, setStatusOptions] = useState<StatusOption[]>([]);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);

  // Expected Start/Finish — available to EVERY Activity; REQUIRED only when
  // the SELECTED Project originates from a Project Request (see
  // `isRequestOrigin` below, derived from projectId + `projects`).
  const [expectedStartDate, setExpectedStartDate] = useState("");
  const [expectedFinishDate, setExpectedFinishDate] = useState("");
  // Expected Days: null = automatic (working days from the Expected dates);
  // a string = manual override text (sent as expectedDaysOverride).
  const [expectedDaysManualText, setExpectedDaysManualText] = useState<string | null>(null);
  // Total Actual Days — same automatic/manual contract on Start/Due Date
  // (null = automatic; a string = manual override, sent as actualDaysOverride).
  const [actualDaysManualText, setActualDaysManualText] = useState<string | null>(null);
  // Classification — independent, optional, unchecked by default.
  const [isExtraRequirement, setIsExtraRequirement] = useState(false);
  const [isDayToDayTask, setIsDayToDayTask] = useState(false);
  // Request-origin-only — only ever shown/required for a request-origin Project.
  const [ownerId, setOwnerId] = useState("");
  // Task Type (NEW, required for every Activity — not just request-origin).
  const [taskTypeId, setTaskTypeId] = useState("");
  const [taskTypes, setTaskTypes] = useState<TaskTypeOption[]>([]);
  // Task Sub Type (RENAMED former "Task Type" — request-origin-only, same
  // optional-elsewhere semantics as before this rename).
  const [taskSubTypeId, setTaskSubTypeId] = useState("");
  const [taskSubTypes, setTaskSubTypes] = useState<TaskSubTypeOption[]>([]);
  // Only meaningful (and only ever rendered) when the selected Task Sub
  // Type has NO configured cost (cost === null, e.g. "Others"/
  // "External") — this Activity's own manually-entered effective cost,
  // independent of the Task Sub Type reference-data record (never writes
  // back to TaskSubType.cost). Cleared whenever the Task Sub Type
  // selection changes, so a stale value from a PREVIOUS null-cost
  // selection can never silently apply to a newly-selected one.
  const [manualEstimatedCost, setManualEstimatedCost] = useState("");

  // The Activity's business Department ("Department Belongs to"):
  //  - inline (Ticket flow): fixed to the caller's department, unchanged;
  //  - standalone: the explicit Belongs-to selection — any active Department
  //    of any Company. A SELECTED Project's Department is only the DEFAULT
  //    (until the user picks one); an explicit pick is kept and sent, and
  //    POST /api/activities persists it (owner-approved: an Activity may
  //    belong to another Department than its Project).
  //  - The Project selector is not scoped by Department — it offers every
  //    Project the user may create Activities in (any Department / Company,
  //    incl. Audience / request-origin Owner access).
  const selectedProjectForDepartment = projectId ? projects.find((p) => p.id === projectId) ?? null : null;
  // Inline (Ticket flow): unchanged — the selected Project's Department, else
  // the Ticket's. Standalone: the explicit Belongs-to selection (defaulted
  // from the selected Project until the user picks one; never overwritten).
  const effectiveDepartmentId: string | null = inline
    ? selectedProjectForDepartment?.departmentId ?? departmentId
    : belongsToId || selectedProjectForDepartment?.departmentId || null;
  // "No project" is offered only where a STANDALONE Activity is allowed.
  const projectRequired = inline
    ? requireProject
    : !!standaloneDepartmentIds && (standaloneDepartmentIds.length === 0 || (!!belongsToId && !standaloneDepartmentIds.includes(belongsToId)));

  // Reference data (department-independent).
  useEffect(() => {
    Promise.all([
      fetch("/api/task-types").then((r) => (r.ok ? r.json() : [])),
      fetch("/api/task-sub-types").then((r) => (r.ok ? r.json() : [])),
    ])
      .then(([taskTypeOptions, taskSubTypeOptions]) => {
        setTaskTypes(Array.isArray(taskTypeOptions) ? taskTypeOptions : []);
        setTaskSubTypes(Array.isArray(taskSubTypeOptions) ? taskSubTypeOptions : []);
      })
      .catch(() => {});
  }, []);

  // Project options — every Project the user may create an Activity in
  // (GET /api/activities/creatable-projects: operational Project access +
  // effective activity.create, the canCreateActivityInProject rule; read-only
  // visibility grants never qualify). Not scoped by Department or by the
  // header's workspace. A preselected Project outside the first page is
  // loaded by id through the same endpoint (so it is only ever shown if
  // eligible). POST /api/activities revalidates on submit.
  const [projectsState, setProjectsState] = useState<"loading" | "ready" | "error">("loading");
  const toProject = (p: any): Project => ({
    id: p.id,
    title: p.title,
    projectRequestId: p.projectRequestId ?? null,
    endDate: p.endDate ?? null,
    departmentId: p.departmentId ?? null,
    department: p.department ? { id: p.department.id, name: p.department.name } : null,
    companyName: p.companyName ?? null,
    implementationWorkspaces: p.implementationWorkspaces ?? [],
  });
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setProjectsState("loading");
      const res = await fetch("/api/activities/creatable-projects?take=200").catch(() => null);
      const body = res && res.ok ? await res.json().catch(() => null) : null;
      if (cancelled) return;
      if (!body) {
        setProjectsState("error");
        return;
      }
      let list: Project[] = Array.isArray(body.projects) ? body.projects.map(toProject) : [];
      if (preselectedProjectId && !list.some((x) => x.id === preselectedProjectId)) {
        const one = await fetch(`/api/activities/creatable-projects?projectId=${encodeURIComponent(preselectedProjectId)}`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (cancelled) return;
        if (Array.isArray(one?.projects) && one.projects[0]) list = [...list, toProject(one.projects[0])];
      }
      setProjects((prev) => {
        // Keep anything added meanwhile (a just-created Project, remote search hits).
        const byId = new Map(list.map((x) => [x.id, x]));
        for (const x of prev) if (!byId.has(x.id)) byId.set(x.id, x);
        return Array.from(byId.values());
      });
      setProjectsState("ready");
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselectedProjectId]);
  // Server-side search beyond the first page; hits are merged into `projects`
  // so a selected result is a known Project (Department inheritance, Expected
  // date rules).
  const searchCreatableProjects = async (q: string) => {
    const r = await fetch(`/api/activities/creatable-projects?take=50&q=${encodeURIComponent(q)}`);
    const body = r.ok ? await r.json() : null;
    const found: Project[] = Array.isArray(body?.projects) ? body.projects.map(toProject) : [];
    if (found.length) setProjects((prev) => [...prev, ...found.filter((f) => !prev.some((x) => x.id === f.id))]);
    return found.map(projectOption);
  };
  const projectOption = (p: Project) => ({
    id: p.id,
    name: p.title,
    companyName: p.companyName ?? null,
    detail: [p.department?.name, p.companyName].filter(Boolean).join(" · ") || null,
  });
  // Standalone: a selected Project's Department becomes the DEFAULT
  // "Department Belongs to" — still editable, and an explicit pick is kept.
  useEffect(() => {
    if (!inline && !belongsToTouched && selectedProjectForDepartment?.departmentId && selectedProjectForDepartment.departmentId !== belongsToId) {
      setBelongsToId(selectedProjectForDepartment.departmentId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inline, selectedProjectForDepartment?.departmentId]);
  const belongsToChoices = (() => {
    const base = belongsToOptions.map((d) => ({ id: d.id, name: d.name, companyName: d.companyName ?? null }));
    const sp = selectedProjectForDepartment;
    if (sp?.departmentId && !base.some((d) => d.id === sp.departmentId)) {
      base.push({ id: sp.departmentId, name: sp.department?.name ?? "Project department", companyName: sp.companyName ?? null });
    }
    return base;
  })();

  // Applies the preselected Project only once it's confirmed present in
  // `projects` — see the `projectId` state's own doc comment above for why
  // this can't just be the state's initial value.
  useEffect(() => {
    if (preselectedProjectId && projects.some((p) => p.id === preselectedProjectId)) {
      setProjectId(preselectedProjectId);
    }
  }, [projects, preselectedProjectId]);

  // Same deferred/pending-selection pattern as the Ticket inline creation
  // flow (components/tickets/ticket-form.tsx) — reused verbatim, not
  // reimplemented: a just-created Project can't be selected in the SAME
  // commit as adding it to `projects`, since Radix Select's hidden
  // native-<select> autofill sync (SelectBubbleInput) can fire a spurious
  // empty-value change event when the value points at an id whose
  // <SelectItem> isn't registered in the DOM yet. Applying the selection
  // only once the item is confirmed present in `projects` guarantees the
  // <SelectItem> already exists.
  const [pendingProjectSelection, setPendingProjectSelection] = useState<string | null>(null);
  useEffect(() => {
    if (pendingProjectSelection && projects.some((p) => p.id === pendingProjectSelection)) {
      setProjectId(pendingProjectSelection);
      setPendingProjectSelection(null);
    }
  }, [projects, pendingProjectSelection]);

  const handleProjectCreated = (project: { id: string; title: string }) => {
    // Always a manual creation (the nested "+ New Project" dialog has no
    // request-origin path of its own) — projectRequestId is genuinely null
    // here, never a placeholder. Created INTO this Activity's Department
    // Belongs to (the dialog's fixed department).
    const createdIn = effectiveDepartmentId;
    const createdInName = belongsToOptions.find((d) => d.id === createdIn)?.name ?? "";
    setProjects((prev) => (prev.some((p) => p.id === project.id) ? prev : [...prev, { id: project.id, title: project.title, projectRequestId: null, departmentId: createdIn, department: createdIn ? { id: createdIn, name: createdInName } : null }]));
    setPendingProjectSelection(project.id);
    // Its "Implemented by" Workspaces (the Activity's options) — loaded from
    // the server rather than guessed from the dialog's form state.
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

  // The ONLY place this is decided — a plain derived value from the
  // currently SELECTED Project's own server-resolved projectRequestId,
  // never a flag this form invents or sends. POST /api/activities
  // independently re-derives the identical rule server-side from the
  // Project row itself; this only drives which fields the UI shows/
  // requires client-side.
  const selectedProject = projects.find((p) => p.id === projectId);
  // Inline only — the fixed department's display name.
  const effectiveDepartmentName = inline ? [...belongsToOptions, ...(fetchedImplementationOptions ?? [])].find((d) => d.id === departmentId)?.name ?? null : null;

  // Department-dependent form data (Sub-Departments, the department's own
  // Activity statuses) — reloaded whenever the effective department changes.
  useEffect(() => {
    setSubDepartmentId("");
    if (!effectiveDepartmentId) {
      setSubDepartments([]);
      setStatusOptions([]);
      return;
    }
    let cancelled = false;
    Promise.all([
      fetch(`/api/departments/${effectiveDepartmentId}/sub-departments`).then((r) => (r.ok ? r.json() : [])).catch(() => []),
      fetch(`/api/departments/${effectiveDepartmentId}/activity-statuses`).then((r) => (r.ok ? r.json() : [])).catch(() => []),
    ]).then(([sd, statuses]) => {
      if (cancelled) return;
      setSubDepartments(Array.isArray(sd) ? sd : []);
      const options: StatusOption[] = Array.isArray(statuses) ? statuses.map((row: any) => ({ status: row.status, label: row.label, color: row.color })) : [];
      setStatusOptions(options);
      // Default to the department's own lowest-sortOrder enabled status
      // (e.g. its own "To Do" equivalent) instead of the raw enum's TODO —
      // a department that renamed/reordered its statuses gets the right
      // default, not a fixed guess.
      if (options.length > 0) setStatus(options[0].status);
    });
    return () => {
      cancelled = true;
    };
  }, [effectiveDepartmentId]);
  // "Implemented by" options: every active Department of every Company —
  // with or without a Project (Activity implementation is independent of the
  // Project's own Workspaces).
  const workspaceOptions = (implementationOptions.length > 0 ? implementationOptions : fetchedImplementationOptions ?? []).map((o) => ({ id: o.id, name: o.name, companyName: (o as { companyName?: string | null }).companyName ?? null }));
  // No auto-assignment: Implemented by starts empty (as before) and is never
  // narrowed or rewritten when the Project changes.
  // Assignees/Owner are eligible in ANY selected implementation Workspace.
  const implementedByKey = implementedBy.slice().sort().join(",");
  useEffect(() => {
    if (implementedBy.length === 0) {
      setAssignableUsers([]);
      setOwnerId("");
      return;
    }
    Promise.all(implementedBy.map((w) => fetch(`/api/users?assignableFor=activity&departmentId=${w}`).then((r) => (r.ok ? r.json() : [])).catch(() => [])))
      .then((lists) => {
        const byId = new Map<string, AssignableUser>();
        for (const l of lists) if (Array.isArray(l)) for (const u of l) if (!byId.has(u.id)) byId.set(u.id, u);
        const users = [...byId.values()];
        setAssignableUsers(users);
        // An Owner no longer eligible in the selected Implemented by
        // Departments is cleared (the server would reject it anyway).
        setOwnerId((prev) => (prev && !users.some((u) => u.id === prev) ? "" : prev));
      })
      .catch(() => setAssignableUsers([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implementedByKey]);
  const isRequestOrigin = !!selectedProject?.projectRequestId;
  // Purely a non-blocking UI note — never validated/enforced server-side
  // (an Activity's own dueDate is intentionally independent of its
  // Project's endDate; see lib/overdue.ts, which never cross-references
  // the two). Only ever shown, never required to be acknowledged.
  const dueDateExceedsProjectEnd = !!(dueDate && selectedProject?.endDate && new Date(dueDate) > new Date(selectedProject.endDate));
  const selectedTaskSubType = taskSubTypes.find((t) => t.id === taskSubTypeId);
  // Whether the CURRENTLY selected Task Sub Type has no fixed configured
  // cost — the one condition that makes the manual Estimated Cost field
  // relevant at all. `false` while nothing is selected yet.
  const taskSubTypeNeedsManualCost = !!selectedTaskSubType && selectedTaskSubType.cost === null;
  // Working days, same canonical calculation the server persists (lib/date-only.ts).
  const workingCalendar = useWorkingCalendar();
  const previewExpectedDays = workingCalendar && calculateWorkingDays(expectedStartDate, expectedFinishDate, workingCalendar);
  // The Expected Days this Activity will be created with — the manual value
  // when overridden (and valid), otherwise the working-day calculation.
  const expectedDaysParsed = parseDurationOverride(expectedDaysManualText);
  const previewActualDays = workingCalendar && calculateWorkingDays(startDate || null, dueDate || null, workingCalendar);
  const actualDaysParsed = parseDurationOverride(actualDaysManualText);
  const finalExpectedDays = expectedDaysManualText !== null ? (expectedDaysParsed.ok ? expectedDaysParsed.value : null) : previewExpectedDays;
  // The effective per-unit cost this Activity would snapshot — the
  // configured cost when one exists, otherwise whatever the user has
  // typed into the manual field so far (parsed defensively; an invalid/
  // empty manual entry simply yields no preview, never a fabricated 0).
  const effectiveUnitCost = selectedTaskSubType
    ? selectedTaskSubType.cost !== null
      ? selectedTaskSubType.cost
      : manualEstimatedCost.trim() !== "" && Number.isFinite(Number(manualEstimatedCost))
      ? Number(manualEstimatedCost)
      : null
    : null;
  // Client-side PREVIEW only (same convention as previewExpectedDays above)
  // — POST /api/activities independently computes and returns the
  // authoritative Estimated Cost (taskSubTypeCost × expectedDays) via
  // computeActivityFinancials; this never gets sent, only shown ahead of
  // creation so the number isn't a total surprise. No resolvable unit
  // cost (configured or manual) means no preview at all — NEVER treated
  // as a 0 cost.
  const previewEstimatedCost = effectiveUnitCost !== null && finalExpectedDays !== null ? effectiveUnitCost * finalExpectedDays : null;

  // Attachments: inline uses the caller's value. Standalone: activity.edit in
  // the business Department OR any selected implementation Workspace (the
  // canEditActivity rule the attachments route re-checks); `null` (neutral,
  // not a denial) until any department is selected.
  const attachmentScope = [effectiveDepartmentId, ...implementedBy].filter((id): id is string => !!id);
  const canUploadActivityAttachments: boolean | null = inline
    ? canUploadAttachments
    : attachmentScope.length === 0
    ? null
    : attachmentScope.some((id) => editableDepartmentIds.includes(id));
  const canCreateProject = !!effectiveDepartmentId && projectCreateDepartmentIds.includes(effectiveDepartmentId);
  const canUploadProjectAttachments = !!effectiveDepartmentId && projectEditDepartmentIds.includes(effectiveDepartmentId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      toast.error("Title is required");
      return;
    }
    if (inline && !departmentId) {
      toast.error("No department resolved for this activity.");
      return;
    }
    if (projectRequired && !projectId) {
      return toast.error("Select a project. You can create activities in this department only inside a Project.");
    }
    if (!effectiveDepartmentId) {
      if (!inline) setBelongsToError("Select the department this activity belongs to.");
      return toast.error("Select the department this activity belongs to.");
    }
    // Task Type is REQUIRED for every Activity, manual or request-origin
    // alike — client-side UX guard only, POST /api/activities
    // independently enforces this server-side regardless.
    if (!taskTypeId) return toast.error("Select a Task Type.");
    if (implementedBy.length === 0) {
      setImplementedByError("Select at least one implementing department.");
      return toast.error("Select at least one implementing department.");
    }
    // Client-side UX guard only — POST /api/activities independently
    // re-derives isRequestOrigin from the Project row itself and enforces
    // the identical requirement; this just avoids a round-trip for the
    // obvious case.
    // Same rule as the server (finish >= start once both are set) — for every Activity.
    if (expectedStartDate && expectedFinishDate && new Date(expectedFinishDate) < new Date(expectedStartDate)) {
      return toast.error("Expected Finish cannot be before Expected Start.");
    }
    if (expectedDaysManualText !== null && !expectedDaysParsed.ok) {
      return toast.error("Expected Days must be a whole, non-negative number of days.");
    }
    if (startDate && dueDate && new Date(startDate) > new Date(dueDate)) {
      return toast.error("Start date cannot be after due date.");
    }
    if (actualDaysManualText !== null && (!actualDaysManualText.trim() || !actualDaysParsed.ok)) {
      return toast.error("Total Actual Days must be a whole, non-negative number of days.");
    }
    if (isRequestOrigin) {
      if (!expectedStartDate) return toast.error("Expected Start is required for an Activity under a request-origin Project.");
      if (!expectedFinishDate) return toast.error("Expected Finish is required for an Activity under a request-origin Project.");
      if (!taskSubTypeId) return toast.error("Select a Task Sub Type.");
      if (taskSubTypeNeedsManualCost) {
        const n = Number(manualEstimatedCost);
        if (manualEstimatedCost.trim() === "" || !Number.isFinite(n) || n < 0) {
          return toast.error("Enter a valid Estimated Cost — the selected Task Sub Type has no fixed configured cost.");
        }
      }
      if (!ownerId) return toast.error("Select an Owner.");
    }
    setSaving(true);
    try {
      // Two-step architecture: create the Activity first (unchanged
      // request/route), THEN — only once it has a real, server-issued id —
      // upload any selected attachments through the existing protected
      // POST /api/activities/[id]/attachments route. Never the reverse,
      // never a client-generated id, never a multipart create request.
      const { entity: activity, allUploaded } = await attachments.submit(async () => {
        const res = await fetch("/api/activities", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title,
            description: description || undefined,
            projectId: projectId || undefined,
            status,
            priority,
            assignedUserIds: selectedUserIds,
            startDate: startDate || undefined,
            dueDate: dueDate || undefined,
            subDepartmentId: subDepartmentId || undefined,
            // Always explicit — never the active-workspace fallback (which
            // is undefined under "All Workspaces"): the Belongs-to selection
            // (standalone), the Project's own department (inherited), or the
            // Ticket's department (inline).
            departmentId: effectiveDepartmentId,
            implementationWorkspaces: implementedBy.map((id) => ({ departmentId: id })),
            taskTypeId,
            // Optional for every Activity (required above only for request-origin).
            expectedStartDate: expectedStartDate || undefined,
            expectedFinishDate: expectedFinishDate || undefined,
            // Manual Expected Days only when overridden; otherwise the server
            // calculates the working days itself.
            ...(expectedDaysManualText !== null && expectedDaysParsed.ok && expectedDaysParsed.value !== null ? { expectedDaysOverride: expectedDaysParsed.value } : {}),
            ...(actualDaysManualText !== null && actualDaysParsed.ok && actualDaysParsed.value !== null ? { actualDaysOverride: actualDaysParsed.value } : {}),
            isExtraRequirement,
            isDayToDayTask,
            // Owner — optional for manual Activities, sent only when chosen.
            ...(ownerId ? { ownerId } : {}),
            ...(isRequestOrigin
              ? {
                  taskSubTypeId,
                  ...(taskSubTypeNeedsManualCost ? { manualEstimatedCost: Number(manualEstimatedCost) } : {}),
                }
              : {}),
          }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error ?? "Failed to create activity");
        }
        return res.json();
      });
      toast.success(
        activity.viewerCanView === false
          ? "Activity created. You don't have permission to view it, so you weren't taken to it."
          : "Activity created"
      );
      if (allUploaded) {
        // No attachments selected, or every upload succeeded. Inline: call
        // onCreated (the Ticket-linking callback) exactly once, now — never
        // before uploads finished. Standalone: navigate immediately, exactly
        // like this form always has. A partial/total upload failure instead
        // falls through to the PostCreateUploadPanel rendered below; inline
        // waits there for Retry/Continue before ever calling onCreated,
        // standalone waits for Continue before navigating.
        if (inline) {
          onCreated?.({ id: activity.id, title: activity.title, projectId: activity.projectId ?? null, project: activity.project ?? null });
        } else {
          router.push(activity.nextHref ?? `/activities/${activity.id}`);
        }
      }
    } catch (error: any) {
      toast.error(error.message ?? "Failed to create activity");
    } finally {
      setSaving(false);
    }
  };

  // The Activity already exists (create succeeded) and had attachments to
  // upload — the ORIGINAL form is never shown again from this point on
  // (nothing left to resubmit against), only upload progress + Retry/
  // Continue. On a fully successful upload this branch is never reached at
  // all: handleSubmit above navigates away directly.
  if (attachments.createdEntity && attachments.entries.length > 0) {
    const finish = () => {
      if (inline) {
        // Exactly once — this is the ONLY place inline's onCreated fires
        // from the panel (Continue, or a fully-successful Retry below).
        onCreated?.(attachments.createdEntity!);
      } else {
        router.push(attachments.createdEntity!.nextHref ?? `/activities/${attachments.createdEntity!.id}`);
      }
    };
    return (
      <PostCreateUploadPanel
        entityLabel="Activity"
        entries={attachments.entries}
        uploading={attachments.phase === "uploading"}
        onRetryFailed={async () => {
          const { allUploaded } = await attachments.retryFailed();
          // Canonical rule, identical in both modes: a Retry that clears
          // every remaining failure finishes automatically (same as the
          // initial upload's own "all succeeded" path in handleSubmit) —
          // the panel (and its Continue button) exists only to let the
          // user proceed EARLY while a failure still remains.
          if (allUploaded) finish();
        }}
        onContinue={finish}
      />
    );
  }

  return (
    // Standalone: no max-width cap (previously max-w-2xl) — same rationale
    // as app/(main)/projects/new/page.tsx's own comment: a fixed cap always
    // clamps regardless of how much room <main> actually has, wasting up
    // to ~1584px at a 2560px viewport. Inline mode is unaffected (and
    // untouched) — it's embedded in a Dialog that sizes itself, never this
    // page-level container.
    <div className={inline ? "" : "space-y-6"}>
      {!inline && (
        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <Link href="/activities" className="hover:text-foreground">Activities</Link>
          <ChevronRight className="h-4 w-4" />
          <span className="text-foreground font-medium">New Activity</span>
        </div>
      )}

      <Card className={inline ? "border-none shadow-none" : undefined}>
        {!inline && (
          <CardHeader>
            <CardTitle>Create Activity</CardTitle>
          </CardHeader>
        )}
        <CardContent className={inline ? "px-0" : undefined}>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="title">Title *</Label>
              <Input
                id="title"
                placeholder="Activity title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                placeholder="Describe the activity..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="activity-status">Status</Label>
                <Select value={status} onValueChange={(v) => setStatus(v as ActivityStatus)}>
                  <SelectTrigger id="activity-status">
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

            {/* Multi-Workspace: two independent concepts, same layout/order as
                the Project form — "Department Belongs to" (business
                ownership, one) then "Implemented by" (one or more). */}
            {inline ? (
              // Fixed to the Ticket's department (same as the inline Project form).
              <div className="space-y-2" data-testid="activity-belongs-to-field">
                <Label>Department Belongs to</Label>
                <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm" data-testid="activity-belongs-to-fixed">
                  {effectiveDepartmentName ?? "This ticket's department"}
                </div>
                <p className="text-xs text-muted-foreground">The department to which this activity belongs.</p>
              </div>
            ) : (
              <div className="space-y-2" data-testid="activity-belongs-to-field">
                <Label htmlFor="activity-belongs-to">
                  Department Belongs to <span className="text-destructive">*</span>
                </Label>
                <WorkspaceCombobox
                  id="activity-belongs-to"
                  workspaces={belongsToChoices}
                  alwaysShowCompany
                  value={belongsToId}
                  onChange={(id) => {
                    setBelongsToId(id);
                    setBelongsToTouched(true);
                    if (id) setBelongsToError(null);
                  }}
                  placeholder="Select a department"
                  searchPlaceholder="Search departments…"
                  emptyText="No departments available."
                  noMatchText="No departments match your search."
                />
                <p className={belongsToError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                  {belongsToError ??
                    (selectedProjectForDepartment && !belongsToTouched && belongsToId === selectedProjectForDepartment.departmentId
                      ? "Defaults to the selected project's department. You can choose any active department of any company."
                      : "The department to which this activity belongs. Any active department of any company can be selected.")}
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
                onChange={(ids) => {
                  setImplementedBy(ids);
                  if (ids.length) setImplementedByError(null);
                }}
                placeholder="Select departments"
                invalid={!!implementedByError}
                aria-describedby="activity-implemented-by-help"
              />
              <p id="activity-implemented-by-help" className={implementedByError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {implementedByError ?? "Select the department(s) responsible for implementing this activity. Any active department of any company can be selected."}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="activity-project">{projectRequired ? "Project" : "Project (optional)"}</Label>
              <div className="flex gap-1.5">
                <div className="flex-1 min-w-0" data-testid="activity-project-picker">
                  <WorkspaceCombobox
                    id="activity-project"
                    workspaces={[...(projectRequired ? [] : [{ id: "", name: "No project (standalone)" }]), ...projects.map(projectOption)]}
                    value={projectId}
                    onChange={setProjectId}
                    remoteSearch={searchCreatableProjects}
                    placeholder={projectRequired ? "Select a project" : "No project (standalone)"}
                    searchPlaceholder="Search projects…"
                    emptyText={projectsState === "loading" ? "Loading projects…" : projectsState === "error" ? "Couldn't load projects. Reload the page to try again." : "No projects available."}
                    noMatchText="No projects match your search."
                  />
                </div>
                {/*
                  Only offered in standalone mode. The inline mode
                  (ActivityCreateDialog, used from the Ticket create/link
                  flows) is already a Dialog itself — nesting a second
                  Project-create Dialog inside it would require the same
                  dialog-swap treatment the Ticket flow uses for its OWN
                  nested dialogs, and Part A of this task only specifies
                  /activities/new and Edit Activity, not a third nesting
                  level under Tickets. See the final report.
                */}
                {!inline && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 gap-1"
                    disabled={!effectiveDepartmentId || !canCreateProject}
                    title={
                      !effectiveDepartmentId
                        ? "Select a department first."
                        : !canCreateProject
                        ? "You don't have permission to create projects in this department."
                        : undefined
                    }
                    onClick={() => setProjectDialogOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New
                  </Button>
                )}
              </div>
              {!inline && (
                <p className="text-xs text-muted-foreground" data-testid="activity-project-help">
                  {projectRequired && !projectId
                    ? "You can't create a standalone activity in this department — select a project. The activity inherits the project's department."
                    : "Projects you can add activities to, from any department or company. The activity inherits the project's department."}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="task-type">
                Task Type <span className="text-destructive">*</span>
              </Label>
              <Select value={taskTypeId} onValueChange={setTaskTypeId}>
                <SelectTrigger id="task-type">
                  <SelectValue placeholder="Select a Task Type…" />
                </SelectTrigger>
                <SelectContent>
                  {taskTypes.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {t.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {subDepartments.length > 0 && (
              <div className="space-y-2">
                <Label htmlFor="activity-sub-department">Sub-Department (optional)</Label>
                <Select value={subDepartmentId || "__none__"} onValueChange={(v) => setSubDepartmentId(v === "__none__" ? "" : v)}>
                  <SelectTrigger id="activity-sub-department">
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

            {/* Expected Dates — every Activity. Required (marked *) only
                under a request-origin Project; optional otherwise. Expected
                Days is a preview of the server's own working-day calculation. */}
            <div className="space-y-4 rounded-lg border p-4 bg-muted/20" data-testid="activity-expected-dates">
              <div>
                <h3 className="text-sm font-semibold">Expected Dates</h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {isRequestOrigin
                    ? "Required for Activities created under a Project that originated from a Project Request."
                    : "Optional planning baseline, shown in the Expected Gantt and Resource Planning views."}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="expected-start">
                    Expected Start {isRequestOrigin && <span className="text-destructive">*</span>}
                  </Label>
                  <DateInput id="expected-start" value={expectedStartDate} onChange={(e) => setExpectedStartDate(e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="expected-finish">
                    Expected Finish {isRequestOrigin && <span className="text-destructive">*</span>}
                  </Label>
                  <DateInput id="expected-finish" value={expectedFinishDate} onChange={(e) => setExpectedFinishDate(e.target.value)} />
                </div>
              </div>

              {/* Same shared duration field as the Project forms: shows the
                  working-day calculation; typing switches to a manual value
                  (kept across later date changes); "Reset" returns to it. */}
              <ProjectDurationField
                id="expected-days"
                label="Expected Days"
                calculatedValue={previewExpectedDays}
                manualText={expectedDaysManualText}
                onManualTextChange={setExpectedDaysManualText}
                sourceLabel="Expected Start/Finish"
                disabled={saving}
              />
            </div>

            {/* Request-origin-only — only ever shown when the SELECTED
                Project itself originates from a Project Request (see
                isRequestOrigin above). A normal/manual Project's Activity
                creation never sees this block at all. */}
            {isRequestOrigin && (
              <div className="space-y-4 rounded-lg border p-4 bg-muted/20">
                <div>
                  <h3 className="text-sm font-semibold">Project Request Setup</h3>
                  <p className="text-xs text-muted-foreground mt-0.5">Required for Activities created under a Project that originated from a Project Request.</p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="task-sub-type">
                    Task Sub Type <span className="text-destructive">*</span>
                  </Label>
                  <Select
                    value={taskSubTypeId}
                    onValueChange={(value) => {
                      setTaskSubTypeId(value);
                      // Switching Task Sub Type always invalidates any
                      // previously-entered manual Estimated Cost — it must
                      // never silently carry over to a different subtype
                      // (fixed-cost or another null-cost one).
                      setManualEstimatedCost("");
                    }}
                  >
                    <SelectTrigger id="task-sub-type">
                      <SelectValue placeholder="Select a Task Sub Type…" />
                    </SelectTrigger>
                    <SelectContent>
                      {taskSubTypes.map((t) => (
                        <SelectItem key={t.id} value={t.id}>
                          {t.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {/* Informational only — never the authoritative value;
                      the server independently loads the Task Sub Type and
                      snapshots ITS OWN current cost at creation time. */}
                  {selectedTaskSubType && selectedTaskSubType.cost !== null && (
                    <p className="text-xs text-muted-foreground">
                      Cost: {selectedTaskSubType.cost.toFixed(2)} EUR
                    </p>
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

                <div className="space-y-2">
                  <Label htmlFor="estimated-cost">Estimated Cost</Label>
                  <Input
                    id="estimated-cost"
                    type="text"
                    inputMode="none"
                    readOnly
                    aria-readonly="true"
                    tabIndex={-1}
                    value={previewEstimatedCost !== null ? `${previewEstimatedCost.toFixed(2)} EUR` : ""}
                    placeholder="Select a Task Sub Type (with a configured cost) and both dates to calculate"
                    className="cursor-default bg-muted/40"
                  />
                  <p className="text-xs text-muted-foreground">Task Sub Type cost × Expected Days. Calculated automatically.</p>
                </div>

              </div>
            )}

            {/* Owner — every Activity. Required only for a request-origin
                Project; optional (never auto-assigned) otherwise. Options:
                users assignable to Activities in a selected Implemented by
                Department (re-validated server-side). */}
            <div className="space-y-2">
              <Label htmlFor="owner">
                Owner {isRequestOrigin && <span className="text-destructive">*</span>}
              </Label>
              <Select value={ownerId || OWNER_NONE} onValueChange={(v) => setOwnerId(v === OWNER_NONE ? "" : v)}>
                <SelectTrigger id="owner" data-testid="activity-owner-select">
                  <SelectValue placeholder="Select an owner…" />
                </SelectTrigger>
                <SelectContent>
                  {!isRequestOrigin && <SelectItem value={OWNER_NONE}>No owner</SelectItem>}
                  {assignableUsers.map((u) => (
                    <SelectItem key={u.id} value={u.id}>
                      {u.name ?? u.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {implementedBy.length === 0 ? "Select an Implemented by department first." : isRequestOrigin ? "Required for Activities of a Project Request." : "Optional."} Users who can be assigned Activities in a selected Implemented by department.
              </p>
            </div>

            <div className="space-y-2">
              <Label>{isRequestOrigin ? "Related Users" : "Assigned Users"}</Label>
              <p className="text-xs text-muted-foreground">
                {isRequestOrigin ? "Optional — Related Users can also be added or changed later. Any active user in the organization can be selected." : "Any active user in the organization can be selected."}
              </p>
              <SearchableCheckList
                id="activity-assigned-users"
                testId="activity-assigned-users"
                items={relatedUserOptions.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email }))}
                selected={selectedUserIds}
                onToggle={toggleUser}
                searchPlaceholder="Search users by name or email…"
                emptyText="No active users found."
                noMatchText={(q) => `No users match "${q}".`}
              />
            </div>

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
              {/* Total Actual Days — same shared duration field as Expected
                  Days, on Start/Due Date; any status. */}
              <div className="sm:col-span-2">
                <ProjectDurationField
                  id="actual-days"
                  label="Total Actual Days"
                  calculatedValue={previewActualDays}
                  manualText={actualDaysManualText}
                  onManualTextChange={setActualDaysManualText}
                  sourceLabel="Start/Due Date"
                  disabled={saving}
                />
              </div>
            </div>

            <ActivityClassificationFields
              isExtraRequirement={isExtraRequirement}
              isDayToDayTask={isDayToDayTask}
              onExtraRequirementChange={setIsExtraRequirement}
              onDayToDayTaskChange={setIsDayToDayTask}
              disabled={saving}
            />

            <PendingAttachmentsField
              files={attachments.files}
              onFilesChange={attachments.setFiles}
              disabled={saving}
              canUpload={canUploadActivityAttachments}
              neutralMessage={inline ? undefined : "Select a department to enable activity attachments."}
              unavailableMessage="You don't have permission to attach files to an Activity in this department."
            />

            <div className="flex gap-3 pt-2">
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Create Activity
              </Button>
              <Button type="button" variant="outline" onClick={inline ? onCancel : () => router.back()} disabled={saving}>
                Cancel
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {!inline && effectiveDepartmentId && (
        <ProjectCreateDialog
          open={projectDialogOpen}
          onOpenChange={setProjectDialogOpen}
          departmentId={effectiveDepartmentId}
          departmentName={belongsToOptions.find((d) => d.id === effectiveDepartmentId)?.name}
          canUploadAttachments={canUploadProjectAttachments}
          onCreated={handleProjectCreated}
        />
      )}
    </div>
  );
}
