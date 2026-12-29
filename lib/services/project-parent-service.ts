/**
 * Project Parent — global, optional organizational grouping of Projects.
 *
 * The ONE place ProjectParent rows and Project.parentId are written; both
 * the Admin API (/api/admin/project-parents/...) and the Project Details API
 * (PUT /api/projects/[id]/parent) go through setProjectParent below.
 *
 * Rules:
 *  - Parents are global (Projects from any Workspace), never nested, never a
 *    Project. Names are trimmed and unique case-insensitively — enforced by
 *    the DB (UNIQUE "normalizedName" + CHECK constraints, migration
 *    20261201090000_project_parents), so concurrent creates can't both win.
 *  - A Project has zero or one Parent. Association changes touch ONLY
 *    Project.parentId (+ updatedAt). Nothing propagates: no dates, statuses,
 *    permissions, Workspace, Activities or financials.
 *  - Parent membership is never read by any visibility/permission rule.
 *  - Replacing an existing Parent needs explicit confirmation; every
 *    association change carries expectedCurrentParentId and is rejected
 *    (409) if the association changed in the meantime.
 *  - A Parent with linked Projects cannot be deleted (409 + count; also a
 *    DB ON DELETE RESTRICT). Deleting/unlinking never deletes Projects.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export const PROJECT_PARENT_NAME_MAX = 120;
export const PROJECT_PARENT_DESCRIPTION_MAX = 2000;

export class ProjectParentError extends Error {
  constructor(
    public code: string,
    public status: number,
    message: string,
    public details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "ProjectParentError";
  }
}

export function normalizeParentName(raw: unknown): { name: string; normalizedName: string } {
  if (typeof raw !== "string") throw new ProjectParentError("invalid_name", 400, "Name is required.");
  const name = raw.trim();
  if (!name) throw new ProjectParentError("invalid_name", 400, "Name is required.");
  if (name.length > PROJECT_PARENT_NAME_MAX) throw new ProjectParentError("invalid_name", 400, `Name must be at most ${PROJECT_PARENT_NAME_MAX} characters.`);
  return { name, normalizedName: name.toLowerCase() };
}

function normalizeDescription(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new ProjectParentError("invalid_description", 400, "Description must be text.");
  const d = raw.trim();
  if (d.length > PROJECT_PARENT_DESCRIPTION_MAX) throw new ProjectParentError("invalid_description", 400, `Description must be at most ${PROJECT_PARENT_DESCRIPTION_MAX} characters.`);
  return d || null;
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const duplicateName = (name: string) => new ProjectParentError("duplicate_name", 409, `A Project Parent named "${name}" already exists.`, { field: "name" });

export type ProjectParentSummary = { id: string; name: string; description: string | null; projectCount: number; createdAt: Date; updatedAt: Date };

export async function listProjectParents(search?: string | null): Promise<ProjectParentSummary[]> {
  const q = search?.trim();
  const rows = await prisma.projectParent.findMany({
    where: q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }] } : undefined,
    orderBy: { normalizedName: "asc" },
    include: { _count: { select: { projects: true } } },
  });
  return rows.map(({ _count, normalizedName: _n, ...r }) => ({ ...r, projectCount: _count.projects }));
}

/** Non-admin picker: Parent identity only — never its Projects or their metadata. */
export async function listProjectParentOptions(search?: string | null, take = 50): Promise<{ id: string; name: string; description: string | null }[]> {
  const q = search?.trim();
  return prisma.projectParent.findMany({
    where: q ? { name: { contains: q, mode: "insensitive" } } : undefined,
    orderBy: { normalizedName: "asc" },
    select: { id: true, name: true, description: true },
    take,
  });
}

export async function createProjectParent(input: { name: unknown; description?: unknown }) {
  const { name, normalizedName } = normalizeParentName(input.name);
  const description = normalizeDescription(input.description);
  try {
    return await prisma.projectParent.create({ data: { name, normalizedName, description } });
  } catch (e) {
    if (isUniqueViolation(e)) throw duplicateName(name);
    throw e;
  }
}

export async function updateProjectParent(id: string, input: { name?: unknown; description?: unknown }) {
  const data: Prisma.ProjectParentUpdateInput = {};
  if (input.name !== undefined) Object.assign(data, normalizeParentName(input.name));
  if (input.description !== undefined) data.description = normalizeDescription(input.description);
  try {
    return await prisma.projectParent.update({ where: { id }, data });
  } catch (e) {
    if (isUniqueViolation(e)) throw duplicateName(String(data.name));
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") throw new ProjectParentError("not_found", 404, "Project Parent not found.");
    throw e;
  }
}

