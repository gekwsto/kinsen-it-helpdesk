import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { canReviewAllProjectFeedback, getProjectFeedbackReview } from "@/lib/services/project-feedback-service";

/**
 * Administration -> Project Feedback — one Project's feedback review
 * (READ-ONLY; GET only, so every other method is 405).
 * Authorized solely by the GLOBAL `projectFeedback.view` permission: no
 * membership, workspace, recipient or Project-access requirement, and it
 * grants nothing beyond this read.
 *  401 not signed in · 403 no permission · 404 unknown Project.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ projectId: string }> }) {
  try {
    const session = await auth();
    if (!session?.user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!(await canReviewAllProjectFeedback(session.user))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    const { projectId } = await params;
    const review = await getProjectFeedbackReview(projectId);
    if (!review) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(review);
  } catch (error) {
    console.error("[api/admin/project-feedback/projects/[projectId] GET]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
