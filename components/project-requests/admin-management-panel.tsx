"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, ShieldCheck, Pencil, Users, Check, X, SkipForward } from "lucide-react";
import { PROJECT_PRIORITY_LABEL } from "@/lib/project-priority";
import { WorkspaceMultiSelect, type WorkspaceMultiSelectOption } from "@/components/projects/workspace-multi-select";

type ActionKey = "edit" | "reassign_intermediate" | "override_approve" | "override_reject" | "skip_intermediate" | "skip_final" | "final_override_approve" | "final_override_reject";

interface UserOption {
  id: string;
  name: string | null;
  email: string;
}

export interface AdminManagementPanelProps {
  requestId: string;
  availability: { edit: boolean; reassignIntermediate: boolean; overrideIntermediate: boolean; skipIntermediate: boolean; skipFinal: boolean; overrideFinal: boolean };
  /** The admin is a still-pending assigned intermediate approver — they decide as themselves in the Intermediate Approval section, not by override. */
  adminIsPendingAssignee: boolean;
  details: {
    title: string;
    description: string;
    importance: number;
    /** Team Concerned Departments (ids) — edited with the same multi-select as creation. */
    teamConcernedDepartmentIds: string[];
    expectedBenefits: string;
    replacesExisting: boolean;
    replacementDescription: string;
    departmentId: string;
  };
  departments: { id: string; name: string }[];
  /**
   * Team Concerned options: every active Department of every Company, plus
   * any of the request's current Departments that have since been
   * deactivated (flagged inactive — kept, never newly selectable).
   */
  teamConcernedOptions: WorkspaceMultiSelectOption[];
  /** Historical free-text Team Concerned (requests submitted before Departments were used) — read-only. */
  legacyTeamConcerned?: string | null;
  /** Outstanding (PENDING) intermediate approvers — the reassignment's starting selection. */
  pendingApproverIds: string[];
  /** Approvers who already decided — shown as locked (decisions are preserved). */
  decidedApprovers: UserOption[];
  candidateUsers: UserOption[];
  requesterId: string | null;
}

const SUCCESS: Record<ActionKey, string> = {
  edit: "Request updated",
  reassign_intermediate: "Intermediate approvers reassigned",
  override_approve: "Intermediate Approval completed by Administrative Override",
  override_reject: "Request rejected by Administrative Override",
  skip_intermediate: "Intermediate Approval skipped",
  skip_final: "Final Approval skipped",
  final_override_approve: "Request approved by Administrative Override — let's set up the Project.",
  final_override_reject: "Request rejected by Administrative Override",
};

const COPY: Record<ActionKey, { title: string; description: string; confirm: string; destructive?: boolean }> = {
  final_override_approve: {
    title: "Administrative Override — Final Approval",
    description: "You hold no ordinary approval right for this department. This approves the request on your own authority as an administrator; you are recorded as the deciding administrator, the override and its reason are kept in the Administrative history, and the requester is notified. You'll then be taken to set up the Project.",
    confirm: "Override and approve",
  },
  final_override_reject: {
    title: "Administrative Override — Final rejection",
    description: "You hold no ordinary approval right for this department. This rejects the request on your own authority as an administrator; the override and its reason are recorded and the requester is notified. Rejection is final.",
    confirm: "Override and reject",
    destructive: true,
  },
  edit: { title: "Edit Project Request", description: "Update the request's information or destination department. The requester is notified; a moved request is handed to the new department's approvers.", confirm: "Save changes" },
  reassign_intermediate: {
    title: "Reassign intermediate approvers",
    description: "Choose who must still approve. Decisions already recorded are preserved. Removed approvers keep their assignment on record (marked “Removed by administrator”) and are told no action is needed; new approvers are notified.",
    confirm: "Reassign approvers",
  },
  override_approve: {
    title: "Administrative Override — approve Intermediate Approval",
    description: "You are not an assigned intermediate approver. This completes the Intermediate Approval stage on your own authority as an administrator — it is recorded as YOUR override, never as a decision by the assigned approvers, whose outstanding obligations are closed as “Superseded”. The request moves to its next stage.",
    confirm: "Override and approve",
  },
  override_reject: {
    title: "Administrative Override — reject",
    description: "You are not an assigned intermediate approver. This rejects the request on your own authority as an administrator; it is recorded as YOUR override and the requester is notified. Rejection is final.",
    confirm: "Override and reject",
    destructive: true,
  },
  skip_intermediate: {
    title: "Administrative Override — skip Intermediate Approval",
    description: "The Intermediate Approval stage is skipped (shown as “Skipped by an administrator”, never as an approval). Outstanding obligations are closed as “Superseded” and the request moves to its next stage.",
    confirm: "Skip Intermediate Approval",
  },
  skip_final: {
    title: "Administrative Override — skip Final Approval",
    description: "Final Approval is skipped (shown as “Skipped”, never as an approval; no final approver is recorded). If it is the current stage the request becomes Approved and ready for Project Creation; if Intermediate Approval is still running, the request is approved as soon as that stage completes.",
    confirm: "Skip Final Approval",
  },
};

