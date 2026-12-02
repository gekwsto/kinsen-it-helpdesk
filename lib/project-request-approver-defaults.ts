/**
 * Default Intermediate Approver selection for the Project Request form: the
 * requester's verified DIRECT manager(s) (level 1 of the SQLGeneral chain)
 * when available — only a default; the requester may remove or replace it
 * with any active user(s) (re-validated server-side by
 * resolveIntermediateApprovers).
 */
export function defaultIntermediateApproverIds(
  managerStatus: "has_candidates" | "no_manager" | "unresolved",
  candidates: { id: string; level: number }[]
): string[] {
  if (managerStatus !== "has_candidates") return [];
  return candidates.filter((c) => c.level === 1).map((c) => c.id);
}
