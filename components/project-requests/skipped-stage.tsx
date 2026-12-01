import { formatDateTime } from "@/lib/utils";

/**
 * Shared display of an approval stage that was SKIPPED at submission —
 * never shown as "Approved", and never with an approver/decision time
 * (none exists). Used by the Project Request detail page, its list preview,
 * the Final Approval panel and the Project detail page's request history.
 */

export type IntermediateSkipReason = "NO_MANAGER" | "PERMISSION_BYPASS" | "REQUESTER_OPTED_OUT" | "ADMIN_OVERRIDE";

export function intermediateSkipReasonLabel(reason: IntermediateSkipReason): string {
  if (reason === "ADMIN_OVERRIDE") return "skipped by an administrator (Administrative Override)";
  if (reason === "REQUESTER_OPTED_OUT") return "skipped by the requester at submission";
  if (reason === "NO_MANAGER") return "the requester has no manager on record";
  return "skipped by role permission (legacy)";
}

export function SkippedIntermediateStage({ reason, className }: { reason: IntermediateSkipReason; className?: string }) {
  return (
    <p className={className ?? "text-sm"} data-stage="intermediate" data-stage-state="skipped">
      <span className="font-medium text-muted-foreground">Skipped</span>
      <span className="text-muted-foreground"> — {intermediateSkipReasonLabel(reason)}</span>
    </p>
  );
}

/**
 * One intermediate approver's row state. REMOVED / OVERRIDDEN are
 * administrative states (the assignment is preserved, the approver never
 * decided) — never rendered as an approval.
 */
export type IntermediateRowStatus = "PENDING" | "APPROVED" | "REJECTED" | "REMOVED" | "OVERRIDDEN";

export function intermediateRowStatusLabel(status: IntermediateRowStatus): string {
  if (status === "APPROVED") return "Approved";
  if (status === "REJECTED") return "Rejected";
  if (status === "REMOVED") return "Removed by administrator";
  if (status === "OVERRIDDEN") return "Superseded by Administrative Override";
  return "Pending";
}

export function intermediateRowStatusClass(status: IntermediateRowStatus): string {
  if (status === "APPROVED") return "text-xs font-medium text-green-700";
  if (status === "REJECTED") return "text-xs font-medium text-red-700";
  if (status === "REMOVED" || status === "OVERRIDDEN") return "text-xs font-medium text-amber-700";
  return "text-xs font-medium text-muted-foreground";
}

export function SkippedFinalStage({
  skippedBy,
  skippedAt,
  className,
  byAdministrativeOverride = false,
}: {
  skippedBy: { name: string | null; email: string } | null;
  skippedAt: Date | string | null;
  className?: string;
  /** Skipped after submission by an administrator (see ProjectRequestAuditEvent FINAL_SKIPPED), not requested at submission. */
  byAdministrativeOverride?: boolean;
}) {
  return (
    <div className={className ?? "text-sm"} data-stage="final" data-stage-state="skipped">
      <p>
        <span className="font-medium text-muted-foreground">Skipped</span>
        <span className="text-muted-foreground">
          {" "}
          — {byAdministrativeOverride ? "skipped by Administrative Override" : "requested at submission"}
          {skippedBy ? ` by ${skippedBy.name ?? skippedBy.email}` : ""}
        </span>
      </p>
      {skippedAt && <p className="text-xs text-muted-foreground">{formatDateTime(skippedAt)}</p>}
    </div>
  );
}