/**
 * Deletes an UNUSED Parent. The Parent row is locked FOR UPDATE first, so a
 * concurrent link (whose FK check needs a KEY SHARE lock on it) either
 * commits before the count — and the delete is refused — or waits and then
 * fails cleanly because the Parent is gone. Never touches any Project.
 */
export async function deleteProjectParent(id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ProjectParent" WHERE "id" = ${id} FOR UPDATE`;
    if (locked.length === 0) throw new ProjectParentError("not_found", 404, "Project Parent not found.");
    const linked = await tx.project.count({ where: { parentId: id } });
    if (linked > 0) {
      throw new ProjectParentError(
        "project_parent_in_use",
        409,
        `This Project Parent still has ${linked} linked Project${linked === 1 ? "" : "s"}. Unlink ${linked === 1 ? "it" : "them"} before deleting.`,
        { linkedProjectCount: linked }
      );
    }
    await tx.projectParent.delete({ where: { id } });
  });
}

/** Admin only: the Projects linked to one Parent (any Workspace). */
export async function listParentProjects(parentId: string) {
  return prisma.project.findMany({
    where: { parentId },
    orderBy: { title: "asc" },
    select: { id: true, title: true, projectRequestId: true, department: { select: { id: true, name: true } } },
  });
}

/** Admin only: Projects from every Workspace, with their current Parent (for the reassignment confirmation). */
export async function searchLinkableProjects(search?: string | null, take = 25) {
  const q = search?.trim();
  return prisma.project.findMany({
    where: q ? { title: { contains: q, mode: "insensitive" } } : undefined,
    orderBy: { title: "asc" },
    take,
    select: { id: true, title: true, projectRequestId: true, department: { select: { id: true, name: true } }, parent: { select: { id: true, name: true } } },
  });
}

export type SetProjectParentInput = {
  projectId: string;
  /** Target Parent, or null to unlink. */
  parentId: string | null;
  /** The association the caller last saw — REQUIRED (null = "was unlinked"). */
  expectedCurrentParentId: string | null;
  /** Must be true to replace an existing, different Parent. */
  confirmReassign?: boolean;
  actorId: string;
  /** Project Details API: only Projects created from a Project Request. */
  requireRequestOrigin?: boolean;
  source: "admin" | "project_details";
};

export type SetProjectParentResult = { changed: boolean; previousParentId: string | null; parent: { id: string; name: string } | null };

/**
 * The single association mutation. Locks the Project row (FOR UPDATE) so
 * concurrent link/reassign/unlink calls serialize and each compares against
 * the committed association; the FK (ON DELETE RESTRICT) plus
 * deleteProjectParent's own lock protect against a concurrent Parent delete.
 */
export async function setProjectParent(input: SetProjectParentInput): Promise<SetProjectParentResult> {
  const result = await prisma
    .$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ parentId: string | null; projectRequestId: string | null }[]>`
        SELECT "parentId", "projectRequestId" FROM "Project" WHERE "id" = ${input.projectId} FOR UPDATE`;
      if (rows.length === 0) throw new ProjectParentError("project_not_found", 404, "Project not found.");
      const current = rows[0].parentId;
      if (input.requireRequestOrigin && !rows[0].projectRequestId) {
        throw new ProjectParentError("not_request_origin", 400, "Only Projects created from a Project Request can be linked to a Parent here.");
      }
      if (current !== input.expectedCurrentParentId) {
        const currentParent = current ? await tx.projectParent.findUnique({ where: { id: current }, select: { id: true, name: true } }) : null;
        throw new ProjectParentError("stale_parent_association", 409, "This Project's Parent was changed by someone else. Review the current Parent and try again.", { currentParent });
      }

      let parent: { id: string; name: string } | null = null;
      if (input.parentId) {
        parent = await tx.projectParent.findUnique({ where: { id: input.parentId }, select: { id: true, name: true } });
        if (!parent) throw new ProjectParentError("parent_not_found", 404, "Project Parent not found.");
      }
      if (current === input.parentId) return { changed: false, previousParentId: current, parent };

      if (current && input.parentId && !input.confirmReassign) {
        const currentParent = await tx.projectParent.findUnique({ where: { id: current }, select: { id: true, name: true } });
        throw new ProjectParentError("reassign_requires_confirmation", 409, `This Project is already linked to "${currentParent?.name ?? "another Parent"}". Confirm to move it.`, { currentParent });
      }

      await tx.project.update({ where: { id: input.projectId }, data: { parentId: input.parentId } });
      return { changed: true, previousParentId: current, parent };
    })
    .catch((e) => {
      // FK violation: the target Parent was deleted between our read and the write.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") {
        throw new ProjectParentError("parent_not_found", 404, "Project Parent not found.");
      }
      throw e;
    });

  if (result.changed) {
    logProjectParentAssociation({ source: input.source, actorId: input.actorId, projectId: input.projectId, previousParentId: result.previousParentId, newParentId: result.parent?.id ?? null });
  }
  return result;
}