/**
 * Administrator-only management of one Project Request. Every action goes
 * through ONE shared confirmation dialog with a MANDATORY reason and POSTs
 * to /api/project-requests/[id]/admin, which re-checks global ADMIN and the
 * lifecycle stage server-side and records the audit event. Final decisions
 * and Project Creation stay in their existing sections (unchanged).
 */
export function AdminManagementPanel(props: AdminManagementPanelProps) {
  const { requestId, availability, adminIsPendingAssignee } = props;
  const router = useRouter();
  const [action, setAction] = useState<ActionKey | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const [form, setForm] = useState(props.details);
  const [approverIds, setApproverIds] = useState<string[]>(props.pendingApproverIds);
  const [userQuery, setUserQuery] = useState("");

  const open = (a: ActionKey) => {
    setAction(a);
    setReason("");
    setError(null);
    setForm(props.details);
    setApproverIds(props.pendingApproverIds);
    setUserQuery("");
  };
  const close = () => {
    if (!submitting) setAction(null);
  };

  const decidedIds = useMemo(() => new Set(props.decidedApprovers.map((u) => u.id)), [props.decidedApprovers]);
  const filteredUsers = useMemo(() => {
    const q = userQuery.trim().toLowerCase();
    return props.candidateUsers
      .filter((u) => u.id !== props.requesterId && !decidedIds.has(u.id))
      .filter((u) => !q || (u.name ?? "").toLowerCase().includes(q) || u.email.toLowerCase().includes(q))
      .slice(0, 50);
  }, [props.candidateUsers, props.requesterId, decidedIds, userQuery]);
  const userById = useMemo(() => new Map(props.candidateUsers.map((u) => [u.id, u])), [props.candidateUsers]);

  const body = (): Record<string, unknown> | null => {
    switch (action) {
      case "edit":
        return {
          action: "edit",
          reason,
          title: form.title,
          description: form.description,
          importance: form.importance,
          teamConcernedDepartmentIds: form.teamConcernedDepartmentIds,
          expectedBenefits: form.expectedBenefits,
          replacesExisting: form.replacesExisting,
          replacementDescription: form.replacesExisting ? form.replacementDescription : undefined,
          departmentId: form.departmentId,
        };
      case "reassign_intermediate":
        return { action: "reassign_intermediate", reason, approverIds };
      case "override_approve":
        return { action: "override_intermediate", reason, decision: "approve" };
      case "override_reject":
        return { action: "override_intermediate", reason, decision: "reject" };
      case "skip_intermediate":
        return { action: "skip_intermediate", reason };
      case "skip_final":
        return { action: "skip_final", reason };
      case "final_override_approve":
        return { action: "override_final", reason, decision: "approve" };
      case "final_override_reject":
        return { action: "override_final", reason, decision: "reject" };
      default:
        return null;
    }
  };

  const submit = async () => {
    const payload = body();
    if (!payload || inFlight.current) return;
    if (reason.trim().length < 5) {
      setError("A reason of at least 5 characters is required.");
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/project-requests/${requestId}/admin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const message = err.message ?? err.error ?? "The action could not be completed.";
        if (res.status === 409 || res.status === 404) {
          // The request moved on (another decision, or a concurrent admin) — nothing to retry.
          toast.error(`${message} Refreshing.`);
          setAction(null);
          router.refresh();
          return;
        }
        setError(message);
        return;
      }
      toast.success(SUCCESS[action!]);
      const approvedFinal = action === "final_override_approve";
      setAction(null);
      // Same hand-over as a normal final approval: Project setup is its own page.
      if (approvedFinal) router.push(`/projects/new?projectRequestId=${requestId}`);
      else router.refresh();
    } catch {
      setError("The action could not be completed.");
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const anyAction = Object.values(availability).some(Boolean);
  const copy = action ? COPY[action] : null;

  return (
    <div className="rounded-lg border border-primary/30 bg-primary/[0.03]" data-testid="pr-admin-panel">
      <div className="px-4 py-3 space-y-2">
        <h2 className="text-sm font-semibold flex items-center gap-1.5">
          <ShieldCheck className="h-4 w-4 text-primary" />
          Administration
        </h2>
        {!anyAction ? (
          <p className="text-sm text-muted-foreground" data-testid="pr-admin-no-actions">
            No administrative actions are available at this stage (the request is rejected, imported or already converted into a Project).
          </p>
        ) : (
          <>
            {adminIsPendingAssignee && (
              <p className="text-xs text-muted-foreground">You are an assigned intermediate approver — record your own decision in the Intermediate Approval section.</p>
            )}
            <div className="flex flex-wrap gap-2">
              {availability.edit && (
                <Button size="sm" variant="outline" onClick={() => open("edit")}>
                  <Pencil className="h-3.5 w-3.5 mr-1.5" />
                  Edit request
                </Button>
              )}
              {availability.reassignIntermediate && (
                <Button size="sm" variant="outline" onClick={() => open("reassign_intermediate")}>
                  <Users className="h-3.5 w-3.5 mr-1.5" />
                  Reassign intermediate approvers
                </Button>
              )}
              {availability.overrideIntermediate && (
                <>
                  <Button size="sm" variant="outline" onClick={() => open("override_approve")}>
                    <Check className="h-3.5 w-3.5 mr-1.5 text-emerald-600" />
                    Override: approve intermediate
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => open("override_reject")}>
                    <X className="h-3.5 w-3.5 mr-1.5 text-destructive" />
                    Override: reject
                  </Button>
                </>
              )}
              {availability.skipIntermediate && (
                <Button size="sm" variant="outline" onClick={() => open("skip_intermediate")}>
                  <SkipForward className="h-3.5 w-3.5 mr-1.5" />
                  Skip Intermediate Approval
                </Button>
              )}
              {availability.overrideFinal && (
                <>
                  <Button size="sm" variant="outline" onClick={() => open("final_override_approve")}>
                    <Check className="h-3.5 w-3.5 mr-1.5 text-emerald-600" />
                    Override: final approve
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => open("final_override_reject")}>
                    <X className="h-3.5 w-3.5 mr-1.5 text-destructive" />
                    Override: final reject
                  </Button>
                </>
              )}
              {availability.skipFinal && (
                <Button size="sm" variant="outline" onClick={() => open("skip_final")}>
                  <SkipForward className="h-3.5 w-3.5 mr-1.5" />
                  Skip Final Approval
                </Button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">Final Approval and Project Creation are in their own sections below. Every administrative action requires a reason and is recorded in the Administrative history.</p>
          </>
        )}
      </div>

      <Dialog open={action !== null} onOpenChange={(o) => !o && close()}>
        <DialogContent className="max-w-xl max-h-[90vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>{copy?.title}</DialogTitle>
            <DialogDescription>{copy?.description}</DialogDescription>
          </DialogHeader>

          <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
            {action === "edit" && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="pr-admin-title">Title</Label>
                  <Input id="pr-admin-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} disabled={submitting} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pr-admin-department-select">Destination department</Label>
                  <Select value={form.departmentId} onValueChange={(v) => setForm({ ...form, departmentId: v })} disabled={submitting}>
                    <SelectTrigger id="pr-admin-department-select" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {props.departments.map((d) => (
                        <SelectItem key={d.id} value={d.id}>
                          {d.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pr-admin-description">Description <span className="text-xs font-normal text-muted-foreground">(optional)</span></Label>
                  <Textarea id="pr-admin-description" rows={4} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} disabled={submitting} />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="pr-admin-importance">Importance</Label>
                    <Select value={String(form.importance)} onValueChange={(v) => setForm({ ...form, importance: Number(v) })} disabled={submitting}>
                      <SelectTrigger id="pr-admin-importance" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {[1, 2, 3].map((n) => (
                          <SelectItem key={n} value={String(n)}>
                            {PROJECT_PRIORITY_LABEL[n]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pr-admin-team">Team concerned</Label>
                    <WorkspaceMultiSelect
                      id="pr-admin-team"
                      options={props.teamConcernedOptions}
                      value={form.teamConcernedDepartmentIds}
                      onChange={(ids) => setForm({ ...form, teamConcernedDepartmentIds: ids })}
                      placeholder="Select the department(s) this affects"
                      alwaysShowCompany
                      disabled={submitting}
                    />
                    {props.legacyTeamConcerned && (
                      <p className="text-xs text-muted-foreground" data-testid="pr-admin-team-legacy">
                        Recorded as text before departments were used (read-only): &ldquo;{props.legacyTeamConcerned}&rdquo;
                      </p>
                    )}
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pr-admin-benefits">Expected benefits</Label>
                  <Textarea id="pr-admin-benefits" rows={3} value={form.expectedBenefits} onChange={(e) => setForm({ ...form, expectedBenefits: e.target.value })} disabled={submitting} />
                </div>
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="pr-admin-replaces">Replaces an existing solution/project</Label>
                  <Switch id="pr-admin-replaces" checked={form.replacesExisting} onCheckedChange={(c) => setForm({ ...form, replacesExisting: c })} disabled={submitting} />
                </div>
                {form.replacesExisting && (
                  <div className="space-y-1">
                    <Label htmlFor="pr-admin-replacement">Solution/project to be replaced</Label>
                    <Textarea id="pr-admin-replacement" rows={2} value={form.replacementDescription} onChange={(e) => setForm({ ...form, replacementDescription: e.target.value })} disabled={submitting} />
                  </div>
                )}
              </div>
            )}

            {action === "reassign_intermediate" && (
              <div className="space-y-2">
                {props.decidedApprovers.length > 0 && (
                  <p className="text-xs text-muted-foreground">Already decided (preserved): {props.decidedApprovers.map((u) => u.name ?? u.email).join(", ")}</p>
                )}
                <div className="flex flex-wrap gap-1.5" data-testid="pr-admin-selected-approvers">
                  {approverIds.length === 0 && <p className="text-xs text-destructive">Select at least one approver.</p>}
                  {approverIds.map((id) => {
                    const u = userById.get(id);
                    return (
                      <span key={id} className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs">
                        {u ? u.name ?? u.email : id}
                        <button type="button" aria-label={`Remove ${u?.name ?? u?.email ?? id}`} onClick={() => setApproverIds(approverIds.filter((x) => x !== id))} disabled={submitting}>
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
                <Input placeholder="Search users by name or email…" value={userQuery} onChange={(e) => setUserQuery(e.target.value)} aria-label="Search users" disabled={submitting} />
                <div className="max-h-48 overflow-y-auto rounded-md border divide-y">
                  {filteredUsers.map((u) => {
                    const selected = approverIds.includes(u.id);
                    return (
                      <button
                        type="button"
                        key={u.id}
                        className="flex w-full items-center justify-between px-3 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50"
                        onClick={() => setApproverIds(selected ? approverIds.filter((x) => x !== u.id) : [...approverIds, u.id])}
                        disabled={submitting}
                        data-testid="pr-admin-user-option"
                      >
                        <span className="min-w-0 truncate">
                          {u.name ?? u.email} <span className="text-xs text-muted-foreground">{u.email}</span>
                        </span>
                        {selected && <Check className="h-3.5 w-3.5 text-primary flex-shrink-0" />}
                      </button>
                    );
                  })}
                  {filteredUsers.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">No matching active users.</p>}
                </div>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="pr-admin-reason">
                Reason <span className="text-destructive">*</span>
              </Label>
              <Textarea
                id="pr-admin-reason"
                rows={3}
                maxLength={2000}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                disabled={submitting}
                placeholder="Why is this administrative action needed? Recorded in the Administrative history."
              />
            </div>
            {error && (
              <p className="text-xs text-destructive" role="alert">
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={submitting}>
              Cancel
            </Button>
            <Button
              onClick={submit}
              disabled={submitting || reason.trim().length < 5 || (action === "reassign_intermediate" && approverIds.length === 0)}
              variant={copy?.destructive ? "destructive" : "default"}
            >
              {submitting && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {copy?.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
