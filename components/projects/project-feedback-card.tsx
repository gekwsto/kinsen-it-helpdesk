"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { formatDate, cn } from "@/lib/utils";
import { Loader2, MessageSquareHeart } from "lucide-react";

const SCALE = [
  { value: 1, label: "Not at all" },
  { value: 2, label: "Slightly" },
  { value: 3, label: "Neutral" },
  { value: 4, label: "Quite" },
  { value: 5, label: "Very" },
] as const;

export type RatingField = "deliverySpeedRating" | "communicationRating" | "functionalityRating" | "easeOfUseRating" | "overallRating";

const QUESTIONS: { field: RatingField; label: string }[] = [
  { field: "deliverySpeedRating", label: "How satisfied are you with the delivery speed of the project?" },
  { field: "communicationRating", label: "How satisfied are you with the communication with the team?" },
  { field: "functionalityRating", label: "How satisfied are you with the delivered functionality?" },
  { field: "easeOfUseRating", label: "How satisfied are you with the ease of use?" },
  { field: "overallRating", label: "How satisfied are you with the project overall?" },
];

export interface SubmittedProjectFeedback {
  deliverySpeedRating: number;
  communicationRating: number;
  functionalityRating: number;
  easeOfUseRating: number;
  overallRating: number;
  requirementsDelivered: boolean;
  comments: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectFeedbackSummaryInfo {
  title: string;
  departmentName: string | null;
  expectedStartDate: string | null;
  expectedFinishDate: string | null;
  owners: { id: string; name: string | null; email: string }[];
}

interface ProjectFeedbackCardProps {
  projectId: string;
  /** Project.status === COMPLETED right now — gates whether the form is editable (see this component's own render logic below). */
  isProjectCompleted: boolean;
  /** Present when this requester already submitted feedback (including across a reload, or after the Project was later reopened). */
  initialFeedback: SubmittedProjectFeedback | null;
  projectSummary: ProjectFeedbackSummaryInfo;
}

type RatingValues = Record<RatingField, number | null>;

function emptyRatings(): RatingValues {
  return { deliverySpeedRating: null, communicationRating: null, functionalityRating: null, easeOfUseRating: null, overallRating: null };
}

function ratingsFromFeedback(feedback: SubmittedProjectFeedback): RatingValues {
  return {
    deliverySpeedRating: feedback.deliverySpeedRating,
    communicationRating: feedback.communicationRating,
    functionalityRating: feedback.functionalityRating,
    easeOfUseRating: feedback.easeOfUseRating,
    overallRating: feedback.overallRating,
  };
}

/** Read-only "Related Project" section — existing Project information only, never an editable control. Shared by both the editable-form and readonly-summary render paths below. */
function ProjectSummarySection({ summary }: { summary: ProjectFeedbackSummaryInfo }) {
  return (
    <div className="rounded-lg border bg-muted/20 p-4 space-y-2 text-sm">
      <h3 className="text-sm font-semibold mb-1">Related Project</h3>
      <p>
        <span className="text-muted-foreground">Title: </span>
        <span className="font-medium">{summary.title}</span>
      </p>
      <p>
        <span className="text-muted-foreground">Department: </span>
        {summary.departmentName ?? "—"}
      </p>
      <p>
        <span className="text-muted-foreground">Start Date: </span>
        {summary.expectedStartDate ? formatDate(summary.expectedStartDate) : "—"}
      </p>
      <p>
        <span className="text-muted-foreground">End Date: </span>
        {summary.expectedFinishDate ? formatDate(summary.expectedFinishDate) : "—"}
      </p>
      <p>
        <span className="text-muted-foreground">Owner{summary.owners.length === 1 ? "" : "(s)"}: </span>
        {summary.owners.length > 0 ? summary.owners.map((o) => o.name ?? o.email).join(", ") : "—"}
      </p>
    </div>
  );
}

function ScaleRow({
  question,
  value,
  onChange,
  disabled,
}: {
  question: { field: RatingField; label: string };
  value: number | null;
  onChange: (field: RatingField, value: number) => void;
  disabled: boolean;
}) {
  const groupLabelId = `${question.field}-label`;
  return (
    <div className="rounded-lg border p-4 space-y-3">
      <Label id={groupLabelId} className="font-normal">
        {question.label}
      </Label>
      <div role="radiogroup" aria-labelledby={groupLabelId} className="grid grid-cols-5 gap-2">
        {SCALE.map((opt) => (
          <label
            key={opt.value}
            className={cn(
              "flex flex-col items-center gap-0.5 rounded-md border px-2 py-2 text-center cursor-pointer transition-colors",
              value === opt.value ? "border-primary bg-primary/10" : "hover:bg-muted",
              disabled && "cursor-not-allowed opacity-60"
            )}
          >
            <input
              type="radio"
              name={question.field}
              value={opt.value}
              checked={value === opt.value}
              disabled={disabled}
              onChange={() => onChange(question.field, opt.value)}
              className="sr-only"
              aria-label={`${opt.value} — ${opt.label}`}
            />
            <span className={cn("text-sm font-semibold", value === opt.value && "text-primary")}>{opt.value}</span>
            <span className="text-[10px] leading-tight text-muted-foreground">{opt.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/**
 * The ORIGINAL Project Request requester's Feedback card — only ever
 * rendered by app/(main)/projects/[id]/page.tsx for that exact user, on a
 * request-origin Project, once it's COMPLETED (or feedback already exists
 * — e.g. the Project was reopened after submission). Replaces the old
 * single 1-10 satisfactionScore form with five independent 1-5 ratings +
 * a separate requirementsDelivered boolean + optional comments, and is now
 * EDITABLE (update, not a second submission) while the Project is
 * COMPLETED. POST /api/projects/[id]/feedback is the sole source of truth
 * for every rule this component's own UI gating only mirrors for UX.
 *
 * Three render states:
 *  - isProjectCompleted true  -> editable form (pre-filled from
 *    initialFeedback when it exists — "update" rather than a blank form).
 *  - isProjectCompleted false AND feedback already exists -> readonly
 *    summary of the existing answers (the Project was reopened after
 *    submission; historical record stays visible, but may not be edited
 *    until COMPLETED again).
 *  - isProjectCompleted false AND no feedback -> this component is never
 *    even rendered (see the Project detail page's own gating condition).
 */
export function ProjectFeedbackCard({ projectId, isProjectCompleted, initialFeedback, projectSummary }: ProjectFeedbackCardProps) {
  const [feedback, setFeedback] = useState<SubmittedProjectFeedback | null>(initialFeedback);
  const [ratings, setRatings] = useState<RatingValues>(initialFeedback ? ratingsFromFeedback(initialFeedback) : emptyRatings());
  const [requirementsDelivered, setRequirementsDelivered] = useState(initialFeedback?.requirementsDelivered ?? false);
  const [comments, setComments] = useState(initialFeedback?.comments ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Synchronous re-entry guard — `submitting` state only disables the
  // button on the NEXT render, so a fast double click / double Enter could
  // otherwise fire two POSTs before React re-renders.
  const inFlight = useRef(false);
  const router = useRouter();

  const isUpdate = feedback !== null;

  // Reopened after submission — the existing answers remain fully visible,
  // but the form itself is never editable outside COMPLETED.
  if (!isProjectCompleted && feedback) {
    return (
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm flex items-center gap-2">
            <MessageSquareHeart className="h-4 w-4" />
            Project Feedback
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
            {QUESTIONS.map((q) => (
              <p key={q.field}>
                <span className="text-muted-foreground">{q.label} </span>
                <span className="font-medium">{ratingsFromFeedback(feedback)[q.field]} / 5</span>
              </p>
            ))}
          </div>
          <p className="text-sm">
            <span className="text-muted-foreground">Requirements Delivered: </span>
            <span className="font-medium">{feedback.requirementsDelivered ? "Yes" : "No"}</span>
          </p>
          {feedback.comments && (
            <div className="text-sm">
              <p className="text-muted-foreground mb-1">Comments:</p>
              <p className="whitespace-pre-wrap">&ldquo;{feedback.comments}&rdquo;</p>
            </div>
          )}
          <p className="text-xs text-muted-foreground">Submitted: {formatDate(feedback.createdAt)}</p>
          <Separator />
          <ProjectSummarySection summary={projectSummary} />
        </CardContent>
      </Card>
    );
  }

  const allRatingsSelected = QUESTIONS.every((q) => ratings[q.field] !== null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlight.current) return;
    if (!allRatingsSelected) {
      const message = "Please select an answer for each question.";
      setSubmitError(message);
      toast.error(message);
      return;
    }
    inFlight.current = true;
    setSubmitting(true);
    setSubmitError(null);
    let succeeded = false;
    try {
      const res = await fetch(`/api/projects/${projectId}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deliverySpeedRating: ratings.deliverySpeedRating,
          communicationRating: ratings.communicationRating,
          functionalityRating: ratings.functionalityRating,
          easeOfUseRating: ratings.easeOfUseRating,
          overallRating: ratings.overallRating,
          requirementsDelivered,
          comments: comments.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? "Failed to submit feedback.");
      }
      const saved = await res.json();
      setFeedback({
        deliverySpeedRating: saved.deliverySpeedRating,
        communicationRating: saved.communicationRating,
        functionalityRating: saved.functionalityRating,
        easeOfUseRating: saved.easeOfUseRating,
        overallRating: saved.overallRating,
        requirementsDelivered: saved.requirementsDelivered,
        comments: saved.comments,
        createdAt: saved.createdAt,
        updatedAt: saved.updatedAt,
      });
      succeeded = true;
      // The shared root <Toaster /> outlives client-side navigation, so the
      // toast stays visible on the Project page. `created` comes from the
      // existing API response (201 first submission / 200 update).
      toast.success(saved.created === false ? "Feedback updated successfully." : "Feedback submitted successfully. Thank you for sharing your feedback.");
      router.push(`/projects/${projectId}`);
      // Re-fetch the Project page's server data so its Feedback CTA shows
      // the submitted state immediately (never a stale router-cache copy).
      router.refresh();
    } catch (error: any) {
      // Stay on the form: every entered value is untouched component state.
      const message = error?.message || "Failed to submit feedback.";
      setSubmitError(message);
      toast.error(message);
    } finally {
      // On success the form stays locked until the navigation unmounts it —
      // no second submission can start in between.
      if (!succeeded) {
        inFlight.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <MessageSquareHeart className="h-4 w-4" />
          Project Feedback
        </CardTitle>
        <p className="text-xs text-muted-foreground">Rate the completed project by selecting one answer for each question.</p>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          {QUESTIONS.map((q) => (
            <ScaleRow key={q.field} question={q} value={ratings[q.field]} onChange={(field, value) => setRatings((prev) => ({ ...prev, [field]: value }))} disabled={submitting} />
          ))}

          <div className="flex items-start gap-3 rounded-lg border p-4">
            <input
              type="checkbox"
              id="requirements-delivered"
              className="h-4 w-4 mt-0.5 rounded"
              checked={requirementsDelivered}
              disabled={submitting}
              onChange={(e) => setRequirementsDelivered(e.target.checked)}
            />
            <Label htmlFor="requirements-delivered" className="cursor-pointer font-normal">
              All agreed requirements were delivered
            </Label>
          </div>

          <div className="space-y-2">
            <Label htmlFor="feedback-comments">Comments (optional)</Label>
            <Textarea
              id="feedback-comments"
              placeholder="Add any additional comments about the project..."
              value={comments}
              disabled={submitting}
              onChange={(e) => setComments(e.target.value)}
              maxLength={2000}
              rows={4}
            />
          </div>

          <Separator />
          <ProjectSummarySection summary={projectSummary} />

          {submitError && (
            <p role="alert" className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="feedback-submit-error">
              {submitError}
            </p>
          )}

          <div className="flex justify-end">
            <Button type="submit" disabled={submitting || !allRatingsSelected} aria-busy={submitting}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {isUpdate ? "Update Feedback" : "Submit Feedback"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
