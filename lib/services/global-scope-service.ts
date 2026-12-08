import { cache } from "react";
import { Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, type PermissionDb } from "@/lib/permissions";
import { ACTIVITY_SCOPE_ALL, PROJECT_REQUEST_SCOPE_ALL, PROJECT_SCOPE_ALL, scopeAllKeyFor } from "@/lib/global-scope-permissions";

/**
 * Organization-wide scope resolution (see lib/global-scope-permissions.ts).
 * The single server-side source of truth for "does this user's GLOBAL role
 * lift `permissionKey` to every Department": department-scope-service,
 * workspace-service and project-request-service all call this rather than
 * re-checking scope keys themselves.
 *
 * Deliberately has no dependency on department-scope-service or
 * workspace-service, so both can import it without a cycle.
 */

// Request-scoped memo (React cache) — many scope checks in one render ask for
// the same user's row; never shared across requests, so a role change applies
// on the next request.
const loadCustomRoleId = cache(async (userId: string): Promise<string | null> => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { customRoleId: true } });
  return user?.customRoleId ?? null;
});

/** The user's current global CustomRole id, read from the DB when the caller doesn't have it. */
async function resolveCustomRoleId(userId: string, customRoleId: string | null | undefined, db?: PermissionDb): Promise<string | null> {
  if (customRoleId !== undefined) return customRoleId;
  // A transaction client means "fresh": read the user's row through it, never the memo.
  if (db) return (await db.user.findUnique({ where: { id: userId }, select: { customRoleId: true } }))?.customRoleId ?? null;
  return loadCustomRoleId(userId);
}

/**
 * True when the user's GLOBAL role (built-in role, or active global
 * CustomRole) holds BOTH the scope key that covers `permissionKey` AND
 * `permissionKey` itself. Scope never stands in for the action key, and a
 * key no scope key covers (approval, eligibility, configuration, Tickets…)
 * is never lifted.
 *
 * Only hasPermission is consulted, never DepartmentMembership roles, so a
 * department-scoped assignment can never produce organization-wide access.
 * Permissions are read per request, so removing either key from the role, or
 * the role from the user, removes the access on the next request.
 */
export async function holdsGlobalScope(
  userId: string,
  role: Role,
  permissionKey: string,
  customRoleId?: string | null,
  db?: PermissionDb
): Promise<boolean> {
  const scopeKey = scopeAllKeyFor(permissionKey);
  if (!scopeKey) return false;
  const resolved = await resolveCustomRoleId(userId, customRoleId, db);
  if (db) {
    // One transaction connection: sequential queries, same rule.
    return (await hasPermission(role, scopeKey, resolved, db)) && (await hasPermission(role, permissionKey, resolved, db));
  }
  const [scope, action] = await Promise.all([
    hasPermission(role, scopeKey, resolved),
    hasPermission(role, permissionKey, resolved),
  ]);
  return scope && action;
}

/** Read access to every Project Request (projectRequest.scope.all on the user's GLOBAL role). Read only. */
export async function holdsGlobalProjectRequestReadScope(userId: string, role: Role, customRoleId?: string | null): Promise<boolean> {
  return hasPermission(role, PROJECT_REQUEST_SCOPE_ALL, await resolveCustomRoleId(userId, customRoleId));
}

export { PROJECT_SCOPE_ALL, ACTIVITY_SCOPE_ALL, PROJECT_REQUEST_SCOPE_ALL };
