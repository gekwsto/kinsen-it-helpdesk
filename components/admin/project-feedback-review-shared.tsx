import { Badge } from "@/components/ui/badge";
import type { ProjectFeedbackTrackingStatus } from "@/lib/services/project-feedback-service";

/** Tracking status labels — shared by the Project Feedback list and review pages. */
export const TRACKING_STATUS: Record<ProjectFeedbackTrackingStatus, { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
  COMPLETE: { label: "Complete", variant: "default" },
  IN_PROGRESS: { label: "In progress", variant: "secondary" },
  NO_ELIGIBLE_RECIPIENTS: { label: "No eligible active recipients", variant: "destructive" },
  NOT_TRACKED: { label: "Not tracked (historical)", variant: "outline" },
};

export function TrackingStatusBadge({ status }: { status: ProjectFeedbackTrackingStatus }) {
  const meta = TRACKING_STATUS[status];
  return (
    <Badge variant={meta.variant} className="whitespace-nowrap" data-testid="tracking-status">
      {meta.label}
    </Badge>
  );
}

/** The five 1–5 ratings, in the order the list's columns use. */
export const FEEDBACK_RATING_FIELDS = [
  { key: "deliverySpeedRating", label: "Delivery" },
  { key: "communicationRating", label: "Communication" },
  { key: "functionalityRating", label: "Functionality" },
  { key: "easeOfUseRating", label: "Ease of Use" },
  { key: "overallRating", label: "Overall" },
] as const;

export function userLabel(u: { name: string | null; email: string } | null | undefined): string {
  return u ? u.name ?? u.email : "—";
}

export function requirementsDeliveredLabel(v: boolean | null): string {
  return v === null ? "—" : v ? "Yes" : "No";
}
