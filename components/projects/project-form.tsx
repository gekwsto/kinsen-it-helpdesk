"use client";

import { canUploadToNewProject, type ProjectCollaborationDepartments } from "@/lib/project-collaboration-shared";
import { SearchableCheckList } from "@/components/shared/searchable-check-list";
import { DateInput } from "@/components/ui/date-input";
import { useState, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { createProjectSchema, type CreateProjectInput } from "@/lib/validations";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Loader2, ChevronLeft, ShieldOff, Building2, Briefcase } from "lucide-react";
import Link from "next/link";
import { useCreateWithAttachments } from "@/hooks/use-create-with-attachments";
import { PendingAttachmentsField } from "@/components/attachments/pending-attachments-field";
import { PostCreateUploadPanel } from "@/components/attachments/post-create-upload-panel";
import { WorkspaceCombobox } from "@/components/projects/workspace-combobox";
import { WorkspaceMultiSelect, type WorkspaceMultiSelectOption } from "@/components/projects/workspace-multi-select";
import { FacilitiesDateField, facilitiesBoundaryPreview } from "@/components/projects/facilities-date-field";
import { ProjectOwnersPicker } from "@/components/projects/project-owners-picker";
import { ProjectParentSelect } from "@/components/projects/project-parent-select";
import { ProjectDurationField, parseDurationOverride } from "@/components/projects/project-duration-field";
import { calculateProjectDurationDays } from "@/lib/project-duration";
import { useWorkingCalendar } from "@/lib/use-working-calendar";
import { PROJECT_IMPORTANCE_OPTIONS, PROJECT_SCORE_OPTIONS, getImportanceScoreFraction, formatScorePercent } from "@/lib/project-scoring-shared";

interface AssignableUser {
  id: string;
  name: string | null;
  email: string;
}

interface DepartmentOption {
  id: string;
  name: string;
}

interface SubDepartmentOption {
  id: string;
  name: string;
}

interface ExpenseTypeOption {
  id: string;
  name: string;
}

export interface CreatedProject {
  id: string;
  title: string;
  departmentId: string | null;
  /** Standalone POST /api/projects only: may the creator open the new Project? (false → nextHref points elsewhere). */
  viewerCanView?: boolean;
  /** Standalone POST /api/projects only: where to go after creation. */
  nextHref?: string;
}

interface ProjectFormProps {
  departments: DepartmentOption[];
  /**
   * Server-computed set of department ids where this user holds effective
   * project.edit (global grant OR that department's own grant — the exact
   * union hasEffectiveEntityPermission resolves, computed once per
   * `departments` entry by the page). `create` never implies `edit`: a role
   * can independently grant project.create without project.edit, so a
   * create-only user's Attachments section stays hidden for a department
   * where they couldn't actually upload once the Project exists. The
   * client only ever checks membership in this server-truth set — it never
   * decides the permission itself.
   */
  editableDepartmentIds: string[];
  /** Standalone only: Departments where project.view applies (record access for the Implemented-by path of canEditProject). */
  viewableDepartmentIds?: string[];
  /** Preselected department — the active workspace's department if it's in `departments`, or the sole option if there's exactly one. Undefined forces an explicit choice. */
  defaultDepartmentId?: string;
  /**
   * "standalone" (default) — the full /projects/new page experience:
   * department is a real choice, success redirects to /projects/{id}.
   * "inline" — embedded in a modal (e.g. from the Ticket create/link flow):
   * department is FIXED to `fixedDepartmentId` (never a Select — this is
   * the actual enforcement point that a ticket can never end up linked to a
   * project from another department; POST /api/projects itself is still
   * the authoritative validator, this just never offers the invalid choice
   * in the first place), and success calls `onCreated` instead of
   * navigating away.
   * "fromRequest" — the request-origin Project setup page
   * (/projects/new?projectRequestId=...): department DEFAULTS to
   * `fixedDepartmentId` (the approved Project Request's own) and may be
   * changed to another of `departments` (the request's Workspace + those
   * where the user may create Projects — re-enforced server-side by
   * createProjectFromApprovedRequest), posts to the dedicated
   * POST /api/project-requests/[id]/project mutation instead of
   * POST /api/projects, and additionally collects Project Owner + the
   * request-origin-only fields (Expected Start/Finish, Expense Type,
   * Budget, Estimated Cost, Actual Cost, External) — never shown in any
   * other mode. Success redirects to /projects/{id}, same as standalone.
   */
  mode?: "standalone" | "inline" | "fromRequest";
  /** Required when mode="inline" (the department this project MUST belong to) or mode="fromRequest" (the request's department — the default Workspace). */
  fixedDepartmentId?: string;
  fixedDepartmentName?: string;
  /**
   * Multi-Workspace — options for "Department Belongs to" (business
   * ownership). Standalone creation passes every ACTIVE Department of every
   * Company (the same list as Implemented by); fromRequest passes the
   * request's Department + creatable ones. Falls back to `departments` when
   * omitted. "Implemented by" always offers
   * `departments` (the Workspaces where the user may create Projects).
   */
  businessDepartments?: WorkspaceMultiSelectOption[];
  /**
   * "Implemented by" candidates: every ACTIVE Department of every Company
   * (listActiveDepartmentPickerOptions) — implementation needs no
   * project.create (POST /api/projects and Project setup re-check only that
   * each is an active Department). When omitted (inline dialogs) the same
   * list is fetched from GET /api/departments.
   */
  implementationOptions?: WorkspaceMultiSelectOption[];
  /**
   * Inline mode only — whether the current user holds effective
   * project.edit (global grant OR `fixedDepartmentId`'s own grant,
   * computed server-side by the caller via hasEffectiveEntityPermission —
   * see components/tickets/ticket-form.tsx / ticket-actions.tsx) in the
   * fixed department. Same "create never implies edit" rule as standalone;
   * governs whether the Attachments section is offered at all in the
   * dialog. Unused/defaults false outside inline mode.
   */
  inlineCanUploadAttachments?: boolean;
  /** Required when mode="fromRequest" — the approved Project Request this Project is being set up for; POSTs go to /api/project-requests/{fromRequestId}/project. */
  fromRequestId?: string;
  /** fromRequest mode only — pre-fills Title/Description/Priority from the request (still freely editable, same as any other Project field — only the department itself is locked). */
  fromRequestPrefill?: { title: string; description: string | null; priority: number };
  /**
   * Inline mode only — called whenever it becomes unsafe (or safe again) to
   * silently dismiss the enclosing dialog via Escape/backdrop-click/close-
   * button: true from the moment the Project has been created with
   * attachments still pending/failed, until the upload phase is fully
   * resolved (either every file succeeded, or the user explicitly clicked
   * Continue). The dialog shell (ProjectCreateDialog) is what actually
   * blocks the close; this form only ever reports the state.
   */
  onLockChange?: (locked: boolean) => void;
  onCreated?: (project: CreatedProject) => void;
  onCancel?: () => void;
  /**
   * The Facilities Services Department's own canonical id — resolved
   * server-side (by slug, never by display name; see
   * getFacilitiesServicesDepartmentId in
   * lib/services/project-facilities-service.ts) and passed down so this
   * form only ever compares ids, never names. Undefined/null simply means
   * "never show the Facilities-only fields" (e.g. the resolver found no
   * such department, or the caller didn't bother resolving it — inline
   * mode's chain, for one, may not always have it available). The actual
   * write-time enforcement lives server-side regardless; this only ever
   * decides what the form OFFERS.
   */
  facilitiesServicesDepartmentId?: string | null;
  /**
   * fromRequest only — the Project Request's Team Concerned Departments that
   * the user may implement in (a subset of `departments`): the initial
   * "Implemented by" selection, still editable. Empty/omitted keeps the
   * previous behaviour (starts empty).
   */
  initialImplementedBy?: string[];
  /** fromRequest only — Team Concerned Departments NOT pre-selected because they are no longer active (display labels); kept on the request, never silently dropped. */
  teamConcernedNotSelectable?: string[];
  /**
   * Optional Project Parent at creation — server-computed, a UI hint only
   * (the creation route re-checks). "any": standalone New Project for a
   * projectParent.manage holder. string[]: fromRequest — the "Department
   * Belongs to" options where the user holds effective project.edit; the
   * field shows only while the selected Department is one of them.
   * Omitted (inline dialogs, unauthorized users): never shown, never fetched.
   */
  projectParentDepartmentIds?: "any" | string[];
}

