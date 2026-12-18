/**
 * Knowledge Base item lifecycle (docs/knowledge-base.md §Lifecycle):
 *
 *   Draft ──submit──▶ In Review ──publish──▶ Published ──archive──▶ Archived
 *     ▲                  │ return for changes        │ new version      │ restore
 *     └──────────────────┘                           ▼                  ▼
 *                                         (new Draft; the published version stays visible)
 *
 * Invariants (database-enforced where possible):
 *  - one open (DRAFT/IN_REVIEW) version and one PUBLISHED version per item
 *    (partial unique indexes);
 *  - published content is never edited in place — edits always go into a
 *    new version; the previous published version becomes SUPERSEDED and is
 *    kept for history;
 *  - publishing swaps item.publishedVersionId inside one transaction that
 *    holds a row lock on the item, so concurrent publishes serialize and
 *    exactly one wins;
 *  - files are immutable; a new PDF is a new file + a new version.
 * Every transition is authorized here against the item's PERSISTED owning
 * Department (lib/knowledge-base/authz.ts) — routes never decide alone.
 */
import "server-only";
import { Prisma, type KnowledgeBaseItemStatus, type KnowledgeBaseItemType, type KnowledgeBaseArticleKind } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { type KbActor, canKbItemAction, hasKbAt, KB_PERMISSION } from "@/lib/knowledge-base/authz";
import { extractPdfText, looksLikePdf } from "@/lib/knowledge-base/pdf-extract";
import { storeKbFile } from "@/lib/knowledge-base/storage";
import { sanitizeKbHtml, kbHtmlToText, referencedKbFileIds } from "@/lib/knowledge-base/sanitize";
import { indexVersion } from "@/lib/knowledge-base/search-service";
import { cleanDisplayName } from "@/lib/knowledge-base/text-normalize";

type Db = Prisma.TransactionClient | typeof prisma;

export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

export class KbError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
  }
}
const forbidden = (msg = "You do not have permission to do this for this Knowledge Base item.") => new KbError("forbidden", msg, 403);
const notFound = () => new KbError("not_found", "Knowledge Base item not found.", 404);
const conflict = (code: string, msg: string) => new KbError(code, msg, 409);
const invalid = (code: string, msg: string) => new KbError(code, msg, 422);

export async function kbAudit(db: Db, e: { entityType: string; entityId: string; itemId?: string | null; action: string; actorId: string | null; metadata?: Prisma.InputJsonValue }) {
  await db.knowledgeBaseAuditLog.create({ data: { entityType: e.entityType, entityId: e.entityId, itemId: e.itemId ?? null, action: e.action, actorId: e.actorId, metadata: e.metadata } });
}

