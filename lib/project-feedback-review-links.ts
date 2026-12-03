/**
 * URLs of the read-only Project Feedback review (Administration -> Project
 * Feedback). The list's filters travel with every review link so "Back to
 * Project Feedback" returns to the same filtered list. Only the list's own
 * filter keys are carried — nothing else from the URL is ever echoed.
 */
export const PROJECT_FEEDBACK_LIST_PATH = "/admin/project-feedback";
const LIST_FILTER_KEYS = ["departmentId", "minRating"] as const;

export type ProjectFeedbackListFilters = Partial<Record<(typeof LIST_FILTER_KEYS)[number], string | string[] | undefined>>;

function filterQuery(filters: ProjectFeedbackListFilters | undefined): string {
  const q = new URLSearchParams();
  for (const key of LIST_FILTER_KEYS) {
    const raw = filters?.[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value) q.set(key, value);
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** The (filtered) list. */
export function projectFeedbackListHref(filters?: ProjectFeedbackListFilters): string {
  return `${PROJECT_FEEDBACK_LIST_PATH}${filterQuery(filters)}`;
}

/** One Project's feedback review. */
export function projectFeedbackReviewHref(projectId: string, filters?: ProjectFeedbackListFilters): string {
  return `${PROJECT_FEEDBACK_LIST_PATH}/projects/${encodeURIComponent(projectId)}${filterQuery(filters)}`;
}

/** One submission's individual evaluation (by its unique feedback ID). */
export function projectFeedbackSubmissionHref(feedbackId: string, filters?: ProjectFeedbackListFilters): string {
  return `${PROJECT_FEEDBACK_LIST_PATH}/submissions/${encodeURIComponent(feedbackId)}${filterQuery(filters)}`;
}
