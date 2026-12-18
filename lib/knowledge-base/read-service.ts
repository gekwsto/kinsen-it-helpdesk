/**
 * Read models for Knowledge Base pages/APIs.
 *  - getPublishedItem: the ONLY view ordinary users get — the item's current
 *    published version of a non-archived item. Never exposes linked Tickets.
 *  - getManagedItem: full lifecycle view for users with management sight of
 *    the item (canViewKbItemManagement).
 *  - canReadKbFile: file authorization (published file → everyone signed in;
 *    any other file → management sight of its item only).
 */
import "server-only";
import { prisma } from "@/lib/prisma";
import { type KbActor, canViewKbItemManagement, canKbItemAction, hasKbGlobal, KB_PERMISSION } from "@/lib/knowledge-base/authz";
import { loadCategoryTree, categoryPath, MIN_FEEDBACK_FOR_RATING } from "@/lib/knowledge-base/search-service";
import { canSeeTicketReference } from "@/lib/knowledge-base/ticket-integration-service";

export async function getPublishedItem(itemId: string, userId: string) {
  const item = await prisma.knowledgeBaseItem.findUnique({
    where: { id: itemId },
    select: {
      id: true, type: true, status: true, archivedAt: true, categoryId: true, lastPublishedAt: true, firstPublishedAt: true, lastReviewedAt: true,
      owningDepartment: { select: { name: true } },
      publishedVersion: {
        select: {
          id: true, versionNumber: true, title: true, summary: true, tags: true, keywords: true, bodyHtml: true, articleKind: true, pageCount: true, publishedAt: true, extractionStatus: true,
          file: { select: { id: true, originalFilename: true, sizeBytes: true } },
          attachments: { select: { file: { select: { id: true, originalFilename: true, kind: true, sizeBytes: true } } } },
        },
      },
      relatedItems: { select: { relatedItem: { select: { id: true, type: true, status: true, publishedVersion: { select: { title: true } } } } } },
    },
  });
  if (!item || item.status !== "PUBLISHED" || item.archivedAt || !item.publishedVersion) return null;
  const [nodes, fb, mine] = await Promise.all([
    loadCategoryTree(),
    prisma.knowledgeBaseFeedback.groupBy({ by: ["helpful"], where: { itemId }, _count: { _all: true } }),
    prisma.knowledgeBaseFeedback.findUnique({ where: { itemId_userId: { itemId, userId } }, select: { helpful: true } }),
  ]);
  const up = fb.find((f) => f.helpful)?._count._all ?? 0;
  const down = fb.find((f) => !f.helpful)?._count._all ?? 0;
  const v = item.publishedVersion;
  return {
    id: item.id,
    type: item.type,
    title: v.title,
    summary: v.summary,
    tags: v.tags,
    bodyHtml: v.bodyHtml,
    articleKind: v.articleKind,
    versionId: v.id,
    versionNumber: v.versionNumber,
    pageCount: v.pageCount,
    extractionStatus: v.extractionStatus,
    file: v.file,
    attachments: v.attachments.filter((a) => a.file.kind === "ARTICLE_ATTACHMENT").map((a) => a.file),
    categoryId: item.categoryId,
    categoryPath: categoryPath(nodes, item.categoryId),
    owningDepartment: item.owningDepartment?.name ?? null,
    publishedAt: (item.lastPublishedAt ?? v.publishedAt)?.toISOString() ?? null,
    lastReviewedAt: item.lastReviewedAt?.toISOString() ?? null,
    helpful: up + down >= MIN_FEEDBACK_FOR_RATING ? { up, down } : null,
    myFeedback: (mine ? (mine.helpful ? "helpful" : "not_helpful") : null) as "helpful" | "not_helpful" | null,
    related: item.relatedItems
      .map((r) => r.relatedItem)
      .filter((r) => r.status === "PUBLISHED" && r.publishedVersion)
      .map((r) => ({ id: r.id, type: r.type, title: r.publishedVersion!.title })),
  };
}

export type PublishedItemView = NonNullable<Awaited<ReturnType<typeof getPublishedItem>>>;