function cleanList(list: string[] | undefined, max: number): string[] {
  const out: string[] = [];
  for (const raw of list ?? []) {
    const v = cleanDisplayName(raw).slice(0, 60);
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

export type ContentInput = {
  title: string;
  summary?: string | null;
  tags?: string[];
  keywords?: string[];
  bodyHtml?: string | null;
  articleKind?: KnowledgeBaseArticleKind | null;
  changeSummary?: string | null;
};

function contentData(type: KnowledgeBaseItemType, c: ContentInput) {
  const title = cleanDisplayName(c.title).slice(0, 300);
  if (!title) throw invalid("title_required", type === "FAQ" ? "The question is required." : "The title is required.");
  let bodyHtml: string | null = null;
  let bodyText: string | null = null;
  if (type !== "DOCUMENT") {
    bodyHtml = c.bodyHtml ? sanitizeKbHtml(c.bodyHtml) : "";
    bodyText = bodyHtml ? kbHtmlToText(bodyHtml) : "";
  }
  return {
    title,
    summary: c.summary ? c.summary.trim().slice(0, 2000) || null : null,
    tags: cleanList(c.tags, 30),
    keywords: cleanList(c.keywords, 50),
    bodyHtml,
    bodyText,
    articleKind: type === "ARTICLE" ? c.articleKind ?? null : null,
    changeSummary: c.changeSummary ? c.changeSummary.trim().slice(0, 2000) || null : null,
  };
}

async function assertCategory(db: Db, categoryId: string) {
  const c = await db.knowledgeBaseCategory.findUnique({ where: { id: categoryId }, select: { id: true, isActive: true } });
  if (!c) throw invalid("invalid_category", "The selected Knowledge Base category does not exist.");
  if (!c.isActive) throw invalid("inactive_category", "The selected Knowledge Base category is inactive.");
}

async function assertDepartment(db: Db, departmentId: string | null | undefined) {
  if (!departmentId) return;
  const d = await db.department.findUnique({ where: { id: departmentId }, select: { isActive: true } });
  if (!d || !d.isActive) throw invalid("invalid_department", "The owning Department does not exist or is inactive.");
}

async function assertUser(db: Db, userId: string | null | undefined) {
  if (!userId) return;
  const u = await db.user.findUnique({ where: { id: userId }, select: { isActive: true } });
  if (!u || !u.isActive) throw invalid("invalid_user", "The responsible user does not exist or is inactive.");
}

/** Article/FAQ image references must be files of THIS item (never another item's or arbitrary ids). */
async function linkReferencedFiles(db: Db, itemId: string, versionId: string, html: string | null) {
  await db.knowledgeBaseVersionAttachment.deleteMany({ where: { versionId } });
  if (!html) return;
  const ids = referencedKbFileIds(html);
  if (!ids.length) return;
  const files = await db.knowledgeBaseFile.findMany({ where: { id: { in: ids }, itemId }, select: { id: true } });
  if (files.length) await db.knowledgeBaseVersionAttachment.createMany({ data: files.map((f) => ({ versionId, fileId: f.id })), skipDuplicates: true });
}

type PreparedPdf = { stored: { storedPath: string; sha256: string; sizeBytes: number }; extraction: Awaited<ReturnType<typeof extractPdfText>>; originalFilename: string };

/** Validates, extracts and STORES a PDF (file first — see storage.ts consistency strategy). */
export async function preparePdf(buffer: Buffer, originalFilename: string): Promise<PreparedPdf> {
  if (buffer.length === 0) throw invalid("empty_file", "The file is empty.");
  if (buffer.length > MAX_DOCUMENT_BYTES) throw new KbError("too_large", `The PDF is larger than ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB.`, 413);
  if (!looksLikePdf(buffer)) throw invalid("not_pdf", "Only PDF documents can be uploaded as Knowledge Base Documents.");
  const extraction = await extractPdfText(buffer);
  if (extraction.status === "FAILED") throw invalid("invalid_pdf", extraction.error ?? "The PDF could not be read.");
  const stored = await storeKbFile(buffer, "application/pdf");
  return { stored, extraction, originalFilename: cleanDisplayName(originalFilename).slice(0, 255) || "document.pdf" };
}

async function writePdfVersionData(db: Db, itemId: string, versionId: string, pdf: PreparedPdf, actorId: string | null) {
  const file = await db.knowledgeBaseFile.create({
    data: { kind: "DOCUMENT_PDF", itemId, storedPath: pdf.stored.storedPath, originalFilename: pdf.originalFilename, mimeType: "application/pdf", sizeBytes: pdf.stored.sizeBytes, sha256: pdf.stored.sha256, uploadedById: actorId },
  });
  await db.knowledgeBaseDocumentPage.deleteMany({ where: { versionId } });
  if (pdf.extraction.pages.length) {
    await db.knowledgeBaseDocumentPage.createMany({ data: pdf.extraction.pages.map((p) => ({ versionId, pageNumber: p.pageNumber, text: p.text })) });
  }
  await db.knowledgeBaseItemVersion.update({
    where: { id: versionId },
    data: { fileId: file.id, pageCount: pdf.extraction.pageCount, extractionStatus: pdf.extraction.status, extractionError: pdf.extraction.error, extractedAt: new Date() },
  });
}

async function recomputeItemStatus(db: Db, itemId: string): Promise<KnowledgeBaseItemStatus> {
  const item = await db.knowledgeBaseItem.findUniqueOrThrow({ where: { id: itemId }, select: { archivedAt: true, publishedVersionId: true } });
  let status: KnowledgeBaseItemStatus;
  if (item.archivedAt) status = "ARCHIVED";
  else if (item.publishedVersionId) status = "PUBLISHED";
  else {
    const open = await db.knowledgeBaseItemVersion.findFirst({ where: { itemId, status: { in: ["DRAFT", "IN_REVIEW"] } }, select: { status: true } });
    status = open?.status === "IN_REVIEW" ? "IN_REVIEW" : "DRAFT";
  }
  await db.knowledgeBaseItem.update({ where: { id: itemId }, data: { status } });
  return status;
}

async function lockItem(tx: Prisma.TransactionClient, itemId: string) {
  await tx.$queryRaw`SELECT "id" FROM "KnowledgeBaseItem" WHERE "id" = ${itemId} FOR UPDATE`;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

// ─── Create ──────────────────────────────────────────────────────────────────

export type CreateItemInput = ContentInput & {
  type: KnowledgeBaseItemType;
  categoryId: string;
  owningDepartmentId?: string | null;
  responsibleUserId?: string | null;
  nextReviewAt?: Date | null;
  sourceTicketId?: string | null;
  pdf?: { buffer: Buffer; filename: string } | null;
};

export async function createItem(actor: KbActor, input: CreateItemInput): Promise<{ itemId: string; versionId: string }> {
  const dept = input.owningDepartmentId ?? null;
  if (!(await hasKbAt(actor, KB_PERMISSION.create, dept))) {
    throw forbidden(dept ? "You cannot create Knowledge Base content for this Department." : "Creating Knowledge Base content without an owning Department requires a global Knowledge Base permission.");
  }
  const content = contentData(input.type, input);
  await assertCategory(prisma, input.categoryId);
  await assertDepartment(prisma, dept);
  await assertUser(prisma, input.responsibleUserId);
  if (input.type === "DOCUMENT" && !input.pdf) throw invalid("file_required", "A PDF file is required for a Document.");
  const pdf = input.type === "DOCUMENT" && input.pdf ? await preparePdf(input.pdf.buffer, input.pdf.filename) : null;

  return prisma.$transaction(async (tx) => {
    const item = await tx.knowledgeBaseItem.create({
      data: {
        type: input.type,
        status: "DRAFT",
        categoryId: input.categoryId,
        owningDepartmentId: dept,
        responsibleUserId: input.responsibleUserId ?? null,
        createdById: actor.id,
        nextReviewAt: input.nextReviewAt ?? null,
        sourceTicketId: input.sourceTicketId ?? null,
      },
    });
    const version = await tx.knowledgeBaseItemVersion.create({
      data: { itemId: item.id, versionNumber: 1, status: "DRAFT", ...content, extractionStatus: input.type === "DOCUMENT" ? "PENDING" : "NOT_APPLICABLE", authorId: actor.id },
    });
    if (pdf) await writePdfVersionData(tx, item.id, version.id, pdf, actor.id);
    await linkReferencedFiles(tx, item.id, version.id, content.bodyHtml);
    await indexVersion(tx, version.id);
    await kbAudit(tx, { entityType: "item", entityId: item.id, itemId: item.id, action: "created", actorId: actor.id, metadata: { type: input.type, versionId: version.id, sourceTicketId: input.sourceTicketId ?? null } });
    return { itemId: item.id, versionId: version.id };
  }, { timeout: 60_000 });
}

// ─── Load helpers ────────────────────────────────────────────────────────────

async function loadItem(db: Db, itemId: string) {
  const item = await db.knowledgeBaseItem.findUnique({ where: { id: itemId } });
  if (!item) throw notFound();
  return item;
}

async function loadVersion(db: Db, versionId: string) {
  const v = await db.knowledgeBaseItemVersion.findUnique({ where: { id: versionId }, include: { item: true } });
  if (!v) throw notFound();
  return v;
}

/** May edit this open version: knowledgeBase.edit in scope, or its own author holding knowledgeBase.create in scope. */
async function canEditVersion(actor: KbActor, item: { owningDepartmentId: string | null }, version: { authorId: string | null }) {
  if (await canKbItemAction(actor, item, "edit")) return true;
  return version.authorId === actor.id && (await canKbItemAction(actor, item, "create"));
}

// ─── Edit draft + item metadata ──────────────────────────────────────────────

export type UpdateDraftInput = Partial<ContentInput> & { pdf?: { buffer: Buffer; filename: string } | null };

export async function updateDraft(actor: KbActor, versionId: string, input: UpdateDraftInput): Promise<void> {
  const v = await loadVersion(prisma, versionId);
  if (!(await canEditVersion(actor, v.item, v))) throw forbidden();
  if (v.status !== "DRAFT") throw conflict("version_not_editable", v.status === "IN_REVIEW" ? "This version is in review. Return it for changes before editing." : "Only draft versions can be edited. Create a new version instead.");
  const merged: ContentInput = {
    title: input.title ?? v.title,
    summary: input.summary !== undefined ? input.summary : v.summary,
    tags: input.tags ?? v.tags,
    keywords: input.keywords ?? v.keywords,
    bodyHtml: input.bodyHtml !== undefined ? input.bodyHtml : v.bodyHtml,
    articleKind: input.articleKind !== undefined ? input.articleKind : v.articleKind,
    changeSummary: input.changeSummary !== undefined ? input.changeSummary : v.changeSummary,
  };
  const content = contentData(v.item.type, merged);
  if (input.pdf && v.item.type !== "DOCUMENT") throw invalid("not_document", "Only Documents have a PDF file.");
  const pdf = input.pdf ? await preparePdf(input.pdf.buffer, input.pdf.filename) : null;
  await prisma.$transaction(async (tx) => {
    // Re-check under the transaction: the version must still be a DRAFT.
    const changed = await tx.knowledgeBaseItemVersion.updateMany({ where: { id: versionId, status: "DRAFT" }, data: content });
    if (changed.count !== 1) throw conflict("version_not_editable", "This version is no longer a draft.");
    if (pdf) await writePdfVersionData(tx, v.itemId, versionId, pdf, actor.id);
    await linkReferencedFiles(tx, v.itemId, versionId, content.bodyHtml);
    await indexVersion(tx, versionId);
    await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: pdf ? "draft_updated_with_new_pdf" : "draft_updated", actorId: actor.id });
  }, { timeout: 60_000 });
}

export type ItemMetadataInput = {
  categoryId?: string;
  owningDepartmentId?: string | null;
  responsibleUserId?: string | null;
  lastReviewedAt?: Date | null;
  nextReviewAt?: Date | null;
};

/** Item-level (non-versioned) metadata. Moving ownership requires edit rights at BOTH the current and the new owning Department. */
export async function updateItemMetadata(actor: KbActor, itemId: string, input: ItemMetadataInput): Promise<void> {
  const item = await loadItem(prisma, itemId);
  if (!(await canKbItemAction(actor, item, "edit"))) throw forbidden();
  if (input.owningDepartmentId !== undefined && input.owningDepartmentId !== item.owningDepartmentId) {
    await assertDepartment(prisma, input.owningDepartmentId);
    if (!(await hasKbAt(actor, KB_PERMISSION.edit, input.owningDepartmentId ?? null))) throw forbidden("You cannot move this item to that owning Department.");
  }
  if (input.categoryId && input.categoryId !== item.categoryId) await assertCategory(prisma, input.categoryId);
  if (input.responsibleUserId) await assertUser(prisma, input.responsibleUserId);
  await prisma.$transaction(async (tx) => {
    await tx.knowledgeBaseItem.update({
      where: { id: itemId },
      data: {
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
        ...(input.owningDepartmentId !== undefined ? { owningDepartmentId: input.owningDepartmentId } : {}),
        ...(input.responsibleUserId !== undefined ? { responsibleUserId: input.responsibleUserId } : {}),
        ...(input.lastReviewedAt !== undefined ? { lastReviewedAt: input.lastReviewedAt } : {}),
        ...(input.nextReviewAt !== undefined ? { nextReviewAt: input.nextReviewAt } : {}),
      },
    });
    if (input.categoryId && input.categoryId !== item.categoryId) {
      const versions = await tx.knowledgeBaseItemVersion.findMany({ where: { itemId, status: { in: ["DRAFT", "IN_REVIEW", "PUBLISHED"] } }, select: { id: true } });
      for (const ver of versions) await indexVersion(tx, ver.id);
    }
    await kbAudit(tx, { entityType: "item", entityId: itemId, itemId, action: "metadata_updated", actorId: actor.id, metadata: JSON.parse(JSON.stringify(input)) });
  });
}

// ─── New version ─────────────────────────────────────────────────────────────

/** Opens a new DRAFT from the current published (or latest) version. The published version stays visible. */
export async function createNewVersion(actor: KbActor, itemId: string, opts: { pdf?: { buffer: Buffer; filename: string } | null; changeSummary?: string | null } = {}): Promise<{ versionId: string }> {
  const item = await loadItem(prisma, itemId);
  if (!(await canKbItemAction(actor, item, "edit"))) throw forbidden();
  if (item.archivedAt) throw conflict("item_archived", "Restore the item before creating a new version.");
  if (opts.pdf && item.type !== "DOCUMENT") throw invalid("not_document", "Only Documents have a PDF file.");
  const pdf = opts.pdf ? await preparePdf(opts.pdf.buffer, opts.pdf.filename) : null;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockItem(tx, itemId);
      const open = await tx.knowledgeBaseItemVersion.findFirst({ where: { itemId, status: { in: ["DRAFT", "IN_REVIEW"] } }, select: { id: true } });
      if (open) throw conflict("open_version_exists", "This item already has a draft or a version in review.");
      const base = item.publishedVersionId
        ? await tx.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: item.publishedVersionId }, include: { pages: true, attachments: true } })
        : await tx.knowledgeBaseItemVersion.findFirstOrThrow({ where: { itemId }, orderBy: { versionNumber: "desc" }, include: { pages: true, attachments: true } });
      const last = await tx.knowledgeBaseItemVersion.aggregate({ where: { itemId }, _max: { versionNumber: true } });
      const v = await tx.knowledgeBaseItemVersion.create({
        data: {
          itemId,
          versionNumber: (last._max.versionNumber ?? 0) + 1,
          status: "DRAFT",
          title: base.title,
          summary: base.summary,
          tags: base.tags,
          keywords: base.keywords,
          bodyHtml: base.bodyHtml,
          bodyText: base.bodyText,
          articleKind: base.articleKind,
          fileId: pdf ? null : base.fileId,
          pageCount: pdf ? null : base.pageCount,
          extractionStatus: pdf ? "PENDING" : base.extractionStatus,
          extractionError: pdf ? null : base.extractionError,
          extractedAt: pdf ? null : base.extractedAt,
          changeSummary: opts.changeSummary?.trim().slice(0, 2000) || null,
          authorId: actor.id,
        },
      });
      if (pdf) await writePdfVersionData(tx, itemId, v.id, pdf, actor.id);
      else if (base.pages.length) await tx.knowledgeBaseDocumentPage.createMany({ data: base.pages.map((p) => ({ versionId: v.id, pageNumber: p.pageNumber, text: p.text })) });
      if (base.attachments.length) await tx.knowledgeBaseVersionAttachment.createMany({ data: base.attachments.map((a) => ({ versionId: v.id, fileId: a.fileId })) });
      await indexVersion(tx, v.id);
      if (!item.publishedVersionId) await recomputeItemStatus(tx, itemId);
      await kbAudit(tx, { entityType: "version", entityId: v.id, itemId, action: pdf ? "new_version_with_pdf" : "new_version", actorId: actor.id, metadata: { versionNumber: v.versionNumber, fromVersionId: base.id } });
      return { versionId: v.id };
    }, { timeout: 60_000 });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("open_version_exists", "This item already has a draft or a version in review.");
    throw err;
  }
}

