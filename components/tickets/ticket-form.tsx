"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { useForm, useWatch, type Control } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { createTicketSchema } from "@/lib/validations";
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
import { Check, Loader2, Paperclip, Plus } from "lucide-react";
import { AttachmentDropzone, StagedAttachmentList } from "@/components/attachments/attachment-dropzone";
import { uploadAttachmentFile } from "@/lib/attachment-upload-client";
import { SimpleCommentBox } from "@/components/tickets/simple-comment-box";
import { ProjectCreateDialog } from "@/components/projects/project-create-dialog";
import { ActivityCreateDialog } from "@/components/activities/activity-create-dialog";
import { SHOW_SUBDEPARTMENT_SHARE_CHECKBOX } from "@/lib/ticket-sharing-ui";
import type { ShareDepartmentChoices } from "@/lib/services/ticket-share-department-service";
import { ShareDepartmentPicker } from "@/components/tickets/share-department-picker";
import { KbTicketSuggestions } from "@/components/knowledge-base/kb-ticket-suggestions";

/**
 * Pure decision logic (exported so it's the SAME function both the
 * component below and scripts/test-new-ticket-department-scoped-link-permission.ts
 * exercise — never a reimplementation for testing purposes) for whether
 * ticket.linkProjectActivity is available for the CURRENTLY SELECTED
 * destination department: a global grant covers every selection; a
 * department-scoped grant only covers its own department(s); with no
 * department selected yet, linking is never presented as authorized for an
 * arbitrary/unknown destination. See CreateTicketFormProps.hasGlobalLinkPermission's
 * own doc comment for why this can't be a single server-resolved boolean.
 */
export function computeCanLinkProjectActivityHere(params: {
  selectedDepartmentId: string | undefined;
  hasGlobalLinkPermission: boolean;
  linkPermissionDepartmentIds: string[];
}): boolean {
  return !!params.selectedDepartmentId && (params.hasGlobalLinkPermission || params.linkPermissionDepartmentIds.includes(params.selectedDepartmentId));
}

/**
 * Pure, minimal client-side compatibility check: is an entity whose OWN
 * department is `entityDepartmentId` still usable once the ticket's
 * destination department is `selectedDepartmentId`? Mirrors, in the
 * smallest form appropriate for DRAFT (not-yet-submitted) client state,
 * the same department-compatibility leniency validateTicketProjectActivityLink
 * (lib/services/department-scope-service.ts) enforces server-side — a
 * null/legacy departmentId is compatible with any destination — WITHOUT
 * reimplementing that function's full rule (Project<->Activity pair
 * consistency, existence, etc.), which stays server-side-only and
 * authoritative. This only ever decides whether the CLIENT proactively
 * clears a draft; it is never used to accept/reject an actual submission.
 */
export function isDraftEntityCompatibleWithDepartment(
  entityDepartmentId: string | null | undefined,
  selectedDepartmentId: string | undefined
): boolean {
  if (!entityDepartmentId) return true;
  return entityDepartmentId === selectedDepartmentId;
}

/**
 * Pure decision logic for whether a staged Project/Activity draft link must
 * be cleared because the just-selected department no longer supports it —
 * deterministic, and exported for the same direct-testing reason as
 * computeCanLinkProjectActivityHere above. Two independent reasons, either
 * one sufficient:
 *   1. Linking itself is no longer authorized for the selected department
 *      at all (canLinkProjectActivityHere is false).
 *   2. Linking IS still authorized (e.g. a global grant covers every
 *      department), but the SPECIFIC staged Project/Activity belongs to a
 *      different department than the one now selected — see
 *      isDraftEntityCompatibleWithDepartment above.
 * Only ever true when there's actually something to clear (never fires a
 * needless clear/toast on a department that already had no draft link).
 */
export function shouldClearDraftProjectActivityLink(params: {
  canLinkProjectActivityHere: boolean;
  hasDraftProjectId: boolean;
  hasDraftActivityId: boolean;
  draftProjectDepartmentId?: string | null;
  draftActivityDepartmentId?: string | null;
  selectedDepartmentId: string | undefined;
}): boolean {
  if (!params.hasDraftProjectId && !params.hasDraftActivityId) return false;
  if (!params.canLinkProjectActivityHere) return true;
  if (params.hasDraftProjectId && !isDraftEntityCompatibleWithDepartment(params.draftProjectDepartmentId, params.selectedDepartmentId)) return true;
  if (params.hasDraftActivityId && !isDraftEntityCompatibleWithDepartment(params.draftActivityDepartmentId, params.selectedDepartmentId)) return true;
  return false;
}

