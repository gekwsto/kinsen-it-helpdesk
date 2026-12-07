"use client";

import { SearchableCheckList } from "@/components/shared/searchable-check-list";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import { createProjectRequestSchema, type CreateProjectRequestInput } from "@/lib/validations";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { WorkspaceCombobox } from "@/components/projects/workspace-combobox";
import { WorkspaceMultiSelect, type WorkspaceMultiSelectOption } from "@/components/projects/workspace-multi-select";
import { Loader2 } from "lucide-react";
import { PROJECT_PRIORITY_LABEL } from "@/lib/project-priority";

interface DepartmentOption {
  id: string;
  name: string;
}
interface IntermediateApproverOption {
  id: string;
  name: string | null;
  email: string;
  /** Real hierarchy depth in the requester's verified SQLGeneral manager chain — 1 = direct manager, 2 = that manager's own manager, etc. (see resolveIntermediateApproverCandidates). Already in ascending hierarchy order as given. */
  level: number;
}

interface ApproverUserOption {
  id: string;
  name: string | null;
  email: string;
  companyName: string | null;
  departmentName: string | null;
}

interface ProjectRequestFormProps {
  /** Destination options: every ACTIVE Department across all Companies (listProjectRequestDestinationDepartments), independent of the requester's memberships. Always shown as a required, searchable picker. */
  departments: DepartmentOption[];
  /** Optional pre-selection (the active workspace's department when it's a real, active one) — still editable; never an authorization decision (the server re-validates the submitted destination). */
  defaultDepartmentId?: string;
  /**
   * Every eligible manager in the requester's OWN verified SQLGeneral
   * manager chain (direct manager, that manager's own manager, and so on),
   * already in ascending hierarchy order. Only non-empty when
   * managerStatus === "has_candidates".
   */
  intermediateApproverOptions: IntermediateApproverOption[];
  /**
   * Every ACTIVE application user except the requester (any Company /
   * Department / Workspace) — the Intermediate Approver picker's options.
   * The verified manager(s) above are only the default selection; the server
   * re-validates every selected id (active, not the requester).
   */
  approverUsers: ApproverUserOption[];
  /**
   * The page's own resolution of the requester's manager chain:
   * "has_candidates" (normal Intermediate Approval offered), "no_manager"
   * (verified: no manager — the stage is skipped automatically, unchanged
   * behaviour) or "unresolved" (the chain couldn't be verified — the
   * requester must tick Skip Intermediate Approval to submit).
   */
  managerStatus: "has_candidates" | "no_manager" | "unresolved";
  /** Shown in place of the manager picker when managerStatus is "unresolved". */
  managerUnavailableMessage?: string;
  /**
   * Departments where the requester EFFECTIVELY holds
   * projectRequest.skipFinalApproval (server-computed UI hint). The Skip
   * Final Approval checkbox is shown only while the selected department is
   * one of these; POST /api/project-requests re-checks it authoritatively.
   */
  skipFinalDepartmentIds: string[];
  /**
   * "Team Concerned" options: every ACTIVE Department in every Company
   * (listActiveDepartmentPickerOptions), independent of the requester's
   * memberships and active Department. POST /api/project-requests re-checks
   * every selected id.
   */
  teamConcernedOptions: WorkspaceMultiSelectOption[];
}

const IMPORTANCE_LEVELS = [1, 2, 3] as const;