// ─── Transitions ─────────────────────────────────────────────────────────────

export async function submitForReview(actor: KbActor, versionId: string): Promise<void> {
  const v = await loadVersion(prisma, versionId);
  if (!(await canEditVersion(actor, v.item, v))) throw forbidden();
  if (v.item.type === "DOCUMENT" && !v.fileId) throw invalid("file_required", "A PDF file is required before review.");
  await prisma.$transaction(async (tx) => {
    const changed = await tx.knowledgeBaseItemVersion.updateMany({ where: { id: versionId, status: "DRAFT" }, data: { status: "IN_REVIEW", submittedAt: new Date(), submittedById: actor.id, reviewDecision: null } });
    if (changed.count !== 1) throw conflict("invalid_transition", "Only a draft can be submitted for review.");
    await recomputeItemStatus(tx, v.itemId);
    await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: "submitted_for_review", actorId: actor.id });
  });
}

export async function returnForChanges(actor: KbActor, versionId: string, note: string | null): Promise<void> {
  const v = await loadVersion(prisma, versionId);
  if (!(await canKbItemAction(actor, v.item, "review"))) throw forbidden();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.knowledgeBaseItemVersion.updateMany({
      where: { id: versionId, status: "IN_REVIEW" },
      data: { status: "DRAFT", reviewDecision: "RETURNED", reviewNote: note?.trim().slice(0, 4000) || null, reviewedAt: new Date(), reviewedById: actor.id },
    });
    if (changed.count !== 1) throw conflict("invalid_transition", "Only a version in review can be returned for changes.");
    await recomputeItemStatus(tx, v.itemId);
    await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: "returned_for_changes", actorId: actor.id, metadata: { note: note ?? null } });
  });
}

