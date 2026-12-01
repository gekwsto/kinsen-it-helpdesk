/**
 * Project / Activity PARTICIPATION — the single definition of "who actually
 * takes part in this work", shared by Project Gantt, Activity Gantt and
 * Resource Planning.
 *
 * A user participates when they are:
 *   - Project:  owner (Project.owner), co-owner (Project.owners), or
 *               responsible person (Project.responsiblePeople);
 *   - Activity: owner (ProjectActivity.owner) or assigned user
 *               (ProjectActivity.assignedUsers).
 * (The legacy single `ProjectActivity.assignedUser` column is documented as
 * unused/stale and is deliberately not a participation source.)
 *
 * Participation is a DISPLAY question (whose rows / avatars / filter options
 * appear for a scoped dataset). It is intentionally independent of global
 * roles, department memberships and assignment eligibility: an administrator
 * with no participation is not shown; an administrator who participates is;
 * and a user being an eligible assignment target never requires a row here
 * (see lib/services/assignment-eligibility-service.ts, unchanged).
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export type ParticipationRole = "PROJECT_OWNER" | "PROJECT_CO_OWNER" | "PROJECT_RESPONSIBLE" | "ACTIVITY_OWNER" | "ACTIVITY_ASSIGNEE";

export interface Participant {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
  isActive: boolean;
  /** Every distinct way this user participates in the scoped dataset (a user appears once, with all roles). */
  roles: ParticipationRole[];
}

/** The user takes part in the PROJECT itself (owner / co-owner / responsible person). */
export function projectLevelParticipantWhere(userId: string): Prisma.ProjectWhereInput {
  return { OR: [{ ownerId: userId }, { owners: { some: { id: userId } } }, { responsiblePeople: { some: { id: userId } } }] };
}

/** The user takes part in the ACTIVITY itself (owner / assigned user). */
export function activityLevelParticipantWhere(userId: string): Prisma.ProjectActivityWhereInput {
  return { OR: [{ ownerId: userId }, { assignedUsers: { some: { id: userId } } }] };
}

/**
 * Activities a participant is involved in, hierarchy-aware: activities they
 * own / are assigned to, plus every activity of a project they participate in
 * at project level.
 */
export function participantActivityWhere(userId: string): Prisma.ProjectActivityWhereInput {
  return { OR: [activityLevelParticipantWhere(userId), { project: projectLevelParticipantWhere(userId) }] };
}

/** Projects a participant is involved in: project-level participation, or participation in at least one of its activities. */
export function participantProjectWhere(userId: string): Prisma.ProjectWhereInput {
  return { OR: [projectLevelParticipantWhere(userId), { activities: { some: activityLevelParticipantWhere(userId) } }] };
}

export interface ParticipationScope {
  /** Projects in scope — their owners / co-owners / responsible people participate. Omit/null for none. */
  projectWhere?: Prisma.ProjectWhereInput | null;
  /** Activities in scope — their owners / assigned users participate. Omit/null for none. */
  activityWhere?: Prisma.ProjectActivityWhereInput | null;
  /** Also count the project-level participants of the in-scope activities' parent projects (default true). */
  includeActivityParentProjects?: boolean;
}

/**
 * Distinct participants of a scoped dataset (Projects + Activities), each
 * listed once with all of their participation roles, sorted by name. Returns
 * inactive users too (flagged) — callers decide whether to show them.
 */
export async function resolveParticipants(scope: ParticipationScope): Promise<Participant[]> {
  const includeParents = scope.includeActivityParentProjects ?? true;
  const roles = new Map<string, Set<ParticipationRole>>();
  const add = (userId: string | null | undefined, role: ParticipationRole) => {
    if (!userId) return;
    const set = roles.get(userId) ?? new Set<ParticipationRole>();
    set.add(role);
    roles.set(userId, set);
  };
  const projectSelect = { id: true, ownerId: true, owners: { select: { id: true } }, responsiblePeople: { select: { id: true } } } as const;
  const addProject = (p: { ownerId: string; owners: { id: string }[]; responsiblePeople: { id: string }[] }) => {
    add(p.ownerId, "PROJECT_OWNER");
    for (const o of p.owners) if (o.id !== p.ownerId) add(o.id, "PROJECT_CO_OWNER");
    for (const r of p.responsiblePeople) add(r.id, "PROJECT_RESPONSIBLE");
  };

  const [projects, activities] = await Promise.all([
    scope.projectWhere ? prisma.project.findMany({ where: scope.projectWhere, select: projectSelect }) : Promise.resolve([]),
    scope.activityWhere
      ? prisma.projectActivity.findMany({ where: scope.activityWhere, select: { projectId: true, ownerId: true, assignedUsers: { select: { id: true } } } })
      : Promise.resolve([]),
  ]);
  const seenProjects = new Set<string>();
  for (const p of projects) {
    seenProjects.add(p.id);
    addProject(p);
  }
  for (const a of activities) {
    add(a.ownerId, "ACTIVITY_OWNER");
    for (const u of a.assignedUsers) add(u.id, "ACTIVITY_ASSIGNEE");
  }
  if (includeParents) {
    const parentIds = [...new Set(activities.map((a) => a.projectId).filter((id): id is string => !!id && !seenProjects.has(id)))];
    if (parentIds.length > 0) {
      for (const p of await prisma.project.findMany({ where: { id: { in: parentIds } }, select: projectSelect })) addProject(p);
    }
  }
  if (roles.size === 0) return [];

  const users = await prisma.user.findMany({
    where: { id: { in: [...roles.keys()] } },
    select: { id: true, name: true, email: true, image: true, isActive: true },
  });
  return users
    .map((u) => ({ ...u, roles: [...roles.get(u.id)!] }))
    .sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email, "el"));
}

export interface ParticipantUser {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
  isActive: boolean;
}

/**
 * Distinct participant USERS of a scoped dataset — the SAME participation
 * definition as resolveParticipants (Project owner / co-owners /
 * responsible people of in-scope Projects; owner / assigned users of
 * in-scope Activities; legacy `assignedUser` excluded), but evaluated
 * set-based in the database: one User query with EXISTS semi-joins, instead
 * of loading every scoped Project and Activity with its people into memory.
 * No roles and no parent-project expansion — for option lists over large
 * scopes (e.g. the Project Gantt "Participant" filter on All Departments).
 * Includes inactive users (flagged), sorted like resolveParticipants.
 */
export async function listParticipantUsers(scope: Pick<ParticipationScope, "projectWhere" | "activityWhere">): Promise<ParticipantUser[]> {
  const or: Prisma.UserWhereInput[] = [];
  if (scope.projectWhere) {
    or.push(
      { ownedProjects: { some: scope.projectWhere } },
      { projectOwnerships: { some: scope.projectWhere } },
      { responsibleForProjects: { some: scope.projectWhere } }
    );
  }
  if (scope.activityWhere) {
    or.push({ ownedActivities: { some: scope.activityWhere } }, { activityAssignments: { some: scope.activityWhere } });
  }
  if (or.length === 0) return [];
  const users = await prisma.user.findMany({ where: { OR: or }, select: { id: true, name: true, email: true, image: true, isActive: true } });
  return users.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email, "el"));
}