export function ProjectRequestForm({ departments, defaultDepartmentId, intermediateApproverOptions, approverUsers, managerStatus, managerUnavailableMessage, skipFinalDepartmentIds, teamConcernedOptions }: ProjectRequestFormProps) {
  // No automatic pre-selection: Intermediate Approver(s) always start EMPTY.
  // Verified managers stay identified ("Your manager" / "Manager · level n")
  // and listed first among the available users.
  const managerLevelById = new Map(intermediateApproverOptions.map((u) => [u.id, u.level]));
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);

  const {
    register,
    handleSubmit,
    setValue,
    watch,
    clearErrors,
    setError,
    formState: { errors },
  } = useForm<CreateProjectRequestInput>({
    resolver: zodResolver(createProjectRequestSchema),
    defaultValues: {
      importance: 2,
      replacesExisting: false,
      departmentId: defaultDepartmentId,
      teamConcernedDepartmentIds: [],
      intermediateApproverIds: [],
      skipIntermediateApproval: false,
      skipFinalApproval: false,
    },
  });

  const importance = watch("importance");
  const departmentId = watch("departmentId");
  const replacesExisting = watch("replacesExisting");
  const intermediateApproverIds = watch("intermediateApproverIds") ?? [];
  const teamConcernedDepartmentIds = watch("teamConcernedDepartmentIds") ?? [];
  const skipIntermediateApproval = !!watch("skipIntermediateApproval");
  const skipFinalApproval = !!watch("skipFinalApproval");
  // Skip Final Approval eligibility follows the SELECTED department — re-
  // evaluated on every department change; an ineligible selection clears it.
  const canSkipFinalHere = !!departmentId && skipFinalDepartmentIds.includes(departmentId);
  useEffect(() => {
    if (!canSkipFinalHere && skipFinalApproval) setValue("skipFinalApproval", false);
  }, [canSkipFinalHere, skipFinalApproval, setValue]);
  // A verified "no manager" requester skips Intermediate Approval
  // automatically (unchanged behaviour).
  const intermediateRequired = !skipIntermediateApproval && (managerStatus !== "no_manager" || intermediateApproverIds.length > 0);
  const finalRequired = !skipFinalApproval;
  const workflowSummary = [intermediateRequired ? "Intermediate Approval" : null, finalRequired ? "Final Approval" : null, "Approved"].filter(Boolean).join(" → ");

  const toggleIntermediateApprover = (userId: string, checked: boolean) => {
    const current = intermediateApproverIds;
    const next = checked ? [...current, userId] : current.filter((id) => id !== userId);
    setValue("intermediateApproverIds", next, { shouldValidate: true });
  };

  // Client-side filter over the already-loaded, already-eligible
  // `intermediateApproverOptions` — never widens who's offered. Completely
  // separate from `intermediateApproverIds` (the actual react-hook-form
  // selection state): a selected approver who scrolls out of view because
  // of a search stays selected and still submits, since the checkbox's
  // `checked` state below is always read from the UNFILTERED
  // `intermediateApproverIds`, not from this filtered display list.
  // Verified managers first among the AVAILABLE options (the shared list
  // then puts every SELECTED approver above them).
  const approverItems = useMemo(
    () =>
      [...approverUsers]
        .sort((a, b) => (managerLevelById.get(a.id) ?? 99) - (managerLevelById.get(b.id) ?? 99))
        .map((u) => {
          const level = managerLevelById.get(u.id);
          return {
            id: u.id,
            label: u.name ?? u.email,
            searchText: [u.email, u.companyName, u.departmentName].filter(Boolean).join(" "),
            meta: level ? (level === 1 ? "Your manager" : `Manager · level ${level}`) : [u.companyName, u.departmentName].filter(Boolean).join(" · ") || null,
            chipNote: level === 1 ? "your manager" : null,
          };
        }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [approverUsers]
  );

  const onSubmit = async (data: CreateProjectRequestInput) => {
    // Client-side mirror of the server's own rule (never the authoritative
    // check — resolveIntermediateApprovers re-verifies this fresh
    // regardless): when a verified manager candidate exists, explicit
    // selection is required — never auto-selected, never skippable just
    // because there's only one option to pick.
    if (!data.skipIntermediateApproval && managerStatus !== "no_manager" && data.intermediateApproverIds.length === 0) {
      setError("intermediateApproverIds", { type: "manual", message: "Select at least one intermediate approver, or tick Skip Intermediate Approval." });
      return;
    }
    if (data.skipIntermediateApproval) data = { ...data, intermediateApproverIds: [] };
    if (!canSkipFinalHere) data = { ...data, skipFinalApproval: false };
    setSubmitting(true);
    try {
      const res = await fetch("/api/project-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message ?? err.error ?? "Failed to submit Project Request");
      }
      const created = await res.json();
      toast.success("Project Request submitted");
      // The list page (app/(main)/project-requests/page.tsx) is a Server
      // Component — this POST went through a plain fetch()/Route Handler,
      // so Next's Router Cache still holds whatever RSC payload for
      // /project-requests was cached from the last time it was visited.
      // Without this, navigating back to that list shows a stale view
      // missing the just-created request until a hard reload. Same
      // convention already used elsewhere (e.g. approval-actions.tsx,
      // project-request-table.tsx).
      router.refresh();
      router.push(`/project-requests/${created.id}`);
    } catch (error: any) {
      toast.error(error.message ?? "Failed to submit Project Request");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card>
      <CardContent className="pt-6">
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
          {/* Destination Department (who the request is FOR) — always shown,
              required, searchable; every active Department in every Company,
              independent of the requester's memberships. Changing it re-
              evaluates the Department-dependent Skip Final Approval option
              below (cleared when not allowed for the new Department). */}
          <div className="space-y-2">
            <Label htmlFor="departmentId">
              Department <span className="text-destructive">*</span>
            </Label>
            <WorkspaceCombobox
              id="departmentId"
              workspaces={departments}
              value={departmentId ?? ""}
              onChange={(v) => setValue("departmentId", v, { shouldValidate: true })}
              placeholder="Select department"
              searchPlaceholder="Search departments..."
              emptyText="No departments found"
              noMatchText="No departments found"
            />
            <p className="text-xs text-muted-foreground">Department Belongs to</p>
            {errors.departmentId && <p className="text-xs text-destructive">{errors.departmentId.message}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="title">
              Title <span className="text-destructive">*</span>
            </Label>
            <Input id="title" placeholder="Short, descriptive title" {...register("title")} />
            {errors.title && <p className="text-xs text-destructive">{errors.title.message}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="description">
              Description <span className="text-xs font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Textarea id="description" rows={4} placeholder="Describe the proposed project" {...register("description")} />
            {errors.description && <p className="text-xs text-destructive">{errors.description.message}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="importance">
              Importance level <span className="text-destructive">*</span>
            </Label>
            <Select value={String(importance)} onValueChange={(v) => setValue("importance", Number(v), { shouldValidate: true })}>
              <SelectTrigger id="importance">
                <SelectValue placeholder="Select importance" />
              </SelectTrigger>
              <SelectContent>
                {IMPORTANCE_LEVELS.map((level) => (
                  <SelectItem key={level} value={String(level)}>
                    {PROJECT_PRIORITY_LABEL[level]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.importance && <p className="text-xs text-destructive">{errors.importance.message}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="teamConcernedDepartmentIds">
              Team concerned <span className="text-xs font-normal text-muted-foreground">(optional)</span>
            </Label>
            <WorkspaceMultiSelect
              id="teamConcernedDepartmentIds"
              options={teamConcernedOptions}
              value={teamConcernedDepartmentIds}
              onChange={(ids) => setValue("teamConcernedDepartmentIds", ids, { shouldValidate: true })}
              placeholder="Select the department(s) this affects"
              alwaysShowCompany
              aria-describedby="teamConcernedDepartmentIds-helper"
              invalid={!!errors.teamConcernedDepartmentIds}
            />
            <p id="teamConcernedDepartmentIds-helper" className="text-xs text-muted-foreground">
              Any department in any company. They become the Project&apos;s &quot;Implemented by&quot; departments when it is set up (editable then).
            </p>
            {errors.teamConcernedDepartmentIds && <p className="text-xs text-destructive">{errors.teamConcernedDepartmentIds.message as string}</p>}
          </div>

          <div className="space-y-2">
            <Label htmlFor="expectedBenefits">
              Expected benefits <span className="text-xs font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Textarea id="expectedBenefits" rows={3} placeholder="What benefits will this bring" {...register("expectedBenefits")} />
            {errors.expectedBenefits && <p className="text-xs text-destructive">{errors.expectedBenefits.message}</p>}
          </div>

          <div className="space-y-3 rounded-md border p-3" id="approval-workflow">
            <p className="text-sm font-medium">Approval</p>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                id="skipIntermediateApproval"
                className="h-4 w-4 mt-0.5 rounded border-input"
                checked={skipIntermediateApproval}
                onChange={(e) => {
                  setValue("skipIntermediateApproval", e.target.checked);
                  clearErrors("intermediateApproverIds");
                }}
              />
              <span>
                Skip Intermediate Approval
                <span className="block text-xs text-muted-foreground">Send this request on without intermediate approval.</span>
              </span>
            </label>

            {!skipIntermediateApproval && (
            <div className="space-y-2" data-testid="intermediate-approver-picker">
              <Label htmlFor="intermediateApproverIds">
                Intermediate Approver(s) {managerStatus !== "no_manager" && <span className="text-destructive">*</span>}
              </Label>
              <p id="intermediateApproverIds-helper" className="text-xs text-muted-foreground">
                {managerStatus === "has_candidates"
                  ? "Select who must intermediate-approve this request — your manager is listed first and marked. You can choose any active user(s); all selected must approve before it goes to final approval."
                  : managerStatus === "no_manager"
                    ? "You have no manager on record. Select any active user(s) to intermediate-approve this request, or leave it empty to skip Intermediate Approval."
                    : `${managerUnavailableMessage ?? "Your manager could not be verified."} Select any active user(s) to intermediate-approve this request, or tick Skip Intermediate Approval.`}
              </p>
              <SearchableCheckList
                id="intermediateApproverIds"
                testId="intermediate-approver"
                ariaDescribedBy={errors.intermediateApproverIds ? "intermediateApproverIds-helper intermediateApproverIds-error" : "intermediateApproverIds-helper"}
                chips="always"
                items={approverItems}
                selected={intermediateApproverIds}
                onToggle={(id) => toggleIntermediateApprover(id, !intermediateApproverIds.includes(id))}
                searchPlaceholder="Search all users by name, email, company or department..."
                searchLabel="Search intermediate approvers"
                emptyText="No other active users exist."
                noMatchText={(q) => `No users match "${q}".`}
                limit={50}
              />
              {errors.intermediateApproverIds && (
                <p id="intermediateApproverIds-error" className="text-xs text-destructive">
                  {errors.intermediateApproverIds.message as string}
                </p>
              )}
            </div>
            )}

            {canSkipFinalHere && (
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  id="skipFinalApproval"
                  className="h-4 w-4 mt-0.5 rounded border-input"
                  checked={skipFinalApproval}
                  onChange={(e) => setValue("skipFinalApproval", e.target.checked)}
                />
                <span>
                  Skip Final Approval
                  <span className="block text-xs text-muted-foreground">Your role allows this request to bypass the final approval stage for this department.</span>
                </span>
              </label>
            )}

            <p className="text-xs text-muted-foreground" data-testid="approval-workflow-summary">
              Workflow: {workflowSummary}
            </p>
          </div>

          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-input"
              checked={!!replacesExisting}
              onChange={(e) => {
                const checked = e.target.checked;
                setValue("replacesExisting", checked);
                if (!checked) {
                  // Uncheck clears the client-held value entirely — never
                  // sent, never left as hidden stale text if re-checked
                  // later (the textarea below always starts empty again).
                  setValue("replacementDescription", undefined);
                  clearErrors("replacementDescription");
                }
              }}
            />
            Replaces an existing solution/project
          </label>

          {replacesExisting && (
            <div className="space-y-2">
              <Label htmlFor="replacementDescription">
                Solution/project to be replaced <span className="text-destructive">*</span>
              </Label>
              <p id="replacementDescription-helper" className="text-xs text-muted-foreground">
                Describe the existing solution or project that this request will replace.
              </p>
              <Textarea
                id="replacementDescription"
                rows={3}
                maxLength={5000}
                aria-required="true"
                aria-invalid={!!errors.replacementDescription}
                aria-describedby={errors.replacementDescription ? "replacementDescription-helper replacementDescription-error" : "replacementDescription-helper"}
                {...register("replacementDescription")}
              />
              {errors.replacementDescription && (
                <p id="replacementDescription-error" className="text-xs text-destructive">
                  {errors.replacementDescription.message}
                </p>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="submit" disabled={submitting}>
              {submitting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Submit Request
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