/**
 * Publishes a DRAFT or IN_REVIEW version atomically. `confirmReviewed` must
 * be true — the reviewer explicitly confirms the content was checked for
 * confidential or identifying information (always shown in the UI).
 */
export async function publishVersion(actor: KbActor, versionId: string, opts: { confirmReviewed: boolean; note?: string | null }): Promise<void> {
  const v = await loadVersion(prisma, versionId);
  if (!(await canKbItemAction(actor, v.item, "publish"))) throw forbidden();
  if (!opts.confirmReviewed) throw invalid("review_confirmation_required", "Confirm that the content was reviewed for confidential or identifying information.");
  if (v.item.type === "DOCUMENT") {
    if (!v.fileId) throw invalid("file_required", "A PDF file is required before publishing.");
    if (v.extractionStatus === "FAILED" || v.extractionStatus === "PENDING") throw invalid("extraction_incomplete", "The PDF text extraction has not completed successfully. Re-run extraction before publishing.");
  }
  const now = new Date();
  try {
    await prisma.$transaction(async (tx) => {
      await lockItem(tx, v.itemId);
      const item = await tx.knowledgeBaseItem.findUniqueOrThrow({ where: { id: v.itemId } });
      if (item.archivedAt) throw conflict("item_archived", "Restore the item before publishing.");
      const current = await tx.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: versionId }, select: { status: true } });
      if (current.status !== "DRAFT" && current.status !== "IN_REVIEW") throw conflict("invalid_transition", "This version can no longer be published.");
      if (item.publishedVersionId) {
        await tx.knowledgeBaseItemVersion.update({ where: { id: item.publishedVersionId }, data: { status: "SUPERSEDED", supersededAt: now } });
      }
      await tx.knowledgeBaseItemVersion.update({
        where: { id: versionId },
        data: { status: "PUBLISHED", publishedAt: now, publishedById: actor.id, reviewDecision: "APPROVED", reviewedAt: now, reviewedById: actor.id, reviewNote: opts.note?.trim().slice(0, 4000) || undefined },
      });
      await tx.knowledgeBaseItem.update({
        where: { id: v.itemId },
        data: { publishedVersionId: versionId, status: "PUBLISHED", lastPublishedAt: now, firstPublishedAt: item.firstPublishedAt ?? now, lastReviewedAt: now },
      });
      await indexVersion(tx, versionId);
      await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: "published", actorId: actor.id, metadata: { supersededVersionId: item.publishedVersionId, confirmedReviewed: true } });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 60_000 });
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("concurrent_publish", "Another version was published at the same time. Reload and try again.");
    throw err;
  }
}