/** The one association audit line (emitted only AFTER the change has committed). */
export function logProjectParentAssociation(e: {
  source: SetProjectParentInput["source"] | "project_creation";
  actorId: string;
  projectId: string;
  previousParentId: string | null;
  newParentId: string | null;
}) {
  console.info(JSON.stringify({ event: "project_parent_association_changed", ...e, at: new Date().toISOString() }));
}

// ─── Association at Project creation (New Project / Complete Project Setup) ───
// Authorization is decided by the caller (POST /api/projects:
// projectParent.manage; request-origin setup: project.edit in the new
// Project's final Department). These helpers only make the association part
// of the SAME transaction that creates the Project.

export const invalidCreationParent = () =>
  new ProjectParentError("invalid_project_parent", 400, "The selected Project Parent no longer exists. Choose another Parent or none.", { field: "parentId" });

/**
 * Inside the creation transaction, BEFORE the Project insert: confirms the
 * Parent exists and holds a KEY SHARE lock on it until commit, so a
 * concurrent deleteProjectParent (FOR UPDATE + linked count) either commits
 * first — and this throws — or waits and then sees the new link and refuses.
 */
export async function lockParentForCreationInTx(tx: Prisma.TransactionClient, parentId: string): Promise<{ id: string; name: string }> {
  const rows = await tx.$queryRaw<{ id: string; name: string }[]>`SELECT "id", "name" FROM "ProjectParent" WHERE "id" = ${parentId} FOR KEY SHARE`;
  if (rows.length === 0) throw invalidCreationParent();
  return rows[0];
}

/** A Project.parentId foreign-key violation (Parent deleted mid-flight) — any other FK error is not ours. */
export function isParentForeignKeyViolation(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== "P2003") return false;
  return /parent/i.test(String((e.meta as { field_name?: unknown } | undefined)?.field_name ?? e.message));
}

/**
 * Reads the optional creation-time `parentId` from a raw request body.
 * Omitted / null / "" = no Parent. Deliberately NOT part of
 * createProjectSchema: updateProjectSchema is its .partial(), and PATCH
 * /api/projects/[id] must never accept parentId (association changes go
 * through setProjectParent only).
 */
export function parseCreationParentId(body: unknown): string | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const v = b.parentId;
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !v.trim()) throw new ProjectParentError("invalid_request", 400, "parentId must be a string or null.", { field: "parentId" });
  return v.trim();
}

/** Reads the association fields of a mutation body; expectedCurrentParentId must be present (null allowed). */
export function parseAssociationBody(body: unknown): { parentId?: string | null; expectedCurrentParentId: string | null; confirmReassign: boolean } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!("expectedCurrentParentId" in b) || (b.expectedCurrentParentId !== null && typeof b.expectedCurrentParentId !== "string")) {
    throw new ProjectParentError("invalid_request", 400, "expectedCurrentParentId is required (string or null).");
  }
  if ("parentId" in b && b.parentId !== null && typeof b.parentId !== "string") {
    throw new ProjectParentError("invalid_request", 400, "parentId must be a string or null.");
  }
  if ("confirmReassign" in b && typeof b.confirmReassign !== "boolean") {
    throw new ProjectParentError("invalid_request", 400, "confirmReassign must be a boolean.");
  }
  return {
    parentId: "parentId" in b ? (b.parentId as string | null) : undefined,
    expectedCurrentParentId: b.expectedCurrentParentId as string | null,
    confirmReassign: b.confirmReassign === true,
  };
}
