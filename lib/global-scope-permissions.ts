/**
 * Organization-wide ACCESS SCOPE permissions (Global Project Management).
 *
 * Scope decides WHERE a user may exercise a permission; the action keys
 * (project.view, activity.edit, …) still decide WHAT. A scope key on its own
 * grants nothing: it only lifts an action key the same GLOBAL role already
 * holds from "my Department Memberships" to "every Department and Company".
 *
 *   project.scope.all + project.edit -> edit Projects in every Department
 *   project.scope.all alone          -> nothing
 *   project.edit alone (global)      -> only where the user's own Department
 *                                       Memberships / relationships reach;
 *                                       never every Department (lists and
 *                                       records alike — hasEffectiveEntityPermission)
 * ADMIN and DIRECTOR keep their view-all semantics (viewAllRoleCovers).
 *
 * Project Requests have no separate read key, so projectRequest.scope.all
 * is itself the read grant for every Request. On its own it never confers
 * approval, rejection or Project creation; together with
 * projectRequest.approve it lifts that approval to every Department, the
 * same scope + action rule as above (a plain global projectRequest.approve
 * covers only the user's own Departments).
 *
 * Only honoured from a GLOBAL role, through hasPermission on the user's own
 * global role or global CustomRole. They are GLOBAL_ONLY_PERMISSION_KEYS
 * below, so they can never be granted to a DEPARTMENT/BOTH-scope role, and a
 * DepartmentMembership can therefore never carry organization-wide access.
 *
 * Pure constants, safe to import from client components such as the Roles
 * admin page.
 */

export const PROJECT_SCOPE_ALL = "project.scope.all";
export const ACTIVITY_SCOPE_ALL = "activity.scope.all";
export const PROJECT_REQUEST_SCOPE_ALL = "projectRequest.scope.all";

export const GLOBAL_SCOPE_PERMISSION_KEYS: readonly string[] = [PROJECT_SCOPE_ALL, ACTIVITY_SCOPE_ALL, PROJECT_REQUEST_SCOPE_ALL];

/**
 * Action keys each scope key widens. Explicit (never a prefix match), so
 * eligibility keys (project.assignable, activity.assignable), configuration
 * keys (projectStatus.manage, activityProgress.*) and approval-workflow keys
 * (projectRequest.approve / intermediateApprove / skip*) are never affected.
 *
 * Resource Planning shows Activity workload, so it follows Activity scope.
 */
const SCOPE_KEY_BY_ACTION_KEY: Readonly<Record<string, string>> = {
  "project.view": PROJECT_SCOPE_ALL,
  "project.create": PROJECT_SCOPE_ALL,
  "project.edit": PROJECT_SCOPE_ALL,
  "project.delete": PROJECT_SCOPE_ALL,
  "activity.view": ACTIVITY_SCOPE_ALL,
  "activity.create": ACTIVITY_SCOPE_ALL,
  "activity.edit": ACTIVITY_SCOPE_ALL,
  "activity.delete": ACTIVITY_SCOPE_ALL,
  "activity.assign": ACTIVITY_SCOPE_ALL,
  "activity.dependency.manage": ACTIVITY_SCOPE_ALL,
  "resourcePlanning.view": ACTIVITY_SCOPE_ALL,
  // Final approval/rejection and Project creation from a Request: a plain
  // global projectRequest.approve covers only the user's own Departments;
  // every Department needs projectRequest.scope.all as well.
  "projectRequest.approve": PROJECT_REQUEST_SCOPE_ALL,
};

/** The scope key that can lift `actionKey` to every Department, or null when none can. */
export function scopeAllKeyFor(actionKey: string): string | null {
  return SCOPE_KEY_BY_ACTION_KEY[actionKey] ?? null;
}

/**
 * Permissions only a GLOBAL-scope role may hold. The permission-grant route
 * rejects them for DEPARTMENT/BOTH roles (400 invalid_permission_scope) and
 * the Roles admin page renders them disabled. System administration keys,
 * plus the organization-wide scope keys above.
 */
export const GLOBAL_ONLY_PERMISSION_KEYS: ReadonlySet<string> = new Set([
  "admin.access",
  "user.manage",
  "role.manage",
  "taskType.manage",
  "projectFeedback.view",
  "projectRequestType.manage",
  "projectExpenseType.manage",
  "projectParent.manage",
  "projectStatus.manage",
  "activity.dependency.manage",
  // Knowledge Base: the shared category catalogue, collection imports and
  // analytics are organization-wide by nature (no owning Department).
  "knowledgeBase.manageCategories",
  "knowledgeBase.import",
  "knowledgeBase.viewAnalytics",
  ...GLOBAL_SCOPE_PERMISSION_KEYS,
]);

export function isGlobalScopePermissionKey(key: string): boolean {
  return GLOBAL_SCOPE_PERMISSION_KEYS.includes(key);
}