export async function discardVersion(actor: KbActor, versionId: string): Promise<void> {
  const v = await loadVersion(prisma, versionId);
  if (!(await canEditVersion(actor, v.item, v))) throw forbidden();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.knowledgeBaseItemVersion.updateMany({ where: { id: versionId, status: { in: ["DRAFT", "IN_REVIEW"] } }, data: { status: "DISCARDED" } });
    if (changed.count !== 1) throw conflict("invalid_transition", "Only an open version can be discarded.");
    await recomputeItemStatus(tx, v.itemId);
    await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: "discarded", actorId: actor.id });
  });
}

export async function archiveItem(actor: KbActor, itemId: string, reason: string | null): Promise<void> {
  const item = await loadItem(prisma, itemId);
  if (!(await canKbItemAction(actor, item, "archive"))) throw forbidden();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.knowledgeBaseItem.updateMany({ where: { id: itemId, archivedAt: null }, data: { archivedAt: new Date(), archivedById: actor.id, status: "ARCHIVED" } });
    if (changed.count !== 1) throw conflict("already_archived", "This item is already archived.");
    await kbAudit(tx, { entityType: "item", entityId: itemId, itemId, action: "archived", actorId: actor.id, metadata: { reason: reason ?? null } });
  });
}

export async function restoreItem(actor: KbActor, itemId: string): Promise<void> {
  const item = await loadItem(prisma, itemId);
  if (!(await canKbItemAction(actor, item, "archive"))) throw forbidden();
  await prisma.$transaction(async (tx) => {
    const changed = await tx.knowledgeBaseItem.updateMany({ where: { id: itemId, archivedAt: { not: null } }, data: { archivedAt: null, archivedById: null } });
    if (changed.count !== 1) throw conflict("not_archived", "This item is not archived.");
    await recomputeItemStatus(tx, itemId);
    await kbAudit(tx, { entityType: "item", entityId: itemId, itemId, action: "restored", actorId: actor.id });
  });
}

