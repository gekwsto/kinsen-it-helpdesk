import "server-only";
import { Prisma, type KnowledgeBaseItemStatus, type KnowledgeBaseItemType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { type KbActor, kbManageableItemWhere } from "@/lib/knowledge-base/authz";
import { loadCategoryTree, categoryPath, descendantIds } from "@/lib/knowledge-base/search-service";

export type ManageListParams = { q?: string; status?: KnowledgeBaseItemStatus; type?: KnowledgeBaseItemType; categoryId?: string; mine?: boolean; reviewDue?: boolean; page?: number; pageSize?: number };

/** Items the actor may manage-view (global scope: all; Department scope: owned items; plus own items). */
export async function listManageableItems(actor: KbActor, p: ManageListParams) {
  const scope = await kbManageableItemWhere(actor);
  const pageSize = Math.min(Math.max(p.pageSize ?? 25, 1), 100);
  const page = Math.max(p.page ?? 1, 1);
  const nodes = await loadCategoryTree();
  const and: Prisma.KnowledgeBaseItemWhereInput[] = [scope ?? {}];
  if (p.mine) and.push({ OR: [{ createdById: actor.id }, { versions: { some: { authorId: actor.id } } }, { responsibleUserId: actor.id }] });
  if (p.status) and.push({ status: p.status });
  if (p.type) and.push({ type: p.type });
  if (p.categoryId) and.push({ categoryId: { in: descendantIds(nodes, p.categoryId) } });
  if (p.reviewDue) and.push({ nextReviewAt: { lte: new Date() }, status: { not: "ARCHIVED" } });
  if (p.q?.trim()) and.push({ versions: { some: { title: { contains: p.q.trim().slice(0, 200), mode: "insensitive" }, status: { not: "DISCARDED" } } } });
  const where: Prisma.KnowledgeBaseItemWhereInput = { AND: and };
  const [rows, total] = await Promise.all([
    prisma.knowledgeBaseItem.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true, type: true, status: true, categoryId: true, updatedAt: true, nextReviewAt: true, sourceOriginalName: true,
        owningDepartment: { select: { name: true } },
        responsibleUser: { select: { name: true, email: true } },
        publishedVersion: { select: { versionNumber: true, title: true } },
        versions: { where: { status: { in: ["DRAFT", "IN_REVIEW"] } }, select: { id: true, versionNumber: true, status: true, title: true, extractionStatus: true }, take: 1 },
      },
    }),
    prisma.knowledgeBaseItem.count({ where }),
  ]);
  return {
    total,
    page,
    pageSize,
    items: rows.map((r) => ({
      id: r.id,
      type: r.type,
      status: r.status,
      title: r.versions[0]?.title ?? r.publishedVersion?.title ?? "",
      categoryPath: categoryPath(nodes, r.categoryId),
      owningDepartment: r.owningDepartment?.name ?? null,
      responsible: r.responsibleUser?.name ?? r.responsibleUser?.email ?? null,
      publishedVersionNumber: r.publishedVersion?.versionNumber ?? null,
      openVersion: r.versions[0] ? { id: r.versions[0].id, versionNumber: r.versions[0].versionNumber, status: r.versions[0].status, extractionStatus: r.versions[0].extractionStatus } : null,
      nextReviewAt: r.nextReviewAt?.toISOString() ?? null,
      updatedAt: r.updatedAt.toISOString(),
      sourceOriginalName: r.sourceOriginalName,
    })),
  };
}