// Client-form-only tightening of the shared createTicketSchema: departmentId
// is required HERE (this form always has a real department to submit —
// either the sole accessible one, pre-filled via defaultDepartmentId, or an
// explicit user choice), so the field gets a real react-hook-form validation
// error instead of silently allowing an empty value. The server-side
// createTicketSchema itself is left untouched/optional — POST /api/tickets
// legitimately accepts an omitted departmentId from other callers (it then
// inherits one from a linked project or falls back to the caller's active
// workspace; see resolveDepartmentForCreate), and that fallback chain is not
// something this form should narrow. Whatever the user submits here is still
// independently re-validated against real department membership/permission
// server-side (resolveDepartmentForCreate) — this schema only improves the
// client-side UX, it is never the authority on what's actually allowed.
const createTicketFormSchema = createTicketSchema.extend({
  departmentId: z.string().min(1, "Department is required"),
});
type CreateTicketFormValues = z.infer<typeof createTicketFormSchema>;

/**
 * Feeds the typed title/description to the Knowledge Base suggestions.
 * useWatch keeps the per-keystroke re-render inside this small component;
 * watch() in the form body would re-render the whole Create Ticket form on
 * every keystroke in those two fields.
 */
function KbSuggestionsForForm({ control, departmentId, ticketCategoryId }: { control: Control<CreateTicketFormValues>; departmentId?: string | null; ticketCategoryId?: string | null }) {
  const [title, description] = useWatch({ control, name: ["title", "description"] });
  return <KbTicketSuggestions departmentId={departmentId} ticketCategoryId={ticketCategoryId} title={title} description={description} />;
}

interface TicketFormProject {
  id: string;
  title: string;
  /** The project's OWN department — used only to decide whether a staged draft must be cleared on a department change (isDraftEntityCompatibleWithDepartment above); never re-sent to the server as an override. */
  departmentId: string | null;
}
interface TicketFormActivity {
  id: string;
  title: string;
  projectId: string | null;
  /** Same as TicketFormProject.departmentId above. */
  departmentId: string | null;
}

interface CreateTicketFormProps {
  categories: Array<{ id: string; name: string; departmentId: string | null }>;
  priorities: Array<{ id: string; name: string; color: string; level: number; departmentId: string | null }>;
  /** Every valid ticket DESTINATION department (every active department in the org — see getTicketDestinationDepartments) — NOT scoped to ones the requester belongs to. Always rendered, even when it's a single entry. */
  departments: Array<{ id: string; name: string; companyName?: string | null }>;
  /** Active workspace's department — pre-selected as the default destination, but always changeable via the always-rendered Department field above. */
  defaultDepartmentId?: string | null;
  /**
   * Same underlying permission (ticket.linkProjectActivity) as the Ticket
   * detail page and the generic PATCH route, resolved the same
   * department-aware way (hasEffectiveEntityPermission's own two halves,
   * computed server-side in app/(main)/tickets/new/page.tsx) — but THIS
   * form has no fixed ticket yet, so the department to check against is
   * whichever one is currently SELECTED, not a single server-resolved
   * value. `hasGlobalLinkPermission` (true = every destination is
   * eligible) and `linkPermissionDepartmentIds` (department-scoped grants)
   * are combined against `selectedDepartmentId` below into the actual
   * per-render decision — see `canLinkProjectActivityHere`. Never trust the
   * active workspace for this: POST /api/tickets is still the real
   * authority, re-deriving and re-checking against the actual resolved
   * destination department server-side regardless of what this evaluates to.
   */
  hasGlobalLinkPermission: boolean;
  /** Destination departments (a subset of `departments` above) where the user's own DepartmentMembership/custom Department role grants ticket.linkProjectActivity — see hasGlobalLinkPermission's own doc comment. */
  linkPermissionDepartmentIds: string[];
  /** Departments (within `departments`) the current user also holds project.create in — bounds which departments show "+ New Project", reusing the same getAccessibleDepartmentSummaries the rest of the app uses for this permission, never a second/parallel check. */
  projectCreateDepartmentIds: string[];
  /** Same, for activity.create. */
  activityCreateDepartmentIds: string[];
  /** Project access + activity.create in any authorized scope (Project-linked creation rule) — opens the inline dialog in Project-required mode where activity.create isn't held for the selected department. */
  canCreateProjectActivityAnywhere?: boolean;
  /**
   * Departments (a subset of projectCreateDepartmentIds) where the user ALSO
   * holds effective project.edit (global grant OR that department's own
   * grant — the hasEffectiveEntityPermission union, computed server-side in
   * app/(main)/tickets/new/page.tsx). project.create never implies
   * project.edit; this governs whether the inline "+ New Project" dialog
   * offers attachment selection for the currently-selected department. The
   * client only checks membership in this server-truth set — POST
   * /api/projects/[id]/attachments still independently re-checks the real
   * permission and is the actual authority.
   */
  projectEditDepartmentIds: string[];
  /** Same, for activity.edit / the inline "+ New Activity" dialog. */
  activityEditDepartmentIds: string[];
  /** The current user's own active Departments for "Share with my department" (never the destination list) — see ticket-share-department-service.ts. */
  shareDepartmentChoices?: ShareDepartmentChoices;
}