/** Re-reads a version's stored PDF and rebuilds its pages + search representation. Content is unchanged. */
export async function reextractVersion(actor: KbActor, versionId: string): Promise<{ status: string; pageCount: number }> {
  const v = await prisma.knowledgeBaseItemVersion.findUnique({ where: { id: versionId }, include: { item: true, file: true } });
  if (!v) throw notFound();
  if (!(await canKbItemAction(actor, v.item, "edit"))) throw forbidden();
  if (!v.file) throw invalid("no_file", "This version has no PDF file.");
  const { readKbFile } = await import("@/lib/knowledge-base/storage");
  let buf: Buffer;
  try {
    buf = await readKbFile(v.file.storedPath);
  } catch {
    await prisma.knowledgeBaseItemVersion.update({ where: { id: versionId }, data: { extractionStatus: "FAILED", extractionError: "Stored file is missing or unreadable." } });
    throw new KbError("file_missing", "The stored PDF file is missing or unreadable.", 500);
  }
  const ex = await extractPdfText(buf);
  await prisma.$transaction(async (tx) => {
    await tx.knowledgeBaseDocumentPage.deleteMany({ where: { versionId } });
    if (ex.pages.length) await tx.knowledgeBaseDocumentPage.createMany({ data: ex.pages.map((p) => ({ versionId, pageNumber: p.pageNumber, text: p.text })) });
    await tx.knowledgeBaseItemVersion.update({ where: { id: versionId }, data: { pageCount: ex.pageCount || v.pageCount, extractionStatus: ex.status, extractionError: ex.error, extractedAt: new Date() } });
    await indexVersion(tx, versionId);
    await kbAudit(tx, { entityType: "version", entityId: versionId, itemId: v.itemId, action: "reextracted", actorId: actor.id, metadata: { status: ex.status } });
  }, { timeout: 60_000 });
  return { status: ex.status, pageCount: ex.pageCount };
}

