import { auth } from "@/lib/auth";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, ExternalLink, ListChecks } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";
import { canReviewAllProjectFeedback, getProjectFeedbackSubmissionReview } from "@/lib/services/project-feedback-service";
import { hasProjectViewAccess } from "@/lib/services/project-access-service";
import { projectFeedbackListHref, projectFeedbackReviewHref, type ProjectFeedbackListFilters } from "@/lib/project-feedback-review-links";
import { FEEDBACK_RATING_FIELDS, requirementsDeliveredLabel, userLabel } from "@/components/admin/project-feedback-review-shared";

/**
 * Administration -> Project Feedback -> one submitted evaluation, by its
 * unique feedback ID (READ-ONLY). Authorized solely by the GLOBAL
 * `projectFeedback.view` permission. Shows the five ratings, Requirements
 * Delivered, the full comments, the submitter and the submission/update
 * timestamps; a legacy (pre five-rating) row shows its legacy score instead
 * of fabricated ratings. There is no edit or delete action — another
 * user's feedback can only be changed by that user through the existing
 * recipient flow (/projects/[id]/feedback).
 */
export default async function ProjectFeedbackSubmissionPage({
  params,
  searchParams,
}: {
  params: Promise<{ feedbackId: string }>;
  searchParams: Promise<ProjectFeedbackListFilters>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!(await canReviewAllProjectFeedback(session.user))) redirect("/dashboard");

  const [{ feedbackId }, filters] = await Promise.all([params, searchParams]);
  const fb = await getProjectFeedbackSubmissionReview(feedbackId);
  if (!fb) notFound();
  const canViewProject = await hasProjectViewAccess(session.user.id, session.user.role, session.user.customRoleId, fb.project);
  const updated = fb.updatedAt.getTime() !== fb.createdAt.getTime();

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">Project Feedback · Evaluation</p>
          <h1 className="text-2xl font-bold" data-testid="feedback-submission-title">{fb.project.title}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {fb.project.department?.name ?? "No department"}
            {fb.project.projectRequest ? ` · From request: ${fb.project.projectRequest.title}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={projectFeedbackListHref(filters)} data-testid="back-to-project-feedback">
              <ArrowLeft className="mr-1.5 h-4 w-4" />
              Back to Project Feedback
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link href={projectFeedbackReviewHref(fb.project.id, filters)} data-testid="project-feedback-review-link">
              <ListChecks className="mr-1.5 h-4 w-4" />
              All feedback for this Project
            </Link>
          </Button>
          {canViewProject && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/projects/${fb.project.id}`} data-testid="view-project">
                <ExternalLink className="mr-1.5 h-4 w-4" />
                View Project
              </Link>
            </Button>
          )}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Submission</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-muted-foreground">Submitted By</dt>
              <dd className="font-medium" data-testid="feedback-submitter">
                {userLabel(fb.submittedByUser)}
                {!fb.submittedByUser.isActive && <Badge variant="outline" className="ml-2">Inactive</Badge>}
              </dd>
              <dd className="text-xs text-muted-foreground">{fb.submittedByUser.email}</dd>
              {!fb.isObligated && <dd className="text-xs text-muted-foreground">Historical submission (no current obligation)</dd>}
            </div>
            <div>
              <dt className="text-muted-foreground">Submitted</dt>
              <dd data-testid="feedback-submitted-at">{formatDateTime(fb.createdAt)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Last Updated</dt>
              <dd data-testid="feedback-updated-at">{updated ? formatDateTime(fb.updatedAt) : "Not updated"}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Evaluation</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {fb.isLegacy && (
            <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm" data-testid="feedback-legacy-note">
              Legacy submission (before the five-rating evaluation){fb.legacySatisfactionScore !== null ? ` — legacy score ${fb.legacySatisfactionScore} / 10` : ""}.
            </p>
          )}
          <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3" data-testid="feedback-ratings">
            {FEEDBACK_RATING_FIELDS.map((f) => (
              <div key={f.key} className="rounded-md border px-3 py-2" data-testid={`rating-${f.key}`}>
                <dt className="text-muted-foreground">{f.label}</dt>
                <dd className="text-lg font-semibold">{fb[f.key] !== null ? `${fb[f.key]} / 5` : "—"}</dd>
              </div>
            ))}
            <div className="rounded-md border px-3 py-2" data-testid="requirements-delivered">
              <dt className="text-muted-foreground">Requirements Delivered</dt>
              <dd className="text-lg font-semibold">{requirementsDeliveredLabel(fb.requirementsDelivered)}</dd>
            </div>
            {fb.legacySatisfactionScore !== null && (
              <div className="rounded-md border px-3 py-2" data-testid="legacy-score">
                <dt className="text-muted-foreground">Legacy Score</dt>
                <dd className="text-lg font-semibold">{fb.legacySatisfactionScore} / 10</dd>
              </div>
            )}
          </dl>
          <div>
            <p className="text-sm text-muted-foreground mb-1">Comments</p>
            <p className="whitespace-pre-wrap break-words rounded-md border px-3 py-2 text-sm" data-testid="feedback-comments">
              {fb.comments?.trim() ? fb.comments : <span className="text-muted-foreground">No comments.</span>}
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
