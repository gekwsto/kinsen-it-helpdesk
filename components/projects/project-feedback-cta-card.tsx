import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CheckCircle2, MessageSquareHeart } from "lucide-react";
import { formatDateTime } from "@/lib/utils";

interface ProjectFeedbackCtaCardProps {
  projectId: string;
  hasExistingFeedback: boolean;
  /** When the viewer's own feedback was submitted / last updated (only meaningful with hasExistingFeedback). */
  submittedAt?: Date | null;
  updatedAt?: Date | null;
}

/**
 * The Project detail page's only trace of the Feedback feature — a small
 * CTA, never the full evaluation form (that now lives exclusively on the
 * dedicated /projects/[id]/feedback page; see
 * components/projects/project-feedback-card.tsx). Rendered server-side,
 * no client-side state of its own — both labels and the destination are
 * static given the two booleans the caller already resolved.
 */
export function ProjectFeedbackCtaCard({ projectId, hasExistingFeedback, submittedAt, updatedAt }: ProjectFeedbackCtaCardProps) {
  const wasUpdated = submittedAt && updatedAt && updatedAt.getTime() !== submittedAt.getTime();
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-sm flex items-center gap-2">
          <MessageSquareHeart className="h-4 w-4" />
          Project Feedback
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {hasExistingFeedback && (
          <div className="flex items-start gap-2 rounded-md border border-green-600/30 bg-green-600/10 px-3 py-2 text-sm" data-testid="feedback-submitted-indicator">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" aria-hidden="true" />
            <div>
              <p className="font-medium">Your feedback has been submitted</p>
              {submittedAt && (
                <p className="text-xs text-muted-foreground">
                  Submitted: {formatDateTime(submittedAt)}
                  {wasUpdated ? ` · Last updated: ${formatDateTime(updatedAt!)}` : ""}
                </p>
              )}
            </div>
          </div>
        )}
        <Button asChild>
          <Link href={`/projects/${projectId}/feedback`}>
            {hasExistingFeedback ? "View / Edit Feedback" : "Give Feedback"}
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