export async function getManagedItem(actor: KbActor, itemId: string) {
  const item = await prisma.knowledgeBaseItem.findUnique({
    where: { id: itemId },
    include: {
      category: { select: { id: true, name: true } },
      owningDepartment: { select: { id: true, name: true } },
      responsibleUser: { select: { id: true, name: true, email: true } },
      createdBy: { select: { id: true, name: true, email: true } },
      versions: {
        orderBy: { versionNumber: "desc" },
        select: {
          id: true, versionNumber: true, status: true, title: true, summary: true, tags: true, keywords: true, bodyHtml: true, articleKind: true, pageCount: true,
          extractionStatus: true, extractionError: true, changeSummary: true, createdAt: true, updatedAt: true, submittedAt: true, reviewDecision: true, reviewNote: true,
          reviewedAt: true, publishedAt: true, supersededAt: true,
          author: { select: { id: true, name: true, email: true } },
          file: { select: { id: true, originalFilename: true, sizeBytes: true, sha256: true, createdAt: true } },
        },
      },
      ticketCategoryMappings: { select: { ticketCategoryId: true, ticketCategory: { select: { name: true, isActive: true, department: { select: { name: true, company: { select: { name: true } } } } } } } },
      relatedItems: { select: { relatedItem: { select: { id: true, type: true, publishedVersion: { select: { title: true } }, versions: { select: { title: true }, orderBy: { versionNumber: "desc" }, take: 1 } } } } },
    },
  });
  if (!item) return null;
  if (!(await canViewKbItemManagement(actor, item))) return null;
  const nodes = await loadCategoryTree();
  const [canEdit, canReview, canPublish, canArchive, canMap, canCreate] = await Promise.all([
    canKbItemAction(actor, item, "edit"),
    canKbItemAction(actor, item, "review"),
    canKbItemAction(actor, item, "publish"),
    canKbItemAction(actor, item, "archive"),
    canKbItemAction(actor, item, "manageMappings"),
    canKbItemAction(actor, item, "create"),
  ]);
  const audit = await prisma.knowledgeBaseAuditLog.findMany({ where: { itemId }, orderBy: { createdAt: "desc" }, take: 50, select: { id: true, action: true, createdAt: true, actor: { select: { name: true, email: true } } } });
  return {
    item: {
      id: item.id,
      type: item.type,
      status: item.status,
      categoryId: item.categoryId,
      categoryPath: categoryPath(nodes, item.categoryId),
      owningDepartment: item.owningDepartment,
      responsibleUser: item.responsibleUser,
      createdBy: item.createdBy,
      publishedVersionId: item.publishedVersionId,
      archivedAt: item.archivedAt?.toISOString() ?? null,
      lastReviewedAt: item.lastReviewedAt?.toISOString() ?? null,
      nextReviewAt: item.nextReviewAt?.toISOString() ?? null,
      sourceOriginalName: item.sourceOriginalName,
      createdAt: item.createdAt.toISOString(),
    },
    // Source ticket reference: shown ONLY when the viewer can open that ticket (independent Ticket authorization).
    sourceTicket: await canSeeTicketReference(actor, item.sourceTicketId),
    // Whether the content was started from a Ticket (no reference/identity) — drives the reviewer warning.
    derivedFromTicket: !!item.sourceTicketId,
    versions: item.versions.map((v) => ({
      ...v,
      createdAt: v.createdAt.toISOString(),
      updatedAt: v.updatedAt.toISOString(),
      submittedAt: v.submittedAt?.toISOString() ?? null,
      reviewedAt: v.reviewedAt?.toISOString() ?? null,
      publishedAt: v.publishedAt?.toISOString() ?? null,
      supersededAt: v.supersededAt?.toISOString() ?? null,
      file: v.file ? { ...v.file, createdAt: v.file.createdAt.toISOString() } : null,
    })),
    ticketCategoryMappings: item.ticketCategoryMappings.map((m) => ({
      ticketCategoryId: m.ticketCategoryId,
      label: [m.ticketCategory.name, m.ticketCategory.department.name, m.ticketCategory.department.company?.name].filter(Boolean).join(" · "),
      isActive: m.ticketCategory.isActive,
    })),
    related: item.relatedItems.map((r) => ({ id: r.relatedItem.id, type: r.relatedItem.type, title: r.relatedItem.publishedVersion?.title ?? r.relatedItem.versions[0]?.title ?? "" })),
    audit: audit.map((a) => ({ id: a.id, action: a.action, createdAt: a.createdAt.toISOString(), actor: a.actor?.name ?? a.actor?.email ?? null })),
    permissions: { canEdit, canReview, canPublish, canArchive, canMap, canCreate, canMapGlobal: await hasKbGlobal(actor, KB_PERMISSION.manageMappings) },
  };
}

export type ManagedItemView = NonNullable<Awaited<ReturnType<typeof getManagedItem>>>;

/** File authorization. Returns the file + whether it is the item's published copy. */
export async function canReadKbFile(actor: KbActor, fileId: string) {
  const file = await prisma.knowledgeBaseFile.findUnique({
    where: { id: fileId },
    select: {
      id: true, kind: true, storedPath: true, originalFilename: true, mimeType: true, sizeBytes: true, itemId: true,
      item: { select: { id: true, status: true, archivedAt: true, publishedVersionId: true, owningDepartmentId: true, createdById: true } },
    },
  });
  if (!file || !file.item) return null;
  const item = file.item;
  if (item.status === "PUBLISHED" && !item.archivedAt && item.publishedVersionId) {
    const published = await prisma.knowledgeBaseItemVersion.findFirst({
      where: { id: item.publishedVersionId, OR: [{ fileId: file.id }, { attachments: { some: { fileId: file.id } } }] },
      select: { id: true },
    });
    if (published) return { file, published: true };
  }
  if (await canViewKbItemManagement(actor, item)) return { file, published: false };
  return null;
}