export function CreateTicketForm({
  categories,
  priorities,
  departments: initialDepartments,
  defaultDepartmentId,
  hasGlobalLinkPermission,
  linkPermissionDepartmentIds,
  projectCreateDepartmentIds,
  activityCreateDepartmentIds,
  canCreateProjectActivityAnywhere = false,
  projectEditDepartmentIds,
  activityEditDepartmentIds,
  shareDepartmentChoices = { options: [], defaultId: null },
}: CreateTicketFormProps) {
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Destination list as currently known to be eligible — starts from the
  // server-filtered list; a destination the server later refuses (Create
  // Tickets to Own Department, e.g. a membership/permission change since
  // page load) is dropped from it and its selection cleared.
  const [departments, setDepartments] = useState(initialDepartments);
  const [destinationError, setDestinationError] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [pendingComments, setPendingComments] = useState<string[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [shareDepartmentError, setShareDepartmentError] = useState<string | null>(null);
  const [projects, setProjects] = useState<TicketFormProject[]>([]);
  const [activities, setActivities] = useState<TicketFormActivity[]>([]);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [activityDialogOpen, setActivityDialogOpen] = useState(false);

  const {
    register,
    handleSubmit,
    setValue,
    watch,
    control,
    formState: { errors },
  } = useForm<CreateTicketFormValues>({
    resolver: zodResolver(createTicketFormSchema),
    defaultValues: { departmentId: defaultDepartmentId ?? undefined },
  });

  const selectedDepartmentId = watch("departmentId") ?? defaultDepartmentId ?? undefined;
  // The actual per-render linking decision — a global grant covers every
  // selection, a department-scoped one only covers its own department(s);
  // with NO department selected yet, linking is never presented as
  // authorized for an arbitrary/unknown destination (see
  // hasGlobalLinkPermission's own doc comment above for why this can't
  // just be a single server-resolved boolean the way the Ticket detail
  // page's canLinkProjectActivity is).
  const canLinkProjectActivityHere = computeCanLinkProjectActivityHere({ selectedDepartmentId, hasGlobalLinkPermission, linkPermissionDepartmentIds });
  const [subDepartments, setSubDepartments] = useState<Array<{ id: string; name: string }>>([]);

  // Sub-departments are scoped to whichever department is currently
  // selected (explicit choice, or the single default) — re-fetched
  // whenever it changes, cleared if none is resolved yet.
  useEffect(() => {
    setValue("subDepartmentId", undefined);
    setValue("shareWithSubDepartment", false);
    if (!selectedDepartmentId) {
      setSubDepartments([]);
      return;
    }
    fetch(`/api/departments/${selectedDepartmentId}/sub-departments`)
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setSubDepartments(Array.isArray(options) ? options : []))
      .catch(() => setSubDepartments([]));
  }, [selectedDepartmentId, setValue]);

  // Project/Activity options — fetched from the SAME department-scoped,
  // already-authorized endpoints the standalone Projects/Activities list
  // pages use (GET /api/projects?departmentId=, GET /api/activities?departmentId=),
  // never an unbounded "every project in the system" query. Re-fetched
  // whenever the selected department changes (mirrors the sub-department
  // effect above); a previously-selected project/activity that doesn't
  // belong to the NEW department's list is cleared, never silently kept —
  // a ticket must never submit a cross-department Project/Activity link
  // (validateTicketProjectActivityLink is still the final, authoritative
  // check server-side; this only keeps the UI from ever offering or
  // preserving an invalid choice). Only fetched at all when the user can
  // link a ticket to a Project/Activity in the first place — same hard
  // System-Admin-only rule as everywhere else this link is gated.
  //
  // The result is MERGED into (never blindly replaces) local state, and the
  // "clear an invalid selection" step only ever runs when `prevDepartmentIdRef`
  // proves the department genuinely changed between renders. Both guard
  // against the same real race: this fetch can still be in flight when the
  // user inline-creates a Project/Activity (a separate, faster local state
  // update — see handleProjectCreated/handleActivityCreated below). Without
  // these guards, this fetch's OWN department hadn't changed at all — a
  // slow response resolving after that local update would overwrite the
  // freshly-added entry and, worse, treat the just-created (and just
  // selected) id as "not in the list" and wipe the selection.
  const prevDepartmentIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Deterministic draft-link clearing — runs IMMEDIATELY on every
    // department change, synchronously, using only already-known local
    // state (never waits on the network fetch below, which is the
    // "candidate list" concern, not the authorization/compatibility
    // concern). Two independent reasons a staged Project/Activity can no
    // longer stand: (1) linking itself isn't authorized for the newly
    // selected department at all, or (2) linking IS still authorized (e.g.
    // a global grant covers every department) but the SPECIFIC staged
    // entity belongs to a different department than the one now selected —
    // see shouldClearDraftProjectActivityLink's own doc comment. Without
    // this immediate check, a global-grant user switching departments with
    // a staged cross-department entity relied entirely on the async fetch
    // below resolving before any submit — a real race window a fast submit
    // could beat, silently posting a stale projectId/activityId. Never
    // moves or alters the Project/Activity itself — only the ticket's DRAFT
    // selection, which doesn't exist as a real link until submission.
    const currentProjectId = watch("projectId");
    const currentActivityId = watch("activityId");
    const shouldClear = shouldClearDraftProjectActivityLink({
      canLinkProjectActivityHere,
      hasDraftProjectId: !!currentProjectId,
      hasDraftActivityId: !!currentActivityId,
      draftProjectDepartmentId: currentProjectId ? projects.find((p) => p.id === currentProjectId)?.departmentId ?? null : null,
      draftActivityDepartmentId: currentActivityId ? activities.find((a) => a.id === currentActivityId)?.departmentId ?? null : null,
      selectedDepartmentId,
    });
    if (shouldClear) {
      setValue("projectId", undefined);
      setValue("activityId", undefined);
      setSelectedProjectId("");
      toast.info("Linked project/activity was cleared — it isn't available for the selected department.");
    }

    if (!canLinkProjectActivityHere || !selectedDepartmentId) {
      prevDepartmentIdRef.current = selectedDepartmentId;
      setProjects([]);
      setActivities([]);
      return;
    }
    const isRealDepartmentChange = prevDepartmentIdRef.current !== undefined && prevDepartmentIdRef.current !== selectedDepartmentId;
    let cancelled = false;
    Promise.all([
      fetch(`/api/projects?departmentId=${selectedDepartmentId}&limit=100`).then((r) => (r.ok ? r.json() : { projects: [] })),
      fetch(`/api/activities?departmentId=${selectedDepartmentId}`).then((r) => (r.ok ? r.json() : [])),
    ])
      .then(([projectsRes, activitiesRes]) => {
        if (cancelled) return;
        const fetchedProjects: TicketFormProject[] = Array.isArray(projectsRes?.projects)
          ? projectsRes.projects.map((p: any) => ({ id: p.id, title: p.title, departmentId: p.departmentId ?? null }))
          : [];
        const fetchedActivities: TicketFormActivity[] = Array.isArray(activitiesRes)
          ? activitiesRes.filter((a: any) => !a.isCompleted).map((a: any) => ({ id: a.id, title: a.title, projectId: a.projectId ?? null, departmentId: a.departmentId ?? null }))
          : [];
        setProjects((prev) => [...fetchedProjects, ...prev.filter((p) => !fetchedProjects.some((fp) => fp.id === p.id))]);
        setActivities((prev) => [...fetchedActivities, ...prev.filter((a) => !fetchedActivities.some((fa) => fa.id === a.id))]);

        if (isRealDepartmentChange) {
          const currentProjectId = watch("projectId");
          const currentActivityId = watch("activityId");
          const projectStillValid = !currentProjectId || fetchedProjects.some((p) => p.id === currentProjectId);
          const activityStillValid = !currentActivityId || fetchedActivities.some((a) => a.id === currentActivityId);
          if (!projectStillValid) {
            setValue("projectId", undefined);
            setSelectedProjectId("");
            setValue("activityId", undefined);
          } else if (!activityStillValid) {
            setValue("activityId", undefined);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProjects([]);
          setActivities([]);
        }
      });
    prevDepartmentIdRef.current = selectedDepartmentId;
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDepartmentId, canLinkProjectActivityHere]);

  const canCreateProjectHere = canLinkProjectActivityHere && !!selectedDepartmentId && projectCreateDepartmentIds.includes(selectedDepartmentId);
  const canCreateStandaloneActivityHere = canLinkProjectActivityHere && !!selectedDepartmentId && activityCreateDepartmentIds.includes(selectedDepartmentId);
  const canCreateActivityHere = canCreateStandaloneActivityHere || (canLinkProjectActivityHere && !!selectedDepartmentId && canCreateProjectActivityAnywhere);
  // Purely a membership check against the server-computed set above — never
  // a fresh permission decision made here.
  const canEditProjectHere: boolean | null = selectedDepartmentId ? projectEditDepartmentIds.includes(selectedDepartmentId) : null;
  const canEditActivityHere: boolean | null = selectedDepartmentId ? activityEditDepartmentIds.includes(selectedDepartmentId) : null;

  const selectProject = (projectId: string | null) => {
    setValue("projectId", projectId ?? undefined);
    setSelectedProjectId(projectId ?? "");
  };

  const selectActivity = (activity: TicketFormActivity | null) => {
    setValue("activityId", activity?.id ?? undefined);
    // Keep Project/Activity consistent regardless of HOW the activity was
    // chosen (manual select or inline creation) — an activity that belongs
    // to a project must make that project the ticket's selected project
    // too, so the ticket can never submit projectId=A + activityId=<an
    // activity under B>. validateTicketProjectActivityLink is still the
    // real, final authority server-side; this just keeps the client from
    // ever assembling the invalid combination in the first place.
    if (activity?.projectId && activity.projectId !== watch("projectId")) {
      selectProject(activity.projectId);
    }
  };

  // Selecting a JUST-inline-created Project/Activity can't happen in the
  // SAME commit as adding it to the `projects`/`activities` list: Radix
  // Select's hidden native-<select> autofill sync (SelectBubbleInput) can
  // fire a spurious empty-value change event when the value changes to an
  // id whose <SelectItem>/<option> wasn't registered in the DOM yet at that
  // exact moment — which this app's own onValueChange would otherwise
  // interpret as "the user cleared the selection". Queuing the actual
  // selection as "pending" and applying it only once the corresponding
  // effect below observes the item is REALLY present in `projects`/
  // `activities` guarantees the <SelectItem> exists before the value ever
  // points at it — a real React-lifecycle fix, not a setTimeout guess.
  const [pendingProjectSelection, setPendingProjectSelection] = useState<string | null>(null);
  const [pendingActivitySelection, setPendingActivitySelection] = useState<TicketFormActivity | null>(null);

  useEffect(() => {
    if (pendingProjectSelection && projects.some((p) => p.id === pendingProjectSelection)) {
      selectProject(pendingProjectSelection);
      setPendingProjectSelection(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, pendingProjectSelection]);

  useEffect(() => {
    if (pendingActivitySelection && activities.some((a) => a.id === pendingActivitySelection.id)) {
      selectActivity(pendingActivitySelection);
      setPendingActivitySelection(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activities, pendingActivitySelection]);

  const handleProjectCreated = (project: TicketFormProject) => {
    setProjects((prev) => (prev.some((p) => p.id === project.id) ? prev : [...prev, project]));
    setPendingProjectSelection(project.id);
  };

  const handleActivityCreated = (activity: { id: string; title: string; projectId: string | null; project: { id: string; title: string } | null }) => {
    // Neither the Activity Create API response nor its Project reference
    // carries departmentId directly — but ActivityCreateDialog below is
    // only ever rendered with departmentId={selectedDepartmentId}, so the
    // just-created activity (and its project, if any — a project an
    // activity is created under must already share its department) is
    // guaranteed to belong to whichever department is currently selected.
    setActivities((prev) => (prev.some((a) => a.id === activity.id) ? prev : [...prev, { id: activity.id, title: activity.title, projectId: activity.projectId, departmentId: selectedDepartmentId ?? null }]));
    if (activity.project) {
      setProjects((prev) => (prev.some((p) => p.id === activity.project!.id) ? prev : [...prev, { ...activity.project!, departmentId: selectedDepartmentId ?? null }]));
    }
    setPendingActivitySelection({ id: activity.id, title: activity.title, projectId: activity.projectId, departmentId: selectedDepartmentId ?? null });
  };

  // Category/Priority are fetched once (server-side) scoped to the union of
  // every accessible department, then re-filtered here to strictly the
  // currently-selected department (every category/priority is now
  // department-owned, no more global fallback) — mirrors the sub-department
  // reactive-refetch above, just client-side since the full list is already
  // in hand. Clears any previously-selected value that no longer belongs to
  // the newly-selected department, same as subDepartmentId above.
  const visibleCategories = categories.filter((c) => c.departmentId === selectedDepartmentId);
  const visiblePriorities = priorities.filter((p) => p.departmentId === selectedDepartmentId);

  useEffect(() => {
    const currentCategoryId = watch("categoryId");
    if (currentCategoryId && !visibleCategories.some((c) => c.id === currentCategoryId)) {
      setValue("categoryId", undefined);
    }
    const currentPriorityId = watch("priorityId");
    if (currentPriorityId && !visiblePriorities.some((p) => p.id === currentPriorityId)) {
      setValue("priorityId", undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDepartmentId]);

  const uploadAttachment = async (ticketId: string, file: File) => {
    const result = await uploadAttachmentFile(`/api/tickets/${ticketId}/attachments`, file);
    if (!result.ok) throw new Error(`${file.name}: ${result.error}`);
  };

  const postInitialMessage = async (ticketId: string, body: string) => {
    await fetch(`/api/tickets/${ticketId}/reply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body, direction: "INBOUND", isInternal: false }),
    });
  };

  const onSubmit = async (data: CreateTicketFormValues) => {
    // The sharing Department is only sent while sharing is on; with several
    // Departments and no primary one the user must pick it (never guessed).
    const payload = { ...data, shareDepartmentId: data.shareWithDepartment ? data.shareDepartmentId ?? shareDepartmentChoices.defaultId ?? undefined : undefined };
    if (payload.shareWithDepartment && !payload.shareDepartmentId) {
      setShareDepartmentError(shareDepartmentChoices.options.length === 0 ? "You have no active Department to share this ticket with." : "Select which of your Departments to share this ticket with.");
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        if (err?.code === "own_department_ticket_creation_not_allowed") {
          // Stale eligibility: never keep (or silently re-submit to) a
          // destination the server just refused.
          setDepartments((prev) => prev.filter((d) => d.id !== data.departmentId));
          setValue("departmentId", "" as any, { shouldValidate: false });
          setDestinationError(err.error);
        }
        throw new Error(err.error ?? "Failed to create ticket");
      }

      const ticket = await res.json();

      // Upload attachments (best-effort, non-blocking on error)
      if (files.length > 0) {
        const results = await Promise.allSettled(files.map((f) => uploadAttachment(ticket.id, f)));
        const failedUploads = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
        if (failedUploads.length > 0) {
          toast.error(`${failedUploads.length} attachment(s) could not be uploaded: ${failedUploads.map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason))).join("; ")}`);
        }
      }

      // Post any saved initial messages
      if (pendingComments.length > 0) {
        await Promise.allSettled(
          pendingComments.map((body) => postInitialMessage(ticket.id, body))
        );
      }

      toast.success("Ticket created successfully!");
      router.push(`/tickets/${ticket.id}`);
    } catch (error: any) {
      toast.error(error.message ?? "Something went wrong");
      setIsSubmitting(false);
    }
  };

  const handleInitialComment = async (text: string) => {
    setPendingComments((prev) => [...prev, text]);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <div className="grid gap-6 lg:grid-cols-3">
        {/* ── Left: main content (2/3) ─────────────────────────── */}
        <div className="lg:col-span-2 space-y-5">
          {/* Ticket details */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Ticket Details</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="title">
                  Title <span className="text-destructive">*</span>
                </Label>
                <Input
                  id="title"
                  placeholder="Brief summary of your issue…"
                  {...register("title")}
                />
                {errors.title && (
                  <p className="text-xs text-destructive">{errors.title.message}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="description">
                  Description <span className="text-destructive">*</span>
                </Label>
                <Textarea
                  id="description"
                  placeholder="Describe the issue in detail. Include steps to reproduce, error messages, what you expected vs what happened…"
                  className="min-h-[160px] resize-y"
                  {...register("description")}
                />
                {errors.description && (
                  <p className="text-xs text-destructive">{errors.description.message}</p>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Knowledge Base suggestions — advisory only; never blocks submission. */}
          <KbSuggestionsForForm control={control} departmentId={selectedDepartmentId} ticketCategoryId={watch("categoryId")} />

          {/* Attachments */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex items-center gap-2 text-base">
                <Paperclip className="h-4 w-4" />
                Attachments
                {files.length > 0 && (
                  <span className="ml-auto text-xs font-normal text-muted-foreground">
                    {files.length} file{files.length !== 1 ? "s" : ""} selected
                  </span>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                <AttachmentDropzone existing={files} disabled={isSubmitting} onFiles={(added) => setFiles((prev) => [...prev, ...added])} />
                <StagedAttachmentList files={files} disabled={isSubmitting} onRemove={(i) => setFiles((prev) => prev.filter((_, idx) => idx !== i))} />
              </div>
            </CardContent>
          </Card>

          {/* Initial message */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Initial Message</CardTitle>
              <p className="text-xs text-muted-foreground">
                Optional message to the IT team — sent after your ticket is submitted.
              </p>
            </CardHeader>
            <CardContent className="space-y-3">
              <SimpleCommentBox
                onSubmit={handleInitialComment}
                placeholder="Add context, urgency details, or ask a quick question…"
              />
              {pendingComments.length > 0 && (
                <p className="flex items-center gap-1.5 text-xs text-emerald-600">
                  <Check className="h-3 w-3" />
                  {pendingComments.length} message
                  {pendingComments.length > 1 ? "s" : ""} saved — will be posted with ticket
                </p>
              )}
            </CardContent>
          </Card>
        </div>

        {/* ── Right: sidebar (1/3) ─────────────────────────────── */}
        <div className="space-y-4">
          {/* Properties */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Properties</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Destination department — the ticket's actual owning
                  departmentId (existing Ticket data model/creation
                  architecture; see resolveTicketDestinationDepartment
                  server-side). `departments` is every ACTIVE department in
                  the organization (getTicketDestinationDepartments), NOT
                  scoped to ones the requester is a DepartmentMembership
                  member of — addressing a ticket to a department the
                  requester doesn't belong to (e.g. Finance -> IT) is the
                  whole point of this field, so it's never hidden just
                  because there'd only be one choice; a genuinely
                  single-department organization still shows the field with
                  that department pre-selected. Distinct from the "Share with
                  my department/sub-department" checkboxes below, which only
                  widen VISIBILITY of a ticket that already belongs to this
                  department — they never change which department owns it.
                  Category/Priority below are re-filtered to whichever
                  department is selected here — see
                  visibleCategories/visiblePriorities and the effect that
                  clears an invalid selection when this changes. */}
              <div className="space-y-1.5">
                <Label>
                  Department <span className="text-destructive">*</span>
                </Label>
                <Select
                  value={selectedDepartmentId && departments.some((d) => d.id === selectedDepartmentId) ? selectedDepartmentId : ""}
                  onValueChange={(v) => {
                    setDestinationError(null);
                    setValue("departmentId", v, { shouldValidate: true });
                  }}
                  disabled={departments.length === 0}
                >
                  <SelectTrigger data-testid="ticket-destination-department">
                    <SelectValue placeholder={departments.length === 0 ? "No eligible departments" : "Select department…"} />
                  </SelectTrigger>
                  <SelectContent>
                    {departments.map((d) => (
                      <SelectItem key={d.id} value={d.id}>
                        {destinationLabel(d, departments)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  This selection determines the department the ticket will be sent to, not your own department.
                </p>
                {departments.length === 0 && (
                  <p className="text-xs text-destructive" role="alert">
                    There are no departments you can currently send a ticket to. Contact an administrator if you need to raise a ticket with your own department.
                  </p>
                )}
                {destinationError && (
                  <p className="text-xs text-destructive" role="alert" data-testid="destination-error">
                    {destinationError}
                  </p>
                )}
                {errors.departmentId && (
                  <p className="text-xs text-destructive">{errors.departmentId.message}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label>Category</Label>
                <Select value={watch("categoryId") ?? ""} onValueChange={(v) => setValue("categoryId", v)}>
                  <SelectTrigger data-testid="ticket-category">
                    <SelectValue placeholder="Select category…" />
                  </SelectTrigger>
                  <SelectContent>
                    {visibleCategories.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label>Priority</Label>
                <Select value={watch("priorityId") ?? ""} onValueChange={(v) => setValue("priorityId", v)}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select priority…" />
                  </SelectTrigger>
                  <SelectContent>
                    {[...visiblePriorities].sort((a, b) => b.level - a.level).map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        <span className="flex items-center gap-2">
                          <span
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{ backgroundColor: p.color }}
                          />
                          {p.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {subDepartments.length > 0 && (
                <div className="space-y-1.5">
                  <Label>Sub-Department</Label>
                  <Select
                    value={watch("subDepartmentId") ?? "__none__"}
                    onValueChange={(v) => {
                      setValue("subDepartmentId", v === "__none__" ? undefined : v);
                      if (v === "__none__") setValue("shareWithSubDepartment", false);
                    }}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="None" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__none__">None</SelectItem>
                      {subDepartments.map((sd) => (
                        <SelectItem key={sd.id} value={sd.id}>
                          {sd.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="space-y-2">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded"
                    checked={watch("shareWithDepartment") ?? false}
                    disabled={shareDepartmentChoices.options.length === 0}
                    onChange={(e) => { setValue("shareWithDepartment", e.target.checked); setShareDepartmentError(null); }}
                  />
                  <span className="text-sm">Share with my department</span>
                </label>
                <ShareDepartmentPicker
                  choices={shareDepartmentChoices}
                  active={!!watch("shareWithDepartment")}
                  value={watch("shareDepartmentId") ?? null}
                  onChange={(id) => { setValue("shareDepartmentId", id); setShareDepartmentError(null); }}
                  error={shareDepartmentError}
                />
                {/* Temporarily hidden (UI only) — see lib/ticket-sharing-ui.ts. The form value keeps its default and the API still accepts it. */}
                {SHOW_SUBDEPARTMENT_SHARE_CHECKBOX && (
                  <>
                    <label className={`flex items-center gap-2 ${watch("subDepartmentId") ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}>
                      <input
                        type="checkbox"
                        className="h-4 w-4 rounded"
                        checked={watch("shareWithSubDepartment") ?? false}
                        disabled={!watch("subDepartmentId")}
                        onChange={(e) => setValue("shareWithSubDepartment", e.target.checked)}
                      />
                      <span className="text-sm">Share with my sub-department</span>
                    </label>
                    {!watch("subDepartmentId") && (
                      <p className="text-xs text-muted-foreground pl-6">Select a subdepartment before sharing with it.</p>
                    )}
                  </>
                )}
              </div>

              {canLinkProjectActivityHere && (
                <>
                  <div className="space-y-1.5">
                    <Label>Project</Label>
                    <div className="flex gap-1.5">
                      <Select
                        value={watch("projectId") ?? "_none"}
                        onValueChange={(v) => selectProject(v === "_none" ? null : v)}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder="No project" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="_none">No project</SelectItem>
                          {projects.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0 gap-1"
                        disabled={!canCreateProjectHere}
                        title={!selectedDepartmentId ? "Select a department first" : !canCreateProjectHere ? "You don't have permission to create a project in this department" : undefined}
                        onClick={() => setProjectDialogOpen(true)}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        New
                      </Button>
                    </div>
                    {!selectedDepartmentId && (
                      <p className="text-xs text-muted-foreground">Select a department before creating a project.</p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label>Activity</Label>
                    <div className="flex gap-1.5">
                      <Select
                        value={watch("activityId") ?? "_none"}
                        onValueChange={(v) => {
                          if (v === "_none") {
                            setValue("activityId", undefined);
                            return;
                          }
                          const activity = activities.find((a) => a.id === v);
                          if (activity) selectActivity(activity);
                        }}
                      >
                        <SelectTrigger>
                          <SelectValue placeholder="No activity" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="_none">No activity</SelectItem>
                          {activities
                            .filter(
                              (a) =>
                                !selectedProjectId ||
                                a.projectId === selectedProjectId
                            )
                            .map((a) => (
                              <SelectItem key={a.id} value={a.id}>
                                {a.title}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="shrink-0 gap-1"
                        disabled={!canCreateActivityHere}
                        title={!selectedDepartmentId ? "Select a department first" : !canCreateActivityHere ? "You don't have permission to create activities" : undefined}
                        onClick={() => setActivityDialogOpen(true)}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        New
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {selectedDepartmentId && (
            <>
              <ProjectCreateDialog
                open={projectDialogOpen}
                onOpenChange={setProjectDialogOpen}
                departmentId={selectedDepartmentId}
                departmentName={departments.find((d) => d.id === selectedDepartmentId)?.name}
                canUploadAttachments={!!canEditProjectHere}
                onCreated={handleProjectCreated}
              />
              <ActivityCreateDialog
                open={activityDialogOpen}
                onOpenChange={setActivityDialogOpen}
                departmentId={selectedDepartmentId}
                preselectedProjectId={selectedProjectId || null}
                canUploadAttachments={!!canEditActivityHere}
                requireProject={!canCreateStandaloneActivityHere}
                onCreated={handleActivityCreated}
              />
            </>
          )}

          <Button type="submit" className="w-full" size="lg" disabled={isSubmitting}>
            {isSubmitting ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Submitting…
              </>
            ) : (
              "Submit Ticket"
            )}
          </Button>
        </div>
      </div>
    </form>
  );
}

/** Department label for the destination list — the Company is appended only when another listed department shares the same name (e.g. "IT" in two companies). */
function destinationLabel(d: { id: string; name: string; companyName?: string | null }, all: Array<{ id: string; name: string; companyName?: string | null }>): string {
  const duplicate = all.some((o) => o.id !== d.id && o.name.localeCompare(d.name, undefined, { sensitivity: "base" }) === 0);
  return duplicate && d.companyName ? `${d.name} — ${d.companyName}` : d.name;
}
