/**
 * Which module workspace a page operates in, for the shared header switcher.
 *
 * Project and Activity pages resolve their workspace with
 * getModuleWorkspace(userId, role, <key>), which for a user with
 * organization-wide scope for <key> (lib/global-scope-permissions.ts) means
 * every Department. Every other page (Tickets, Ticket configuration, the
 * Tickets dashboard, settings…) resolves it from memberships only
 * (getActiveWorkspace). The header must show the workspace the CURRENT page
 * actually uses, so it maps the path to the same key the page passes.
 *
 * Pure, client-safe. Keep in sync with the getModuleWorkspace keys in:
 *   app/(main)/projects/page.tsx, projects/gantt, projects/new,
 *   projects/resource-planning, activities/page.tsx, activities/gantt,
 *   activities/new, dashboard (?tab=projects)
 * (scripts/test-global-project-management-consistency.ts checks this).
 */

export const MODULE_WORKSPACE_PERMISSION_KEYS = [
  "project.view",
  "project.create",
  "activity.view",
  "activity.create",
  "resourcePlanning.view",
] as const;

export type ModuleWorkspacePermissionKey = (typeof MODULE_WORKSPACE_PERMISSION_KEYS)[number];

export function isModuleWorkspacePermissionKey(key: unknown): key is ModuleWorkspacePermissionKey {
  return typeof key === "string" && (MODULE_WORKSPACE_PERMISSION_KEYS as readonly string[]).includes(key);
}

const under = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/** The getModuleWorkspace key for `pathname`, or null for a membership-workspace page. */
export function workspacePermissionKeyForPath(pathname: string, dashboardTab?: string | null): ModuleWorkspacePermissionKey | null {
  if (under(pathname, "/projects/resource-planning")) return "resourcePlanning.view";
  if (under(pathname, "/projects/new")) return "project.create";
  if (under(pathname, "/projects")) return "project.view";
  if (under(pathname, "/activities/new")) return "activity.create";
  if (under(pathname, "/activities")) return "activity.view";
  if (pathname === "/dashboard" && dashboardTab === "projects") return "project.view";
  return null;
}
