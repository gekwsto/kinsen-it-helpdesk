/**
 * Knowledge Base authorization — the ONE place every route/page asks.
 *
 * READ of PUBLISHED content: every active authenticated user (requireAuth
 * already rejects inactive/expired sessions). No permission key, no
 * Department, Company, role or header-workspace condition — by owner rule.
 *
 * MANAGEMENT (drafts, versions, review, publish, archive, mappings,
 * import, analytics, ticket links): the existing RBAC, never a separate
 * role system.
 *   - A GLOBAL grant (hasPermission on the user's role / global custom
 *     role; ADMIN always) covers every item.
 *   - A DEPARTMENT grant (membership role / custom Department role) covers
 *     items whose owningDepartmentId is that Department.
 *   - An item with NO owning Department is reachable by global grants only
 *     (the legacy default-Department fallback is deliberately NOT used).
 *   - manageCategories / import / viewAnalytics are GLOBAL-only keys.
 *   - knowledgeBase.linkTicket is evaluated at the TICKET's Department.
 */
import "server-only";
import type { Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission, hasDepartmentPermission } from "@/lib/permissions";
import { hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";

export type KbActor = { id: string; role: Role; customRoleId?: string | null };

export const KB_PERMISSION = {
  create: "knowledgeBase.create",
  edit: "knowledgeBase.edit",
  review: "knowledgeBase.review",
  publish: "knowledgeBase.publish",
  archive: "knowledgeBase.archive",
  manageCategories: "knowledgeBase.manageCategories",
  manageMappings: "knowledgeBase.manageMappings",
  import: "knowledgeBase.import",
  linkTicket: "knowledgeBase.linkTicket",
  viewAnalytics: "knowledgeBase.viewAnalytics",
} as const;

export type KbItemAction = "create" | "edit" | "review" | "publish" | "archive" | "manageMappings";
export const KB_EDITORIAL_ACTIONS: KbItemAction[] = ["create", "edit", "review", "publish", "archive"];

export function actorFromSession(user: { id: string; role: Role; customRoleId?: string | null }): KbActor {
  return { id: user.id, role: user.role, customRoleId: user.customRoleId ?? null };
}

export async function hasKbGlobal(actor: KbActor, key: string): Promise<boolean> {
  return hasPermission(actor.role, key, actor.customRoleId ?? null);
}

/** Permission `key` for a record owned by `departmentId` (null = global grants only). */
export async function hasKbAt(actor: KbActor, key: string, departmentId: string | null): Promise<boolean> {
  if (!departmentId) return hasKbGlobal(actor, key);
  return hasEffectiveEntityPermission(actor.id, actor.role, actor.customRoleId ?? null, departmentId, key);
}

export type KbScope = { global: boolean; departmentIds: string[] };

/** Where the actor holds `key`: globally, and/or in specific Departments (active memberships). */
export async function kbScopeFor(actor: KbActor, key: string): Promise<KbScope> {
  if (await hasKbGlobal(actor, key)) return { global: true, departmentIds: [] };
  const memberships = await prisma.departmentMembership.findMany({
    where: { userId: actor.id, isActive: true, department: { isActive: true } },
    select: { departmentId: true, role: true, customRoleId: true },
  });
  const ids: string[] = [];
  for (const m of memberships) {
    if (await hasDepartmentPermission(m.role, key, m.customRoleId)) ids.push(m.departmentId);
  }
  return { global: false, departmentIds: ids };
}

export function scopeIsEmpty(s: KbScope): boolean {
  return !s.global && s.departmentIds.length === 0;
}

export function scopeCovers(s: KbScope, departmentId: string | null): boolean {
  if (s.global) return true;
  return !!departmentId && s.departmentIds.includes(departmentId);
}

export type KbCapabilities = {
  create: KbScope;
  edit: KbScope;
  review: KbScope;
  publish: KbScope;
  archive: KbScope;
  manageMappings: KbScope;
  manageCategories: boolean;
  import: boolean;
  viewAnalytics: boolean;
  /** Any editorial/management capability at all (shows "Manage Knowledge Base"). */
  canManageAny: boolean;
  /** Can author content anywhere (shows "My Articles"). */
  canAuthor: boolean;
};

export async function getKbCapabilities(actor: KbActor): Promise<KbCapabilities> {
  const [create, edit, review, publish, archive, manageMappings, manageCategories, imp, viewAnalytics] = await Promise.all([
    kbScopeFor(actor, KB_PERMISSION.create),
    kbScopeFor(actor, KB_PERMISSION.edit),
    kbScopeFor(actor, KB_PERMISSION.review),
    kbScopeFor(actor, KB_PERMISSION.publish),
    kbScopeFor(actor, KB_PERMISSION.archive),
    kbScopeFor(actor, KB_PERMISSION.manageMappings),
    hasKbGlobal(actor, KB_PERMISSION.manageCategories),
    hasKbGlobal(actor, KB_PERMISSION.import),
    hasKbGlobal(actor, KB_PERMISSION.viewAnalytics),
  ]);
  const scopes = [create, edit, review, publish, archive, manageMappings];
  return {
    create,
    edit,
    review,
    publish,
    archive,
    manageMappings,
    manageCategories,
    import: imp,
    viewAnalytics,
    canManageAny: scopes.some((s) => !scopeIsEmpty(s)) || manageCategories || imp || viewAnalytics,
    canAuthor: !scopeIsEmpty(create) || !scopeIsEmpty(edit),
  };
}

/** Cheap nav-flag variant (sidebar): only "any management" and "can author". */
export async function getKbNavFlags(actor: KbActor): Promise<{ canManageKnowledgeBase: boolean; canAuthorKnowledgeBase: boolean }> {
  const caps = await getKbCapabilities(actor);
  return { canManageKnowledgeBase: caps.canManageAny, canAuthorKnowledgeBase: caps.canAuthor };
}

/** Item-level action check against the item's PERSISTED owning Department. */
export async function canKbItemAction(actor: KbActor, item: { owningDepartmentId: string | null }, action: KbItemAction): Promise<boolean> {
  return hasKbAt(actor, KB_PERMISSION[action], item.owningDepartmentId);
}

/**
 * May the actor see an item's UNPUBLISHED state (drafts, versions in review,
 * version history, archived items)? Any editorial permission in the item's
 * scope, or being the item's creator (authors keep sight of their own work).
 */
export async function canViewKbItemManagement(actor: KbActor, item: { owningDepartmentId: string | null; createdById: string | null }): Promise<boolean> {
  if (item.createdById && item.createdById === actor.id) return true;
  for (const a of KB_EDITORIAL_ACTIONS) {
    if (await canKbItemAction(actor, item, a)) return true;
  }
  return false;
}

/** Prisma where-fragment for items the actor may MANAGE-view (management lists). */
export async function kbManageableItemWhere(actor: KbActor): Promise<Record<string, unknown> | null> {
  const scopes = await Promise.all(KB_EDITORIAL_ACTIONS.map((a) => kbScopeFor(actor, KB_PERMISSION[a])));
  if (scopes.some((s) => s.global)) return {};
  const depts = [...new Set(scopes.flatMap((s) => s.departmentIds))];
  const or: Record<string, unknown>[] = [{ createdById: actor.id }];
  if (depts.length) or.push({ owningDepartmentId: { in: depts } });
  return { OR: or };
}
