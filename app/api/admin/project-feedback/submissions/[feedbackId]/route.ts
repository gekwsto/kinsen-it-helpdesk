import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { canReviewAllProjectFeedback, getProjectFeedbackSubmissionReview } from "@/lib/services/project-feedback-service";

/**
 * Administration -> Project Feedback — one submission's individual
 * evaluation, by its unique feedback ID (READ-ONLY; GET only, so every
 * other method — including any edit/delete — is 405).
 * Authorized solely by the GLOBAL `projectFeedback.view` permission.
 *  401 not signed in · 403 no permission · 404 unknown feedback ID.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ feedbackId: string }> }) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!(await canReviewAllProjectFeedback(session.user))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const { feedbackId } = await params;
    const submission = await getProjectFeedbackSubmissionReview(feedbackId);
    if (!submission) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(submission);
  } catch (error) {
    console.error("[api/admin/project-feedback/submissions/[feedbackId] GET]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