// ─── Related items ───────────────────────────────────────────────────────────

export async function setRelatedItems(actor: KbActor, itemId: string, relatedIds: string[]): Promise<void> {
  const item = await loadItem(prisma, itemId);
  if (!(await canKbItemAction(actor, item, "edit"))) throw forbidden();
  const ids = [...new Set(relatedIds)].filter((id) => id !== itemId).slice(0, 30);
  const existing = await prisma.knowledgeBaseItem.findMany({ where: { id: { in: ids } }, select: { id: true } });
  if (existing.length !== ids.length) throw invalid("invalid_related", "One or more related items do not exist.");
  await prisma.$transaction(async (tx) => {
    await tx.knowledgeBaseRelatedItem.deleteMany({ where: { OR: [{ itemId }, { relatedItemId: itemId }] } });
    if (ids.length) {
      await tx.knowledgeBaseRelatedItem.createMany({ data: ids.flatMap((r) => [{ itemId, relatedItemId: r }, { itemId: r, relatedItemId: itemId }]), skipDuplicates: true });
    }
    await kbAudit(tx, { entityType: "item", entityId: itemId, itemId, action: "related_items_set", actorId: actor.id, metadata: { relatedIds: ids } });
  });
}

// ─── Article images / attachments ────────────────────────────────────────────

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function sniffImage(b: Buffer): string | null {
  if (b.length > 8 && b[0] === 0x89 && b.toString("ascii", 1, 4) === "PNG") return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 6 && (b.toString("ascii", 0, 6) === "GIF87a" || b.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/** Stores an image or PDF attachment for an article/FAQ the actor may edit. Content type is decided by the bytes, never the client. */
export async function uploadItemAsset(actor: KbActor, itemId: string, buffer: Buffer, filename: string): Promise<{ fileId: string; url: string; kind: "image" | "pdf"; originalFilename: string }> {
  const item = await loadItem(prisma, itemId);
  const open = await prisma.knowledgeBaseItemVersion.findFirst({ where: { itemId, status: "DRAFT" }, select: { authorId: true } });
  const allowed = (await canKbItemAction(actor, item, "edit")) || (!!open && open.authorId === actor.id && (await canKbItemAction(actor, item, "create")));
  if (!allowed) throw forbidden();
  if (item.type === "DOCUMENT") throw invalid("not_article", "Documents use Upload New Version for their PDF.");
  if (buffer.length === 0) throw invalid("empty_file", "The file is empty.");
  const image = sniffImage(buffer);
  const isPdf = !image && looksLikePdf(buffer);
  if (!image && !isPdf) throw invalid("unsupported_type", "Only PNG, JPEG, GIF, WEBP images and PDF attachments are allowed.");
  if (image && !IMAGE_TYPES.has(image)) throw invalid("unsupported_type", "Unsupported image type.");
  if (image && buffer.length > MAX_IMAGE_BYTES) throw new KbError("too_large", "Images are limited to 10 MB.", 413);
  if (isPdf && buffer.length > MAX_DOCUMENT_BYTES) throw new KbError("too_large", "PDF attachments are limited to 50 MB.", 413);
  const mime = image ?? "application/pdf";
  const stored = await storeKbFile(buffer, mime);
  const file = await prisma.knowledgeBaseFile.create({
    data: { kind: image ? "ARTICLE_IMAGE" : "ARTICLE_ATTACHMENT", itemId, storedPath: stored.storedPath, originalFilename: cleanDisplayName(filename).slice(0, 255) || "file", mimeType: mime, sizeBytes: stored.sizeBytes, sha256: stored.sha256, uploadedById: actor.id },
  });
  await kbAudit(prisma, { entityType: "file", entityId: file.id, itemId, action: "asset_uploaded", actorId: actor.id, metadata: { mime, size: stored.sizeBytes } });
  return { fileId: file.id, url: `/api/knowledge-base/files/${file.id}`, kind: image ? "image" : "pdf", originalFilename: file.originalFilename };
}
