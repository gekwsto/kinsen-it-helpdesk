import { auth } from "@/lib/auth";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime } from "@/lib/utils";
import { canReviewAllProjectFeedback, getProjectFeedbackReview } from "@/lib/services/project-feedback-service";
import { hasProjectViewAccess } from "@/lib/services/project-access-service";
import { projectFeedbackListHref, projectFeedbackSubmissionHref, type ProjectFeedbackListFilters } from "@/lib/project-feedback-review-links";
import { FEEDBACK_RATING_FIELDS, TrackingStatusBadge, requirementsDeliveredLabel, userLabel } from "@/components/admin/project-feedback-review-shared";

/**
 * Administration -> Project Feedback -> one Project's feedback (READ-ONLY).
 * Authorized solely by the GLOBAL `projectFeedback.view` permission — all
 * Companies / Departments / Workspaces, no membership, workspace, recipient
 * or Project-access requirement. Shows every persisted obligation
 * (inactive recipients included), the canonical tracking counts and every
 * submission (obligated, historical, legacy); each submission opens its own
 * evaluation by its unique feedback ID. Nothing here can edit or delete
 * feedback. "View Project" is shown only when the existing Project access
 * rules allow it (the Project page enforces them again on its own).
 */
export default async function ProjectFeedbackReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<ProjectFeedbackListFilters>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!(await canReviewAllProjectFeedback(session.user))) redirect("/dashboard");

  const [{ projectId }, filters] = await Promise.all([params, searchParams]);
  const review = await getProjectFeedbackReview(projectId);
  if (!review) notFound();
  const { project, tracking, obligations, submissions, users } = review;
  const canViewProject = await hasProjectViewAccess(session.user.id, session.user.role, session.user.customRoleId, project);
  const name = (id: string) => userLabel(users[id]);
  const list = (ids: string[]) => (ids.length ? ids.map(name).join(", ") : "—");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-muted-foreground">Project Feedback</p>
          <h1 className="text-2xl font-bold" data-testid="feedback-review-title">{project.title}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {project.department?.name ?? "No department"}
            {project.projectRequest ? ` · From request: ${project.projectRequest.title}` : ""}
            {project.status !== "COMPLETED" ? ` · Project reopened (${project.status})` : ""}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={projectFeedbackListHref(filters)} data-testid="back-to-project-feedback">
              <ArrowLeft className="mr-1.5 h-4 w-4" />
              Back to Project Feedback
            </Link>
          </Button>
          {canViewProject && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/projects/${project.id}`} data-testid="view-project">
                <ExternalLink className="mr-1.5 h-4 w-4" />
                View Project
              </Link>
            </Button>
          )}
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Tracking</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <p className="text-muted-foreground">Status</p>
            <TrackingStatusBadge status={tracking.status} />
          </div>
          <div>
            <p className="text-muted-foreground">Submitted / Required</p>
            <p className="font-medium" data-testid="tracking-counts">
              {tracking.status === "NOT_TRACKED" ? "—" : `${tracking.submitted.length} / ${tracking.required.length}`}
            </p>
          </div>
          <div>
            <p className="text-muted-foreground">Pending</p>
            <p data-testid="tracking-pending">{list(tracking.pending)}</p>
          </div>
          <div>
            <p className="text-muted-foreground">Requested</p>
            <p>{project.feedbackRequestedAt ? formatDateTime(project.feedbackRequestedAt) : "—"}</p>
          </div>
        </CardContent>
      </Card>

      <div className="space-y-2">
        <h2 className="text-lg font-semibold">Recipients</h2>
        <Card>
          <CardContent className="p-0">
            {obligations.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">No feedback obligations were recorded for this Project.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table data-testid="feedback-recipients-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Recipient</TableHead>
                      <TableHead>Requested</TableHead>
                      <TableHead>Required</TableHead>
                      <TableHead>Feedback</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {obligations.map((o) => (
                      <TableRow key={o.user.id} data-testid="feedback-recipient-row" data-user-id={o.user.id}>
                        <TableCell>
                          {userLabel(o.user)}
                          {!o.user.isActive && (
                            <Badge variant="outline" className="ml-2">Inactive</Badge>
                          )}
                        </TableCell>
                        <TableCell className="whitespace-nowrap">{formatDateTime(o.requestedAt)}</TableCell>
                        <TableCell>{o.required ? "Yes" : "No (inactive)"}</TableCell>
                        <TableCell>
                          {o.submissionId ? (
                            <Link href={projectFeedbackSubmissionHref(o.submissionId, filters)} className="text-primary hover:underline">
                              Submitted — view
                            </Link>
                          ) : (
                            <span className="text-muted-foreground">{o.required ? "Pending" : "Not submitted"}</span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="space-y-2">
        <h2 className="text-lg font-semibold">Submissions ({submissions.length})</h2>
        <Card>
          <CardContent className="p-0">
            {submissions.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">No feedback has been submitted for this Project yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <Table data-testid="feedback-submissions-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead>Submitted By</TableHead>
                      {FEEDBACK_RATING_FIELDS.map((f) => (
                        <TableHead key={f.key}>{f.label}</TableHead>
                      ))}
                      <TableHead>Requirements Delivered</TableHead>
                      <TableHead>Legacy Score</TableHead>
                      <TableHead>Submitted / Updated</TableHead>
                      <TableHead className="sr-only">Open</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {submissions.map((s) => (
                      <TableRow key={s.id} data-testid="feedback-submission-row" data-feedback-id={s.id}>
                        <TableCell>
                          {userLabel(s.submittedByUser)}
                          {!s.isObligated && <div className="text-xs text-muted-foreground">{s.isLegacy ? "Legacy submission" : "Historical submission"}</div>}
                        </TableCell>
                        {FEEDBACK_RATING_FIELDS.map((f) => (
                          <TableCell key={f.key} className="font-medium">{s[f.key] ?? "—"}</TableCell>
                        ))}
                        <TableCell>{requirementsDeliveredLabel(s.requirementsDelivered)}</TableCell>
                        <TableCell className="text-muted-foreground">{s.legacySatisfactionScore !== null ? `${s.legacySatisfactionScore} / 10` : "—"}</TableCell>
                        <TableCell className="whitespace-nowrap">
                          {formatDateTime(s.createdAt)}
                          {s.updatedAt.getTime() !== s.createdAt.getTime() && <div className="text-xs text-muted-foreground">Updated {formatDateTime(s.updatedAt)}</div>}
                        </TableCell>
                        <TableCell>
                          <Link href={projectFeedbackSubmissionHref(s.id, filters)} className="text-primary hover:underline whitespace-nowrap" data-testid="view-submission">
                            View evaluation
                          </Link>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