export function ProjectForm({ departments, editableDepartmentIds, viewableDepartmentIds = [], defaultDepartmentId, mode = "standalone", fixedDepartmentId, fixedDepartmentName, inlineCanUploadAttachments = false, fromRequestId, fromRequestPrefill, onLockChange, onCreated, onCancel, facilitiesServicesDepartmentId, businessDepartments, implementationOptions, initialImplementedBy, teamConcernedNotSelectable, projectParentDepartmentIds }: ProjectFormProps) {
  // "Implemented by" — explicit; never copied from "Department Belongs to".
  // Request-origin setup starts from the request's Team Concerned
  // Departments (initialImplementedBy, editable); every other mode starts EMPTY.
  const [implementedBy, setImplementedBy] = useState<string[]>(() => (mode === "fromRequest" && initialImplementedBy ? initialImplementedBy : []));
  const [implementedByError, setImplementedByError] = useState<string | null>(null);
  // "Department Belongs to" — the authoritative destination. The header
  // Department only seeds it (defaultDepartmentId); submission uses exactly
  // what this field holds and never falls back to the header.
  const [belongsToError, setBelongsToError] = useState<string | null>(null);
  const router = useRouter();
  const inline = mode === "inline";
  // "Implemented by" candidates: every active Department of every Company.
  // Pages pass them (implementationOptions); inline dialogs fetch the same
  // list from GET /api/departments.
  const [fetchedImplementationOptions, setFetchedImplementationOptions] = useState<WorkspaceMultiSelectOption[]>([]);
  useEffect(() => {
    if (implementationOptions) return;
    let cancelled = false;
    fetch("/api/departments")
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => !cancelled && setFetchedImplementationOptions(Array.isArray(d) ? d : []))
      .catch(() => !cancelled && setFetchedImplementationOptions([]));
    return () => {
      cancelled = true;
    };
  }, [implementationOptions]);
  const implementationCandidates: WorkspaceMultiSelectOption[] = implementationOptions ?? fetchedImplementationOptions;
  const [inlineCollaboration, setInlineCollaboration] = useState<ProjectCollaborationDepartments>({ editDepartmentIds: [], viewDepartmentIds: [] });
  useEffect(() => {
    if (!inline) return;
    let cancelled = false;
    fetch("/api/projects/collaboration-departments")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d && Array.isArray(d.editDepartmentIds) && Array.isArray(d.viewDepartmentIds)) setInlineCollaboration({ editDepartmentIds: d.editDepartmentIds, viewDepartmentIds: d.viewDepartmentIds });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [inline]);
  const fromRequest = mode === "fromRequest";
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [assignableUsers, setAssignableUsers] = useState<AssignableUser[]>([]);
  const [selectedMemberIds, setSelectedMemberIds] = useState<Set<string>>(new Set());
  const attachments = useCreateWithAttachments<CreatedProject>((id) => `/api/projects/${id}`);

  // ─── fromRequest-only fields — plain state, not react-hook-form (same
  // established pattern as selectedMemberIds above: the shared
  // createProjectSchema resolver below covers every field COMMON to all
  // three modes identically, so these request-origin-only extras are kept
  // separate rather than fighting a resolver that has to serve two
  // different zod schemas). Client-side checks below are a UX convenience
  // only — createProjectFromRequestSchema at the server boundary is the
  // real authority. ───
  // Owner(s) and Audience are BOTH system-wide (never Department-scoped,
  // unlike Members' own `assignableUsers`) — fed from the plain
  // `GET /api/users` endpoint (every active user, no `assignableFor`
  // narrowing), a completely separate fetch/list from assignableUsers.
  const [systemWideUsers, setSystemWideUsers] = useState<AssignableUser[]>([]);
  // Organizational Audience (Phase 1) — available in EVERY mode (unlike
  // the individual-user Owner(s)/Audience above, which stays request-
  // origin-only, unchanged). Plain {id, name} options, fetched once
  // regardless of mode.
  const [audienceDepartmentOptions, setAudienceDepartmentOptions] = useState<{ id: string; name: string }[]>([]);
  const [audienceBusinessUnitOptions, setAudienceBusinessUnitOptions] = useState<{ id: string; name: string }[]>([]);
  const [selectedAudienceDepartmentIds, setSelectedAudienceDepartmentIds] = useState<Set<string>>(new Set());
  const [selectedAudienceBusinessUnitIds, setSelectedAudienceBusinessUnitIds] = useState<Set<string>>(new Set());
  const [selectedOwnerIds, setSelectedOwnerIds] = useState<Set<string>>(new Set());
  const [selectedAudienceIds, setSelectedAudienceIds] = useState<Set<string>>(new Set());
  // Responsible People (Phase 2) — own independent relation, never
  // Audience. Same system-wide eligibility, available in EVERY mode, same
  // as Audience — Users above. Reuses the SAME systemWideUsers list (no
  // separate fetch).
  const [selectedResponsiblePeopleIds, setSelectedResponsiblePeopleIds] = useState<Set<string>>(new Set());
  const [expectedStartDate, setExpectedStartDate] = useState("");
  const [expectedFinishDate, setExpectedFinishDate] = useState("");
  const [expenseTypeId, setExpenseTypeId] = useState("");
  const [external, setExternal] = useState(false);
  // Budget was REMOVED entirely (no replacement, no state/field at all).
  // Estimated Cost / Actual Cost are no longer user-entered — both are
  // derived from this Project's own Activities (none exist yet at creation
  // time, so both naturally start at €0) — see
  // lib/services/project-financials-service.ts. Neither has a state
  // variable here; they're rendered as a fixed readonly €0.00 below.
  const [expenseTypes, setExpenseTypes] = useState<ExpenseTypeOption[]>([]);
  // Duration overrides — null = automatic (calculated from the dates),
  // a string = the user's manual override text. See ProjectDurationField.
  const [expectedDaysManual, setExpectedDaysManual] = useState<string | null>(null);
  const [actualDaysManual, setActualDaysManual] = useState<string | null>(null);
  // Working Days Calendar for the duration previews (null until loaded).
  const workingCalendar = useWorkingCalendar();
  const calculatedExpectedDays = workingCalendar && calculateProjectDurationDays(expectedStartDate, expectedFinishDate, workingCalendar);

  useEffect(() => {
    if (!fromRequest) return;
    fetch("/api/project-expense-types")
      .then((r) => (r.ok ? r.json() : []))
      .then((types) => setExpenseTypes(Array.isArray(types) ? types : []))
      .catch(() => {});
  }, [fromRequest]);

  // Fetched ONCE (not re-fetched on department change, unlike
  // assignableUsers below) — Owner(s)/Audience eligibility never depends on
  // the selected workspace at all, per this feature's own spec ("no
  // Department restriction, no Workspace restriction"). Fetched
  // unconditionally (every mode) as of Phase 1.1 — the individual Audience
  // picker below is no longer request-origin-only, even though Owner(s)
  // stays fromRequest-gated and so never renders outside that mode.
  useEffect(() => {
    fetch("/api/users")
      .then((r) => (r.ok ? r.json() : []))
      .then((users) => setSystemWideUsers(Array.isArray(users) ? users : []))
      .catch(() => {});
  }, []);

  // Organizational Audience options — fetched unconditionally (every
  // mode), unlike systemWideUsers above.
  useEffect(() => {
    fetch("/api/departments")
      .then((r) => (r.ok ? r.json() : []))
      .then((depts) => setAudienceDepartmentOptions(Array.isArray(depts) ? depts : []))
      .catch(() => {});
    if (fromRequest) return;
    fetch("/api/business-units")
      .then((r) => (r.ok ? r.json() : []))
      .then((bus) => setAudienceBusinessUnitOptions(Array.isArray(bus) ? bus : []))
      .catch(() => {});
  }, [fromRequest]);

  // Manual Projects (standalone + inline): the creator is preselected as
  // Owner once the session is known — removable/replaceable before saving.
  // fromRequest keeps its own explicit choice (no preselection, unchanged).
  const { data: sessionData } = useSession();
  const sessionUserId = sessionData?.user?.id;
  const [ownerPreselected, setOwnerPreselected] = useState(false);
  useEffect(() => {
    if (fromRequest || ownerPreselected || !sessionUserId) return;
    setSelectedOwnerIds((prev) => (prev.size === 0 ? new Set([sessionUserId]) : prev));
    setOwnerPreselected(true);
  }, [fromRequest, ownerPreselected, sessionUserId]);

  const toggleOwner = (userId: string) => {
    setSelectedOwnerIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };
  const toggleAudienceMember = (userId: string) => {
    setSelectedAudienceIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const toggleResponsiblePerson = (userId: string) => {
    setSelectedResponsiblePeopleIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const toggleAudienceDepartment = (id: string) => {
    setSelectedAudienceDepartmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAudienceBusinessUnit = (id: string) => {
    setSelectedAudienceBusinessUnitIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Reports "safe to silently dismiss the dialog right now" to the inline
  // dialog shell — locked from the moment creation succeeded WITH
  // attachments to upload, until either every upload succeeded or the user
  // explicitly continued. Never fires in standalone mode (no dialog to guard).
  useEffect(() => {
    if (!inline) return;
    onLockChange?.(attachments.createdEntity !== null && attachments.entries.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inline, attachments.createdEntity, attachments.entries.length]);

  const {
    register,
    handleSubmit,
    setValue,
    watch,
    formState: { errors },
  } = useForm<CreateProjectInput>({
    resolver: zodResolver(createProjectSchema),
    defaultValues: {
      title: fromRequestPrefill?.title,
      description: fromRequestPrefill?.description ?? undefined,
      priority: fromRequestPrefill?.priority ?? 2,
      memberIds: [],
      isGoal: false,
      departmentId: inline || fromRequest ? fixedDepartmentId : defaultDepartmentId,
    },
  });

  // Configured Project Statuses (global) — default the selection to the
  // system PLANNING status once loaded.
  const [statusDefinitions, setStatusDefinitions] = useState<{ id: string; label: string; color: string; isActive: boolean; isSystem: boolean; canonicalStatus: string }[]>([]);
  useEffect(() => {
    fetch("/api/project-statuses")
      .then((r) => (r.ok ? r.json() : []))
      .then((defs) => {
        const list = Array.isArray(defs) ? defs : [];
        setStatusDefinitions(list);
        const planning = list.find((d: { isSystem: boolean; canonicalStatus: string }) => d.isSystem && d.canonicalStatus === "PLANNING");
        if (planning) setValue("statusDefinitionId", planning.id);
      })
      .catch(() => setStatusDefinitions([]));
  }, [setValue]);

  // fromRequest: a real, editable Workspace choice defaulting to the
  // request's department (fixedDepartmentId) — see the Workspace field below.
  const departmentId = inline ? fixedDepartmentId : watch("departmentId");
  // Optional Project Parent — re-evaluated whenever "Department Belongs to"
  // changes; a selection that is no longer allowed is cleared (and hidden).
  const [projectParentId, setProjectParentId] = useState<string | null>(null);
  const canSelectProjectParent =
    !inline &&
    (projectParentDepartmentIds === "any" || (Array.isArray(projectParentDepartmentIds) && !!departmentId && projectParentDepartmentIds.includes(departmentId)));
  useEffect(() => {
    if (!canSelectProjectParent) setProjectParentId(null);
  }, [canSelectProjectParent]);
  const [subDepartments, setSubDepartments] = useState<SubDepartmentOption[]>([]);

  // Inline mode's own caller chain (the ticket-linking create dialog) is
  // client components with no server-resolved id handy, unlike standalone/
  // fromRequest (whose server page always passes the prop) — this fetches
  // it ONCE, only when actually needed, rather than threading the id
  // through several more component layers. A caller that DOES pass the
  // prop explicitly (even in inline mode) is trusted as-is, no fetch.
  const [fetchedFacilitiesId, setFetchedFacilitiesId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (facilitiesServicesDepartmentId !== undefined || !inline) return;
    fetch("/api/projects/facilities-department")
      .then((r) => (r.ok ? r.json() : { id: null }))
      .then((d) => setFetchedFacilitiesId(d.id ?? null))
      .catch(() => setFetchedFacilitiesId(null));
  }, [facilitiesServicesDepartmentId, inline]);
  const effectiveFacilitiesServicesDepartmentId = facilitiesServicesDepartmentId !== undefined ? facilitiesServicesDepartmentId : fetchedFacilitiesId;

  // Facilities Services-only fields — id comparison only, never a
  // display-name match (see this prop's own doc comment). Plain useState,
  // same established pattern as the fromRequest-only extras above: the
  // shared createProjectSchema resolver covers every field common to every
  // mode, so these extras (which apply across ALL three modes, unlike the
  // fromRequest-only block) are kept separate rather than fighting that
  // resolver. The native date input (EXACT mode) still goes through
  // register("startDate")/("endDate") when NOT a Facilities workspace —
  // these only override/replace that grid when it IS one.
  // Facilities fields apply when Facilities Services is an IMPLEMENTATION Workspace.
  const isFacilitiesWorkspace = !!effectiveFacilitiesServicesDepartmentId && implementedBy.includes(effectiveFacilitiesServicesDepartmentId);
  const [facilitiesCompany, setFacilitiesCompany] = useState("");
  const [facilitiesLocation, setFacilitiesLocation] = useState("");
  const [facilitiesCategory, setFacilitiesCategory] = useState("");
  // Plain text state (not react-hook-form), matching every other Facilities
  // field above — parsed to a number (or null when blank) only at submit
  // time, see onSubmit's facilitiesFields below. Never validated as a
  // number while typing; the server's moneyAmountSchema is authoritative.
  const [facilitiesEstimatedCost, setFacilitiesEstimatedCost] = useState("");
  const [facilitiesEstimatedCostNotes, setFacilitiesEstimatedCostNotes] = useState("");
  const [facilitiesActualCost, setFacilitiesActualCost] = useState("");
  const [facilitiesActualCostNotes, setFacilitiesActualCostNotes] = useState("");
  // Plain booleans, default unchecked — manually maintained classification
  // flags, never derived/calculated (see this feature's own business-rule
  // doc comment in prisma/schema.prisma).
  const [facilitiesPlannedForAnnualTargets, setFacilitiesPlannedForAnnualTargets] = useState(false);
  const [facilitiesIsBigProject, setFacilitiesIsBigProject] = useState(false);
  // Project Scoring — plain string <select> values ("" = unset), same
  // shape as every other Facilities-only field above. Importance Score is
  // a pure client-side preview (the fixed 10/30/60% mapping, no server
  // round trip); the final Score can't be previewed at all on Create —
  // there's no Project yet to join a same-Importance group, and the
  // denominator itself changes the moment this one is created — so it's
  // shown as "Calculated after creation" instead of a guessed number.
  const [facilitiesProjectImportanceOverall, setFacilitiesProjectImportanceOverall] = useState("");
  const [facilitiesProjectScore, setFacilitiesProjectScore] = useState("");
  const [facStartPrecision, setFacStartPrecision] = useState<"EXACT" | "QUARTER">("EXACT");
  const [facStartDate, setFacStartDate] = useState("");
  const [facStartQuarter, setFacStartQuarter] = useState("");
  const [facStartYear, setFacStartYear] = useState("");
  const [facEndPrecision, setFacEndPrecision] = useState<"EXACT" | "QUARTER">("EXACT");
  const [facEndDate, setFacEndDate] = useState("");
  const [facEndQuarter, setFacEndQuarter] = useState("");
  const [facEndYear, setFacEndYear] = useState("");
  // Preview of Actual Total Days from whichever Start/End inputs this
  // workspace uses — same calculation the server persists.
  const watchedStartDate = watch("startDate");
  const watchedEndDate = watch("endDate");
  const calculatedActualDays = !workingCalendar
    ? null
    : isFacilitiesWorkspace
    ? calculateProjectDurationDays(
        facilitiesBoundaryPreview("start", facStartPrecision, facStartDate, facStartQuarter, facStartYear),
        facilitiesBoundaryPreview("end", facEndPrecision, facEndDate, facEndQuarter, facEndYear),
        workingCalendar
      )
    : calculateProjectDurationDays(watchedStartDate, watchedEndDate, workingCalendar);

  // Recomputed purely from the already-server-resolved `editableDepartmentIds`
  // set whenever the Workspace Select changes — never a fresh permission
  // decision made client-side, just a membership check against server
  // truth. null (no department chosen yet) hides the section entirely,
  // same as false; only a confirmed `true` shows it. Inline mode never
  // offers attachments at all (see the `attachments` hook's own comment).
  // fromRequest mode always offers it — the exact recorded final approver
  // completing setup for THIS specific request already has the narrower,
  // dedicated authority POST /api/project-requests/[id]/project grants,
  // independent of whatever generic project.edit grant they may or may not
  // separately hold in this department.
  // Standalone mirrors canEditProject (project-edit-authorization-service):
  // project.edit in Belongs to, OR project.edit in one of the selected
  // Implemented by Departments together with record access (project.view in
  // Belongs to or in one of them).
  // Inline (quick Create Project dialog from Tickets / Activities): the SAME
  // rule over the signed-in user's server-resolved sets, fetched once
  // (GET /api/projects/collaboration-departments). The caller's
  // server-computed boolean (project.edit in the fixed Department) stays
  // the immediate value while that loads — it is a subset of the rule.
  const canUploadAttachments: boolean | null = fromRequest
    ? true
    : inline
    ? inlineCanUploadAttachments || canUploadToNewProject(fixedDepartmentId, implementedBy, inlineCollaboration.editDepartmentIds, inlineCollaboration.viewDepartmentIds) === true
    : canUploadToNewProject(departmentId, implementedBy, editableDepartmentIds, viewableDepartmentIds);

  // Eligible members depend on the selected workspace — re-fetched whenever
  // it changes, not loaded once and filtered in the browser.
  //
  // standalone (manual Project creation, the ONLY mode this branch applies
  // to): Members means "active users who belong to the selected Workspace/
  // Department" — the plain DepartmentMembership relation itself, via
  // GET /api/departments/[id]/members, with NO project.view/project.edit/
  // project.assignable/admin permission filtering layered on top (that
  // permission-based notion is a DIFFERENT concept — "who can be assigned
  // project work" — see getAssignableUsersForEntity's own doc comment).
  // With no Workspace selected yet there is no membership to show at all —
  // never system-wide users.
  //
  // inline/fromRequest keep the PRE-EXISTING, unchanged, permission-based
  // `assignableFor=project` eligibility: inline is a separate embedded form
  // (ticket-linking dialog) outside this task's scope, and fromRequest's
  // own Members rule is explicitly unchanged by the Owner(s)/Audience
  // feature (see scripts/test-project-request-project-creation.ts's own
  // "Members stays Department-scoped" contrast check).
  // Multi-Workspace: eligible Members come from the IMPLEMENTATION
  // Workspaces (union, de-duplicated) — same per-Workspace endpoints as before.
  const implementedByKey = implementedBy.slice().sort().join(",");
  useEffect(() => {
    if (implementedBy.length === 0) {
      setAssignableUsers([]);
      return;
    }
    const urlFor = (w: string) => (inline || fromRequest ? `/api/users?assignableFor=project&departmentId=${w}` : `/api/departments/${w}/members`);
    Promise.all(implementedBy.map((w) => fetch(urlFor(w)).then((r) => (r.ok ? r.json() : [])).catch(() => [])))
      .then((lists) => {
        const byId = new Map<string, any>();
        for (const list of lists) if (Array.isArray(list)) for (const u of list) if (u?.id && !byId.has(u.id)) byId.set(u.id, u);
        setAssignableUsers([...byId.values()]);
      })
      .catch(() => setAssignableUsers([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implementedByKey, inline, fromRequest]);

  // Switching Workspace (standalone only) invalidates any previously
  // selected Members — the old Workspace's members aren't implicitly valid
  // for the new one, so the selection is reset rather than silently carried
  // over as a now-stale memberId the user never re-confirmed. A no-op for
  // inline/fromRequest, whose departmentId is fixed for the form's whole
  // lifetime anyway.
  useEffect(() => {
    if (inline) return;
    setSelectedMemberIds(new Set());
    setValue("memberIds", []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [implementedByKey, inline, fromRequest, setValue]);


  // Sub-departments are scoped to the selected workspace — cleared and
  // re-fetched whenever the workspace changes, since a sub-department from
  // the previous department is never valid for the new one.
  useEffect(() => {
    setValue("subDepartmentId", undefined);
    if (!departmentId) {
      setSubDepartments([]);
      return;
    }
    fetch(`/api/departments/${departmentId}/sub-departments`)
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setSubDepartments(Array.isArray(options) ? options : []))
      .catch(() => setSubDepartments([]));
  }, [departmentId, setValue]);

  const toggleMember = (userId: string) => {
    setSelectedMemberIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      setValue("memberIds", Array.from(next));
      return next;
    });
  };

  const flagMissingBelongsTo = () => {
    setBelongsToError("Select the department this project belongs to.");
    const trigger = document.getElementById("project-belongs-to");
    trigger?.scrollIntoView({ block: "center", behavior: "smooth" });
    trigger?.focus({ preventScroll: true });
  };
  // Schema errors (e.g. a short title) skip onSubmit — still flag a missing
  // destination in the same pass so the user sees every problem at once.
  const onInvalid = () => {
    if (!inline && !watch("departmentId")) setBelongsToError("Select the department this project belongs to.");
  };

  const onSubmit = async (data: CreateProjectInput) => {
    // In inline/fromRequest mode the department is never user-editable, so
    // this can only trip if the caller forgot to pass fixedDepartmentId — a
    // real programming error, not a user-facing validation case.
    const effectiveDepartmentId = inline ? fixedDepartmentId : data.departmentId;
    if (!effectiveDepartmentId) {
      if (!inline) flagMissingBelongsTo();
      toast.error("Select the department this project belongs to.");
      return;
    }
    if (implementedBy.length === 0) {
      setImplementedByError("Select at least one implementing department.");
      toast.error("Select at least one implementing department.");
      return;
    }
    setImplementedByError(null);
    const implementationWorkspaces = implementedBy.map((departmentId) => ({ departmentId }));

    // fromRequest-only required fields — a UX convenience only;
    // createProjectFromRequestSchema at the server boundary re-validates
    // every one of these regardless. Budget/Estimated Cost/Actual Cost are
    // no longer among them — none is a user-entered field any more.
    if (!fromRequest && selectedOwnerIds.size === 0) return toast.error("Select at least one Owner for this Project.");
    if (fromRequest) {
      if (selectedOwnerIds.size === 0) return toast.error("Select at least one Owner for this Project.");
      if (!expectedStartDate || !expectedFinishDate) return toast.error("Expected Start and Finish dates are required.");
      if (new Date(expectedFinishDate) < new Date(expectedStartDate)) return toast.error("Expected Finish Date cannot be before Expected Start Date.");
      if (!expenseTypeId) return toast.error("Select an Expense Type.");
    }

    // Duration overrides — a UX convenience only; re-validated server-side.
    const actualOverride = parseDurationOverride(actualDaysManual);
    if (!actualOverride.ok) return toast.error("Actual Total Days must be a whole number of days (0 or more).");
    const expectedOverride = parseDurationOverride(fromRequest ? expectedDaysManual : null);
    if (!expectedOverride.ok) return toast.error("Expected Total Initial Days must be a whole number of days (0 or more).");

    // Facilities Services-only fields — a UX convenience only; the server
    // (resolveFacilitiesWrite in lib/services/project-facilities-service.ts)
    // re-validates all of this regardless, and is the real authority.
    if (isFacilitiesWorkspace) {
      if (facStartPrecision === "QUARTER" && (!facStartQuarter || !facStartYear)) return toast.error("Select both a Quarter and a Year for Start.");
      if (facEndPrecision === "QUARTER" && (!facEndQuarter || !facEndYear)) return toast.error("Select both a Quarter and a Year for End.");
      const startPreview = facilitiesBoundaryPreview("start", facStartPrecision, facStartDate, facStartQuarter, facStartYear);
      const endPreview = facilitiesBoundaryPreview("end", facEndPrecision, facEndDate, facEndQuarter, facEndYear);
      if (startPreview && endPreview && startPreview > endPreview) return toast.error("Start must not be later than End.");
      // Same non-negative/2-decimal-place rule as the server's
      // moneyAmountSchema — a UX convenience only, re-validated
      // authoritatively server-side regardless.
      for (const [raw, label] of [
        [facilitiesEstimatedCost, "Estimated Cost"],
        [facilitiesActualCost, "Actual Cost"],
      ] as const) {
        if (raw.trim() === "") continue;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0) return toast.error(`${label} must be a non-negative number.`);
        if (Math.abs(Math.round(parsed * 100) - parsed * 100) > 1e-6) return toast.error(`${label} supports at most 2 decimal places.`);
      }
    }

    setIsSubmitting(true);
    try {
      const { departmentId: _ignoredDepartmentId, startDate: _ignoredStartDate, endDate: _ignoredEndDate, ...restData } = data;
      // Facilities Services only — overrides the plain startDate/endDate
      // the generic grid would otherwise submit (hidden/unused for this
      // workspace, see the render below) with whichever of Exact/Quarter
      // is actually selected PER field. Every other workspace sends
      // neither of these keys at all, preserving the exact pre-existing
      // body shape.
      const facilitiesFields = isFacilitiesWorkspace
        ? {
            facilitiesCompany: facilitiesCompany.trim() || null,
            facilitiesLocation: facilitiesLocation.trim() || null,
            facilitiesCategory: facilitiesCategory.trim() || null,
            facilitiesEstimatedCost: facilitiesEstimatedCost.trim() === "" ? null : Number(facilitiesEstimatedCost),
            facilitiesEstimatedCostNotes: facilitiesEstimatedCostNotes.trim() || null,
            facilitiesActualCost: facilitiesActualCost.trim() === "" ? null : Number(facilitiesActualCost),
            facilitiesActualCostNotes: facilitiesActualCostNotes.trim() || null,
            facilitiesPlannedForAnnualTargets,
            facilitiesIsBigProject,
            facilitiesProjectImportanceOverall: facilitiesProjectImportanceOverall === "" ? null : Number(facilitiesProjectImportanceOverall),
            facilitiesProjectScore: facilitiesProjectScore === "" ? null : Number(facilitiesProjectScore),
            facilitiesStartPrecision: facStartPrecision,
            facilitiesStartQuarter: facStartPrecision === "QUARTER" ? facStartQuarter : null,
            facilitiesStartYear: facStartPrecision === "QUARTER" ? (facStartYear ? parseInt(facStartYear) : null) : null,
            startDate: facStartPrecision === "EXACT" ? facStartDate || null : undefined,
            facilitiesEndPrecision: facEndPrecision,
            facilitiesEndQuarter: facEndPrecision === "QUARTER" ? facEndQuarter : null,
            facilitiesEndYear: facEndPrecision === "QUARTER" ? (facEndYear ? parseInt(facEndYear) : null) : null,
            endDate: facEndPrecision === "EXACT" ? facEndDate || null : undefined,
          }
        : {};
      // Every other workspace: the plain Start/End Date inputs (destructured
      // out of restData above, so they must be re-added here or they would
      // never be sent at all).
      const plainDateFields = isFacilitiesWorkspace ? {} : { startDate: data.startDate || undefined, endDate: data.endDate || undefined };
      // Business Unit Audience is never part of a request-origin payload
      // (not offered, rejected server-side) — strip the schema default too.
      const { audienceBusinessUnitIds: _ignoredAudienceBusinessUnitIds, ...requestOriginRestData } = restData;
      // Two-step architecture: create the Project first (unchanged request/
      // route), THEN — only once it has a real, server-issued id — upload
      // any selected attachments through the existing protected
      // POST /api/projects/[id]/attachments route. Never the reverse, never
      // a client-generated id, never a multipart create request.
      const { entity: project, allUploaded } = await attachments.submit(async () => {
        const url = fromRequest ? `/api/project-requests/${fromRequestId}/project` : "/api/projects";
        const body = fromRequest
          ? {
              ...requestOriginRestData,
              ...facilitiesFields,
              ...plainDateFields,
              memberIds: Array.from(selectedMemberIds),
              ownerIds: Array.from(selectedOwnerIds),
              audienceIds: Array.from(selectedAudienceIds),
              audienceDepartmentIds: Array.from(selectedAudienceDepartmentIds),
              // audienceBusinessUnitIds deliberately never sent — not
              // accepted for request-origin creation.
              responsiblePeopleIds: Array.from(selectedResponsiblePeopleIds),
              // Destination Workspace (defaults to the request's own);
              // authorized server-side, the request itself is never changed.
              departmentId: effectiveDepartmentId,
              implementationWorkspaces,
              expectedStartDate,
              expectedFinishDate,
              // Omitted while automatic — the server calculates it.
              ...(expectedOverride.value !== null ? { expectedTotalInitialDaysOverride: expectedOverride.value } : {}),
              ...(actualOverride.value !== null ? { actualTotalDaysOverride: actualOverride.value } : {}),
              expenseTypeId,
              external,
              ...(canSelectProjectParent && projectParentId ? { parentId: projectParentId } : {}),
            }
          : {
              ...restData,
              ...facilitiesFields,
              ...plainDateFields,
              departmentId: effectiveDepartmentId,
              implementationWorkspaces,
              memberIds: Array.from(selectedMemberIds),
              // Primary = first selected (the preselected creator unless
              // removed); validated server-side (any active user).
              ownerIds: Array.from(selectedOwnerIds),
              audienceIds: Array.from(selectedAudienceIds),
              audienceDepartmentIds: Array.from(selectedAudienceDepartmentIds),
              audienceBusinessUnitIds: Array.from(selectedAudienceBusinessUnitIds),
              responsiblePeopleIds: Array.from(selectedResponsiblePeopleIds),
              ...(actualOverride.value !== null ? { actualTotalDaysOverride: actualOverride.value } : {}),
              // Tells POST /api/projects which Member-eligibility rule to
              // enforce (see createProjectMemberEligibilitySchema's own doc
              // comment in lib/validations.ts) — "workspaceMembership" only
              // for standalone, whose Members picker above is itself now
              // Workspace-membership-based; inline (ticket-linking) keeps
              // sending "assignable", preserving its own pre-existing,
              // permission-based eligibility untouched.
              memberEligibilitySource: inline ? "assignable" : "workspaceMembership",
              ...(canSelectProjectParent && projectParentId ? { parentId: projectParentId } : {}),
            };
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // The authoritative scope/owner/expense-type validator
          // (resolveDepartmentForCreate, or createProjectFromApprovedRequest
          // for fromRequest) regardless of what's sent here — this only
          // ever narrows what the UI OFFERS, never widens what the backend
          // accepts.
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.message ?? err.error ?? "Failed to create project");
        }
        const created = await res.json();
        // The dedicated request-origin route returns {id, alreadyExisted},
        // not the full Project shape /api/projects does — normalize to the
        // same CreatedProject contract the rest of this form (and
        // useCreateWithAttachments) relies on.
        return fromRequest ? { id: created.id, title: data.title, departmentId: effectiveDepartmentId } : created;
      });
      // Standalone creation may target a Department where the creator has
      // no read access (creating grants nothing there) — nextHref then
      // points elsewhere; say why instead of the plain confirmation.
      toast.success(
        !inline && project.viewerCanView === false
          ? "Project created. You don't have permission to view it, so you weren't taken to it."
          : "Project created!"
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
          onCreated?.({ id: project.id, title: project.title, departmentId: project.departmentId ?? null });
        } else {
          router.push(project.nextHref ?? `/projects/${project.id}`);
        }
      }
    } catch (error: any) {
      toast.error(error.message ?? "Failed to create project");
    } finally {
      setIsSubmitting(false);
    }
  };

  // Standalone: the page only renders this form for an authorized Project
  // creator, and Belongs to offers every active Department — so this empty
  // state means "no active Department exists", judged on those options.
  if (!inline && !fromRequest && (businessDepartments ?? departments).length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[40vh] text-center gap-4">
        <ShieldOff className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">No department to create in</h1>
        <p className="text-muted-foreground text-sm max-w-sm">
          You don&apos;t have permission to create a project in any department. Contact your administrator to request access.
        </p>
      </div>
    );
  }

  // The Project already exists (create succeeded) and had attachments to
  // upload — the ORIGINAL form is never shown again from this point on
  // (nothing left to resubmit against — the create request is never fired
  // again, whether the user retries or continues), only upload progress +
  // Retry/Continue. On a fully successful upload this branch is never
  // reached at all: onSubmit above already called onCreated/navigated
  // directly.
  if (attachments.createdEntity && attachments.entries.length > 0) {
    const finish = () => {
      if (inline) {
        // Exactly once — this is the ONLY place inline's onCreated fires
        // from the panel (Continue, or a fully-successful Retry below).
        onCreated?.(attachments.createdEntity!);
      } else {
        router.push(attachments.createdEntity!.nextHref ?? `/projects/${attachments.createdEntity!.id}`);
      }
    };
    return (
      <PostCreateUploadPanel
        entityLabel="Project"
        entries={attachments.entries}
        uploading={attachments.phase === "uploading"}
        onRetryFailed={async () => {
          const { allUploaded } = await attachments.retryFailed();
          // Canonical rule, identical in both modes: a Retry that clears
          // every remaining failure finishes automatically (same as the
          // initial upload's own "all succeeded" path in onSubmit) — the
          // panel (and its Continue button) exists only to let the user
          // proceed EARLY while a failure still remains, not as an extra
          // confirmation step once there's nothing left to review.
          if (allUploaded) finish();
        }}
        onContinue={finish}
      />
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit, onInvalid)}>
      <Card className={inline ? "border-none shadow-none" : undefined}>
        {!inline && (
          <CardHeader>
            <CardTitle className="text-base">Project Details</CardTitle>
          </CardHeader>
        )}
        <CardContent className={inline ? "space-y-4 px-0" : "space-y-4"}>
          <div className="space-y-2">
            <Label htmlFor="title">
              Title <span className="text-destructive">*</span>
            </Label>
            <Input id="title" {...register("title")} placeholder="Project title..." />
            {errors.title && (
              <p className="text-xs text-destructive">{errors.title.message}</p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="description">Description</Label>
            <Textarea
              id="description"
              {...register("description")}
              placeholder="Project description..."
              className="min-h-[100px]"
            />
          </div>

          {/* Multi-Workspace: two independent concepts — "Department Belongs
              to" (business ownership, one) and "Implemented by" (the
              implementation Workspaces, one or more). Neither is ever
              derived from the other. */}
          {inline ? (
            // Fixed to the ticket's department (the ticket can only link to a
            // project its department owns or implements).
            <div className="space-y-2">
              <Label>Department Belongs to</Label>
              <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm">
                {fixedDepartmentName ?? "This ticket's department"}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="project-belongs-to">
                Department Belongs to <span className="text-destructive">*</span>
              </Label>
              <WorkspaceCombobox
                id="project-belongs-to"
                workspaces={(businessDepartments ?? departments).map((d) => ({ id: d.id, name: d.name, companyName: ((d as { companyName?: string | null }).companyName ?? null) }))}
                // Standalone: every active Department of every Company, shown
                // as "Department · Company" exactly like Implemented by.
                // fromRequest keeps its own presentation unchanged.
                alwaysShowCompany={!fromRequest}
                value={departmentId ?? ""}
                onChange={(id) => {
                  setValue("departmentId", id, { shouldValidate: true, shouldDirty: true });
                  setBelongsToError(null);
                }}
                invalid={!!belongsToError}
                aria-describedby="project-belongs-to-help"
                placeholder="Select a department"
                searchPlaceholder="Search departments…"
                emptyText="No departments available."
                noMatchText="No departments match your search."
              />
              <p id="project-belongs-to-help" className={belongsToError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {belongsToError ?? "The department to which this project belongs."}
              </p>
            </div>
          )}

          <div className="space-y-2">
            <Label htmlFor="project-implemented-by">
              Implemented by <span className="text-destructive">*</span>
            </Label>
            <WorkspaceMultiSelect
              id="project-implemented-by"
              options={implementationCandidates.map((d) => ({ id: d.id, name: d.name, companyName: d.companyName ?? null }))}
              alwaysShowCompany
              value={implementedBy}
              onChange={(ids) => {
                setImplementedBy(ids);
                if (ids.length > 0) setImplementedByError(null);
              }}
              placeholder="Select departments"
              invalid={!!implementedByError}
              aria-describedby="project-implemented-by-help"
            />
            <p id="project-implemented-by-help" className={implementedByError ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
              {implementedByError ?? (fromRequest && initialImplementedBy && initialImplementedBy.length > 0
                ? "Pre-filled from the request's Team Concerned — add or remove departments before creating the Project."
                : "Select the department(s) responsible for implementing this project.")}
            </p>
            {fromRequest && teamConcernedNotSelectable && teamConcernedNotSelectable.length > 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-400" data-testid="team-concerned-not-selectable">
                Also in the request&apos;s Team Concerned, but no longer active and therefore not added: {teamConcernedNotSelectable.join(", ")}.
              </p>
            )}
          </div>

          {canSelectProjectParent && <ProjectParentSelect value={projectParentId} onChange={setProjectParentId} />}

          {subDepartments.length > 0 && (
            <div className="space-y-2">
              <Label>Sub-Department</Label>
              <Select
                value={watch("subDepartmentId") ?? ""}
                onValueChange={(v) => setValue("subDepartmentId", v || undefined)}
              >
                <SelectTrigger>
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  {subDepartments.map((sd) => (
                    <SelectItem key={sd.id} value={sd.id}>
                      {sd.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Optional — narrows this project within the department.</p>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label>Status</Label>
              {/* Configured Project Statuses (ACTIVE only); defaults to the
                  system PLANNING status — the same default the server applies
                  when none is sent. */}
              <Select
                value={watch("statusDefinitionId") ?? ""}
                // Radix can emit "" (hidden native select) — never let that
                // clobber the chosen/default status.
                onValueChange={(v) => { if (v) setValue("statusDefinitionId", v); }}
              >
                <SelectTrigger aria-label="Status">
                  <SelectValue placeholder="Planning" />
                </SelectTrigger>
                <SelectContent>
                  {statusDefinitions
                    .filter((d) => d.isActive)
                    .map((d) => (
                      <SelectItem key={d.id} value={d.id}>
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: d.color }} aria-hidden="true" />
                          {d.label}
                        </span>
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label>Priority</Label>
              <Select
                value={String(watch("priority") ?? 2)}
                onValueChange={(v) => setValue("priority", parseInt(v))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="3">High</SelectItem>
                  <SelectItem value="2">Medium</SelectItem>
                  <SelectItem value="1">Low</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {isFacilitiesWorkspace ? (
            // Facilities Services only — replaces the plain date grid with
            // an Exact/Quarter toggle per field; the resulting startDate/
            // endDate are computed and sent in onSubmit's facilitiesFields,
            // never through register("startDate")/("endDate") (left
            // unused here on purpose for this workspace).
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <FacilitiesDateField
                label="Start"
                precision={facStartPrecision}
                onPrecisionChange={(p) => {
                  setFacStartPrecision(p);
                  setFacStartDate("");
                  setFacStartQuarter("");
                  setFacStartYear("");
                }}
                exactValue={facStartDate}
                onExactChange={setFacStartDate}
                quarter={facStartQuarter}
                onQuarterChange={setFacStartQuarter}
                year={facStartYear}
                onYearChange={setFacStartYear}
              />
              <FacilitiesDateField
                label="End"
                precision={facEndPrecision}
                onPrecisionChange={(p) => {
                  setFacEndPrecision(p);
                  setFacEndDate("");
                  setFacEndQuarter("");
                  setFacEndYear("");
                }}
                exactValue={facEndDate}
                onExactChange={setFacEndDate}
                quarter={facEndQuarter}
                onQuarterChange={setFacEndQuarter}
                year={facEndYear}
                onYearChange={setFacEndYear}
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="project-start-date">Start Date</Label>
                <DateInput id="project-start-date" name="startDate" value={watch("startDate") ?? ""} onChange={(e) => setValue("startDate", e.target.value, { shouldDirty: true, shouldValidate: true })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="project-end-date">End Date</Label>
                <DateInput id="project-end-date" name="endDate" value={watch("endDate") ?? ""} onChange={(e) => setValue("endDate", e.target.value, { shouldDirty: true, shouldValidate: true })} />
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <ProjectDurationField
              id="actual-total-days"
              label="Actual Total Days"
              calculatedValue={calculatedActualDays}
              manualText={actualDaysManual}
              onManualTextChange={setActualDaysManual}
              sourceLabel="Start/End Date"
              disabled={isSubmitting}
            />
          </div>

          {isFacilitiesWorkspace && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Company</Label>
                <Input
                  placeholder="One or more company names…"
                  value={facilitiesCompany}
                  onChange={(e) => setFacilitiesCompany(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label>Location</Label>
                <Input
                  placeholder="Where this project takes place…"
                  value={facilitiesLocation}
                  onChange={(e) => setFacilitiesLocation(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label>Category</Label>
                <Input
                  placeholder="e.g. Maintenance, Renovation…"
                  value={facilitiesCategory}
                  onChange={(e) => setFacilitiesCategory(e.target.value)}
                />
              </div>
              <div className="sm:col-span-2 flex flex-wrap gap-6">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded"
                    checked={facilitiesPlannedForAnnualTargets}
                    onChange={(e) => setFacilitiesPlannedForAnnualTargets(e.target.checked)}
                  />
                  <span className="text-sm font-medium">Planned for This Year&apos;s Targets</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded"
                    checked={facilitiesIsBigProject}
                    onChange={(e) => setFacilitiesIsBigProject(e.target.checked)}
                  />
                  <span className="text-sm font-medium">Big Project</span>
                </label>
              </div>
            </div>
          )}

          {isFacilitiesWorkspace && (
            <div className="space-y-4 rounded-lg border p-4 bg-muted/20">
              <div>
                <h3 className="text-sm font-semibold">Facilities Costs</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Directly entered — separate from any Activity-based cost calculation.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Estimated Cost (EUR)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    value={facilitiesEstimatedCost}
                    onChange={(e) => setFacilitiesEstimatedCost(e.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label>Actual Cost (EUR)</Label>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    value={facilitiesActualCost}
                    onChange={(e) => setFacilitiesActualCost(e.target.value)}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Estimated Cost Notes</Label>
                  <Textarea
                    placeholder="Optional notes…"
                    value={facilitiesEstimatedCostNotes}
                    onChange={(e) => setFacilitiesEstimatedCostNotes(e.target.value)}
                    className="min-h-[100px]"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Actual Cost Notes</Label>
                  <Textarea
                    placeholder="Optional notes…"
                    value={facilitiesActualCostNotes}
                    onChange={(e) => setFacilitiesActualCostNotes(e.target.value)}
                    className="min-h-[100px]"
                  />
                </div>
              </div>
            </div>
          )}

          {isFacilitiesWorkspace && (
            <div className="space-y-4 rounded-lg border p-4 bg-muted/20">
              <div>
                <h3 className="text-sm font-semibold">Project Scoring</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Score is calculated after this Project is created.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Project Importance Overall</Label>
                  <Select value={facilitiesProjectImportanceOverall} onValueChange={setFacilitiesProjectImportanceOverall}>
                    <SelectTrigger>
                      <SelectValue placeholder="Select…" />
                    </SelectTrigger>
                    <SelectContent>
                      {PROJECT_IMPORTANCE_OPTIONS.map((n) => (
                        <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Project Importance Score</Label>
                  <Input disabled readOnly value={formatScorePercent(getImportanceScoreFraction(facilitiesProjectImportanceOverall === "" ? null : Number(facilitiesProjectImportanceOverall)))} />
                </div>
                <div className="space-y-2">
                  <Label>Project Score</Label>
                  <Select value={facilitiesProjectScore} onValueChange={setFacilitiesProjectScore}>
                    <SelectTrigger>
                      <SelectValue placeholder="Select…" />
                    </SelectTrigger>
                    <SelectContent>
                      {PROJECT_SCORE_OPTIONS.map((n) => (
                        <SelectItem key={n} value={String(n)}>{n}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Score</Label>
                  <Input disabled readOnly value="Calculated after creation" />
                </div>
              </div>
            </div>
          )}

          {fromRequest && (
            <div className="space-y-4 rounded-lg border p-4 bg-muted/20">
              <div>
                <h3 className="text-sm font-semibold">Project Setup Details</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Required for Projects created from an approved Project Request.</p>
              </div>

              <ProjectOwnersPicker users={systemWideUsers} selected={selectedOwnerIds} onToggle={toggleOwner} />

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="expected-start">
                    Expected Start Date <span className="text-destructive">*</span>
                  </Label>
                  <DateInput id="expected-start" value={expectedStartDate} onChange={(e) => setExpectedStartDate(e.target.value)} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="expected-finish">
                    Expected Finish Date <span className="text-destructive">*</span>
                  </Label>
                  <DateInput id="expected-finish" value={expectedFinishDate} onChange={(e) => setExpectedFinishDate(e.target.value)} />
                </div>
              </div>
              <ProjectDurationField
                id="expected-total-initial-days"
                label="Expected Total Initial Days"
                calculatedValue={calculatedExpectedDays}
                manualText={expectedDaysManual}
                onManualTextChange={setExpectedDaysManual}
                sourceLabel="Expected Start/Finish Date"
                disabled={isSubmitting}
              />

              <div className="space-y-2">
                <Label htmlFor="expense-type">
                  Expense Type <span className="text-destructive">*</span>
                </Label>
                <Select value={expenseTypeId} onValueChange={setExpenseTypeId}>
                  <SelectTrigger id="expense-type">
                    <SelectValue placeholder="Select an Expense Type…" />
                  </SelectTrigger>
                  <SelectContent>
                    {expenseTypes.map((t) => (
                      <SelectItem key={t.id} value={t.id}>
                        {t.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Budget was removed entirely — no field, no input, no
                  replacement. Estimated Cost / Actual Cost are no longer
                  user-entered: both are derived from this Project's own
                  Activities (lib/services/project-financials-service.ts).
                  At creation time there are normally no Activities yet, so
                  both naturally start at €0.00 — shown here as fixed
                  readonly text (not even a live preview input, since there
                  is nothing yet to compute from). */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="estimated-cost">Estimated Cost (EUR)</Label>
                  <Input
                    id="estimated-cost"
                    type="text"
                    inputMode="none"
                    readOnly
                    aria-readonly="true"
                    tabIndex={-1}
                    value="€0.00"
                    className="cursor-default bg-muted/40"
                  />
                  <p className="text-xs text-muted-foreground">Calculated automatically from this Project's Activities once created.</p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="actual-cost">Actual Cost (EUR)</Label>
                  <Input
                    id="actual-cost"
                    type="text"
                    inputMode="none"
                    readOnly
                    aria-readonly="true"
                    tabIndex={-1}
                    value="€0.00"
                    className="cursor-default bg-muted/40"
                  />
                  <p className="text-xs text-muted-foreground">Calculated automatically once Activities are completed.</p>
                </div>
              </div>

              <div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" className="h-4 w-4 rounded" checked={external} onChange={(e) => setExternal(e.target.checked)} />
                  <span className="text-sm font-medium">External</span>
                </label>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <Label>Success Target</Label>
            <Textarea
              {...register("successTarget")}
              placeholder="What does success look like?"
              className="min-h-[80px]"
            />
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                className="h-4 w-4 rounded"
                {...register("isGoal")}
              />
              <span className="text-sm font-medium">This project is a Goal</span>
            </label>
            <p className="text-xs text-muted-foreground">
              Mark this project as a yearly goal for tracking purposes.
            </p>
          </div>

          {/* Owner(s) of a manual Project — fromRequest renders its own
              picker inside "Project Setup Details" above. */}
          {!fromRequest && <ProjectOwnersPicker users={systemWideUsers} selected={selectedOwnerIds} onToggle={toggleOwner} />}

          <div className="space-y-2">
            <Label>Members</Label>
            <p className="text-xs text-muted-foreground">
              {!inline && !fromRequest
                ? "Active users who belong to the implementing department(s)."
                : "Only users eligible for this department are listed."}
            </p>
            {/* Members are loaded from — and validated server-side against —
                the "Implemented by" Departments, so that is what gates the
                list (not "Department Belongs to"). */}
            {!inline && !fromRequest && implementedBy.length === 0 ? (
              <p className="text-xs text-muted-foreground border rounded-md px-3 py-2">
                Select an implementing department to see its members.
              </p>
            ) : (
              <SearchableCheckList
                id="project-members"
                testId="project-members"
                searchLabel="Search members"
                items={assignableUsers.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email }))}
                selected={selectedMemberIds}
                onToggle={toggleMember}
                searchPlaceholder="Search members by name or email…"
                emptyText="No eligible users for this department yet."
                noMatchText={(q) => `No members match "${q}".`}
              />
            )}
          </div>

          {/* Audience — Users: available in EVERY mode as of Phase 1.1
              (previously request-origin-only, unlike Owner(s) above, which
              stays fromRequest-gated and unchanged — Project Owner
              semantics are explicitly out of scope for this task). Any
              active user in the system, same system-wide (never
              Department-scoped) eligibility rule Owner(s) always used. */}
          <div className="space-y-2">
            <Label htmlFor="project-audience">Audience — Users</Label>
            <p id="project-audience-helper" className="text-xs text-muted-foreground">
              Optional — users who should be able to view this Project&apos;s progress without being a Member or an Owner. Any active user in the system.
            </p>
            <SearchableCheckList
              id="project-audience"
              testId="project-audience"
              searchLabel="Search audience users"
              ariaDescribedBy="project-audience-helper"
              items={systemWideUsers.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email }))}
              selected={selectedAudienceIds}
              onToggle={toggleAudienceMember}
              searchPlaceholder="Search by name or email…"
              emptyText="No active users exist yet."
              noMatchText={(q) => `No users match "${q}".`}
            />
          </div>

          {/* Organizational Audience (Phase 1) — available in EVERY mode,
              same as Audience — Users above. Two independent, searchable
              multi-select groups; selecting a Department/Business Unit
              here grants dynamic, live-resolved read access to its CURRENT
              active members — nothing is expanded into a static user list
              at submission time (see hasProjectViewAccess in
              lib/services/project-access-service.ts). */}
          <div className="space-y-2">
            <Label htmlFor="project-audience-departments">Audience — Departments</Label>
            <p id="project-audience-departments-helper" className="text-xs text-muted-foreground">
              Optional — every active member of the selected Department(s) can view this Project, dynamically.
            </p>
            <SearchableCheckList
              id="project-audience-departments"
              testId="project-audience-departments"
              searchLabel="Search audience departments"
              ariaDescribedBy="project-audience-departments-helper"
              items={audienceDepartmentOptions.map((d) => ({ id: d.id, label: d.name, icon: <Building2 className="h-3.5 w-3.5 text-muted-foreground" /> }))}
              selected={selectedAudienceDepartmentIds}
              onToggle={toggleAudienceDepartment}
              searchPlaceholder="Search departments…"
              emptyText="No active departments exist."
              noMatchText={(q) => `No departments match "${q}".`}
            />
          </div>

          {/* Business Unit Audience is NOT offered when creating a Project
              from a Project Request — rejected server-side too (see
              createProjectFromRequestSchema). Standalone/inline unchanged. */}
          {!fromRequest && (
          <div className="space-y-2">
            <Label htmlFor="project-audience-business-units">Audience — Business Units</Label>
            <p id="project-audience-business-units-helper" className="text-xs text-muted-foreground">
              Optional — every active member of any Department under the selected Business Unit(s) can view this Project, dynamically.
            </p>
            <SearchableCheckList
              id="project-audience-business-units"
              testId="project-audience-business-units"
              searchLabel="Search audience business units"
              ariaDescribedBy="project-audience-business-units-helper"
              items={audienceBusinessUnitOptions.map((b) => ({ id: b.id, label: b.name, icon: <Briefcase className="h-3.5 w-3.5 text-muted-foreground" /> }))}
              selected={selectedAudienceBusinessUnitIds}
              onToggle={toggleAudienceBusinessUnit}
              searchPlaceholder="Search business units…"
              emptyText="No business units exist."
              noMatchText={(q) => `No business units match "${q}".`}
            />
          </div>
          )}

          {/* Responsible People (Phase 2) — a PERMANENT, independent
              relationship, deliberately separate from Owner(s)/Members/
              Audience above (never written into any of those). Same
              system-wide "any active user in the system" eligibility,
              available in EVERY mode, read-only visibility identical to
              Audience — see buildProjectAudienceWhere in
              lib/services/project-access-service.ts. */}
          <div className="space-y-2">
            <Label htmlFor="project-responsible-people">Responsible People</Label>
            <p id="project-responsible-people-helper" className="text-xs text-muted-foreground">
              Optional — users responsible for this Project, independent of Owner(s), Members and Audience. Any active user in the system.
            </p>
            <SearchableCheckList
              id="project-responsible-people"
              testId="project-responsible-people"
              searchLabel="Search responsible people"
              ariaDescribedBy="project-responsible-people-helper"
              items={systemWideUsers.map((u) => ({ id: u.id, label: u.name ?? u.email, searchText: u.email }))}
              selected={selectedResponsiblePeopleIds}
              onToggle={toggleResponsiblePerson}
              searchPlaceholder="Search by name or email…"
              emptyText="No active users exist yet."
              noMatchText={(q) => `No users match "${q}".`}
            />
          </div>

          <PendingAttachmentsField
            files={attachments.files}
            onFilesChange={attachments.setFiles}
            disabled={isSubmitting}
            canUpload={canUploadAttachments}
            unavailableMessage={
              inline
                ? "You don't have permission to attach files to a Project in this department."
                : "You don't have permission to attach files to a Project in the selected department."
            }
            neutralMessage={!inline && !fromRequest ? "Select a department to enable project attachments." : undefined}
          />

          <div className="flex justify-end gap-3 pt-2">
            {inline ? (
              <Button type="button" variant="outline" onClick={onCancel} disabled={isSubmitting}>
                Cancel
              </Button>
            ) : (
              <Button type="button" variant="outline" asChild>
                <Link href="/projects">Cancel</Link>
              </Button>
            )}
            <Button type="submit" disabled={isSubmitting}>
              {isSubmitting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Create Project
            </Button>
          </div>
        </CardContent>
      </Card>
    </form>
  );
}
