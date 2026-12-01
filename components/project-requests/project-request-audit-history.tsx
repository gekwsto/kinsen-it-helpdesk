import { formatDateTime } from "@/lib/utils";
import { ShieldAlert } from "lucide-react";
import type { ProjectRequestAuditAction } from "@prisma/client";

const ACTION_LABEL: Record<ProjectRequestAuditAction, string> = {
  DETAILS_EDITED: "Request details edited",
  INTERMEDIATE_APPROVERS_REASSIGNED: "Intermediate approvers reassigned",
  INTERMEDIATE_OVERRIDE_APPROVED: "Intermediate Approval approved by Administrative Override",
  INTERMEDIATE_OVERRIDE_REJECTED: "Intermediate Approval rejected by Administrative Override",
  INTERMEDIATE_SKIPPED: "Intermediate Approval skipped by Administrative Override",
  FINAL_SKIPPED: "Final Approval skipped by Administrative Override",
  FINAL_OVERRIDE_APPROVED: "Final Approval approved by Administrative Override",
  FINAL_OVERRIDE_REJECTED: "Final Approval rejected by Administrative Override",
};

const STATUS_LABEL: Record<string, string> = {
  PENDING_INTERMEDIATE_APPROVAL: "Pending Intermediate Approval",
  PENDING_APPROVAL: "Pending Final Approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  IMPORTED: "Imported",
};

export interface AuditEventView {
  id: string;
  action: ProjectRequestAuditAction;
  reason: string;
  createdAt: Date;
  previousState: unknown;
  resultingState: unknown;
  actor: { name: string | null; email: string };
}

type State = { status?: string; departmentId?: string; finalApprovalSkipped?: boolean; intermediateApprovers?: { approverId: string; status: string }[] };

/**
 * Read-only administrative history (ProjectRequestAuditEvent) — who acted
 * (always the real administrator), what, when, why, and the workflow change.
 * Shown to everyone who may already view the request, so overridden /
 * removed approval obligations are explained wherever they appear.
 */
export function ProjectRequestAuditHistory({
  events,
  departmentNames,
  userNames,
}: {
  events: AuditEventView[];
  departmentNames: Record<string, string>;
  userNames: Record<string, string>;
}) {
  if (events.length === 0) return null;
  return (
    <div className="rounded-lg border" data-testid="pr-audit-history">
      <div className="px-4 py-3">
        <h2 className="text-sm font-semibold mb-2 flex items-center gap-1.5">
          <ShieldAlert className="h-4 w-4 text-amber-600" />
          Administrative history
        </h2>
        <ol className="space-y-3">
          {events.map((e) => {
            const prev = (e.previousState ?? {}) as State;
            const next = (e.resultingState ?? {}) as State;
            const changes: string[] = [];
            if (prev.status && next.status && prev.status !== next.status) changes.push(`Status: ${STATUS_LABEL[prev.status] ?? prev.status} → ${STATUS_LABEL[next.status] ?? next.status}`);
            if (prev.departmentId && next.departmentId && prev.departmentId !== next.departmentId) {
              changes.push(`Department: ${departmentNames[prev.departmentId] ?? "—"} → ${departmentNames[next.departmentId] ?? "—"}`);
            }
            if (e.action === "INTERMEDIATE_APPROVERS_REASSIGNED") {
              const pendingBefore = (prev.intermediateApprovers ?? []).filter((a) => a.status === "PENDING").map((a) => userNames[a.approverId] ?? "—");
              const pendingAfter = (next.intermediateApprovers ?? []).filter((a) => a.status === "PENDING").map((a) => userNames[a.approverId] ?? "—");
              changes.push(`Outstanding approvers: ${pendingBefore.join(", ") || "none"} → ${pendingAfter.join(", ") || "none"}`);
            }
            return (
              <li key={e.id} className="text-sm border-l-2 border-amber-300 pl-3" data-testid="pr-audit-event" data-action={e.action}>
                <p className="font-medium">{ACTION_LABEL[e.action]}</p>
                <p className="text-xs text-muted-foreground">
                  {e.actor.name ?? e.actor.email} · Administrator · {formatDateTime(e.createdAt)}
                </p>
                <p className="mt-1 whitespace-pre-wrap">
                  <span className="text-muted-foreground">Reason: </span>
                  {e.reason}
                </p>
                {changes.map((c) => (
                  <p key={c} className="text-xs text-muted-foreground mt-0.5">
                    {c}
                  </p>
                ))}
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
