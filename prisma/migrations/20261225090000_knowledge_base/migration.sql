-- Knowledge Base module (docs/knowledge-base.md).
--
-- ADDITIVE ONLY: new enums/tables, two new TicketHistoryType values, new
-- Permission rows (granted to ADMIN only), and search/integrity objects
-- Prisma's schema language cannot express (tsvector GIN indexes, optional
-- pg_trgm trigram index, expression/partial unique indexes, CHECKs).
-- No existing row of any existing table is modified.

-- CreateEnum
CREATE TYPE "KnowledgeBaseItemType" AS ENUM ('DOCUMENT', 'ARTICLE', 'FAQ');

-- CreateEnum
CREATE TYPE "KnowledgeBaseItemStatus" AS ENUM ('DRAFT', 'IN_REVIEW', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "KnowledgeBaseVersionStatus" AS ENUM ('DRAFT', 'IN_REVIEW', 'PUBLISHED', 'SUPERSEDED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "KnowledgeBaseExtractionStatus" AS ENUM ('NOT_APPLICABLE', 'PENDING', 'SUCCEEDED', 'EMPTY', 'FAILED');

-- CreateEnum
CREATE TYPE "KnowledgeBaseArticleKind" AS ENUM ('HOW_TO', 'TROUBLESHOOTING', 'KNOWN_ISSUE', 'WORKAROUND', 'PROCEDURE', 'GENERAL');

-- CreateEnum
CREATE TYPE "KnowledgeBaseFileKind" AS ENUM ('DOCUMENT_PDF', 'ARTICLE_IMAGE', 'ARTICLE_ATTACHMENT');

-- CreateEnum
CREATE TYPE "KnowledgeBaseImportStatus" AS ENUM ('UPLOADED', 'PREVIEWING', 'PREVIEWED', 'APPLYING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "KnowledgeBaseImportAction" AS ENUM ('CREATE', 'SKIP_DUPLICATE', 'POTENTIAL_NEW_VERSION', 'CONFLICT', 'INVALID', 'IGNORED_METADATA');

-- CreateEnum
CREATE TYPE "KnowledgeBaseImportOutcome" AS ENUM ('PENDING', 'PROCESSING', 'CREATED', 'NEW_VERSION', 'SKIPPED', 'FAILED', 'NOT_APPLICABLE');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "TicketHistoryType" ADD VALUE 'KNOWLEDGE_BASE_LINKED';
ALTER TYPE "TicketHistoryType" ADD VALUE 'KNOWLEDGE_BASE_UNLINKED';

-- CreateTable
CREATE TABLE "KnowledgeBaseCategory" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "description" TEXT,
    "parentId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "icon" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseCategory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseItem" (
    "id" TEXT NOT NULL,
    "type" "KnowledgeBaseItemType" NOT NULL,
    "status" "KnowledgeBaseItemStatus" NOT NULL DEFAULT 'DRAFT',
    "categoryId" TEXT NOT NULL,
    "owningDepartmentId" TEXT,
    "responsibleUserId" TEXT,
    "createdById" TEXT,
    "publishedVersionId" TEXT,
    "firstPublishedAt" TIMESTAMP(3),
    "lastPublishedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "archivedById" TEXT,
    "lastReviewedAt" TIMESTAMP(3),
    "nextReviewAt" TIMESTAMP(3),
    "sourceKey" TEXT,
    "sourceOriginalName" TEXT,
    "sourceTicketId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseItemVersion" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "status" "KnowledgeBaseVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "keywords" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "bodyHtml" TEXT,
    "bodyText" TEXT,
    "articleKind" "KnowledgeBaseArticleKind",
    "fileId" TEXT,
    "pageCount" INTEGER,
    "extractionStatus" "KnowledgeBaseExtractionStatus" NOT NULL DEFAULT 'NOT_APPLICABLE',
    "extractionError" TEXT,
    "extractedAt" TIMESTAMP(3),
    "changeSummary" TEXT,
    "authorId" TEXT,
    "submittedAt" TIMESTAMP(3),
    "submittedById" TEXT,
    "reviewDecision" TEXT,
    "reviewNote" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "publishedById" TEXT,
    "supersededAt" TIMESTAMP(3),
    "searchTitleNorm" TEXT,
    "searchVector" tsvector,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseItemVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseFile" (
    "id" TEXT NOT NULL,
    "kind" "KnowledgeBaseFileKind" NOT NULL,
    "itemId" TEXT,
    "storedPath" TEXT NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseFile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseVersionAttachment" (
    "versionId" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,

    CONSTRAINT "KnowledgeBaseVersionAttachment_pkey" PRIMARY KEY ("versionId","fileId")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseDocumentPage" (
    "id" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "pageNumber" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "searchVector" tsvector,

    CONSTRAINT "KnowledgeBaseDocumentPage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseItemTicketCategory" (
    "itemId" TEXT NOT NULL,
    "ticketCategoryId" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseItemTicketCategory_pkey" PRIMARY KEY ("itemId","ticketCategoryId")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseCategoryTicketCategory" (
    "categoryId" TEXT NOT NULL,
    "ticketCategoryId" TEXT NOT NULL,
    "includeSubcategories" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseCategoryTicketCategory_pkey" PRIMARY KEY ("categoryId","ticketCategoryId")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseTicketLink" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "versionId" TEXT,
    "linkedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseTicketLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseRelatedItem" (
    "itemId" TEXT NOT NULL,
    "relatedItemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseRelatedItem_pkey" PRIMARY KEY ("itemId","relatedItemId")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseFeedback" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "versionId" TEXT,
    "helpful" BOOLEAN NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseUsageDaily" (
    "itemId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "uniqueViews" INTEGER NOT NULL DEFAULT 0,
    "downloads" INTEGER NOT NULL DEFAULT 0,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "ticketLinks" INTEGER NOT NULL DEFAULT 0,
    "replyInserts" INTEGER NOT NULL DEFAULT 0,
    "selfResolved" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "KnowledgeBaseUsageDaily_pkey" PRIMARY KEY ("itemId","day")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseUsageMark" (
    "itemId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "day" DATE NOT NULL,

    CONSTRAINT "KnowledgeBaseUsageMark_pkey" PRIMARY KEY ("itemId","userId","kind","day")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseSearchStat" (
    "day" DATE NOT NULL,
    "queryKey" TEXT NOT NULL,
    "searches" INTEGER NOT NULL DEFAULT 0,
    "zeroResults" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "KnowledgeBaseSearchStat_pkey" PRIMARY KEY ("day","queryKey")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseSynonym" (
    "id" TEXT NOT NULL,
    "term" TEXT NOT NULL,
    "termKey" TEXT NOT NULL,
    "synonyms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseSynonym_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseAuditLog" (
    "id" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "itemId" TEXT,
    "action" TEXT NOT NULL,
    "actorId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KnowledgeBaseAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseImportRun" (
    "id" TEXT NOT NULL,
    "status" "KnowledgeBaseImportStatus" NOT NULL DEFAULT 'UPLOADED',
    "sourceFilename" TEXT NOT NULL,
    "sourceSha256" TEXT NOT NULL,
    "sourceSize" INTEGER NOT NULL,
    "archivePath" TEXT,
    "publishOnImport" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "appliedById" TEXT,
    "summary" JSONB,
    "error" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "previewedAt" TIMESTAMP(3),
    "applyRequestedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeBaseImportRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeBaseImportEntry" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "entryIndex" INTEGER NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "rawNameHex" TEXT NOT NULL,
    "wasDecomposed" BOOLEAN NOT NULL DEFAULT false,
    "relativePath" TEXT,
    "fileName" TEXT,
    "title" TEXT,
    "categoryPath" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "proposedAction" "KnowledgeBaseImportAction" NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "sha256" TEXT,
    "pageCount" INTEGER,
    "extractionStatus" "KnowledgeBaseExtractionStatus" NOT NULL DEFAULT 'NOT_APPLICABLE',
    "extractionError" TEXT,
    "matchItemId" TEXT,
    "notes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "validationErrors" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "confirmNewVersion" BOOLEAN NOT NULL DEFAULT false,
    "outcome" "KnowledgeBaseImportOutcome" NOT NULL DEFAULT 'PENDING',
    "outcomeMessage" TEXT,
    "itemId" TEXT,
    "versionId" TEXT,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "KnowledgeBaseImportEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "KnowledgeBaseCategory_parentId_sortOrder_idx" ON "KnowledgeBaseCategory"("parentId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseItem_publishedVersionId_key" ON "KnowledgeBaseItem"("publishedVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseItem_sourceKey_key" ON "KnowledgeBaseItem"("sourceKey");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItem_status_categoryId_idx" ON "KnowledgeBaseItem"("status", "categoryId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItem_owningDepartmentId_idx" ON "KnowledgeBaseItem"("owningDepartmentId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItem_createdById_idx" ON "KnowledgeBaseItem"("createdById");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItem_nextReviewAt_idx" ON "KnowledgeBaseItem"("nextReviewAt");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItemVersion_itemId_status_idx" ON "KnowledgeBaseItemVersion"("itemId", "status");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItemVersion_fileId_idx" ON "KnowledgeBaseItemVersion"("fileId");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseItemVersion_itemId_versionNumber_key" ON "KnowledgeBaseItemVersion"("itemId", "versionNumber");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseFile_storedPath_key" ON "KnowledgeBaseFile"("storedPath");

-- CreateIndex
CREATE INDEX "KnowledgeBaseFile_sha256_idx" ON "KnowledgeBaseFile"("sha256");

-- CreateIndex
CREATE INDEX "KnowledgeBaseFile_itemId_idx" ON "KnowledgeBaseFile"("itemId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseVersionAttachment_fileId_idx" ON "KnowledgeBaseVersionAttachment"("fileId");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseDocumentPage_versionId_pageNumber_key" ON "KnowledgeBaseDocumentPage"("versionId", "pageNumber");

-- CreateIndex
CREATE INDEX "KnowledgeBaseItemTicketCategory_ticketCategoryId_idx" ON "KnowledgeBaseItemTicketCategory"("ticketCategoryId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseCategoryTicketCategory_ticketCategoryId_idx" ON "KnowledgeBaseCategoryTicketCategory"("ticketCategoryId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseTicketLink_itemId_idx" ON "KnowledgeBaseTicketLink"("itemId");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseTicketLink_ticketId_itemId_key" ON "KnowledgeBaseTicketLink"("ticketId", "itemId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseRelatedItem_relatedItemId_idx" ON "KnowledgeBaseRelatedItem"("relatedItemId");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseFeedback_itemId_userId_key" ON "KnowledgeBaseFeedback"("itemId", "userId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseUsageDaily_day_idx" ON "KnowledgeBaseUsageDaily"("day");

-- CreateIndex
CREATE INDEX "KnowledgeBaseUsageMark_day_idx" ON "KnowledgeBaseUsageMark"("day");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseSynonym_termKey_key" ON "KnowledgeBaseSynonym"("termKey");

-- CreateIndex
CREATE INDEX "KnowledgeBaseAuditLog_itemId_createdAt_idx" ON "KnowledgeBaseAuditLog"("itemId", "createdAt");

-- CreateIndex
CREATE INDEX "KnowledgeBaseAuditLog_entityType_entityId_idx" ON "KnowledgeBaseAuditLog"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "KnowledgeBaseAuditLog_createdAt_idx" ON "KnowledgeBaseAuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "KnowledgeBaseImportRun_sourceSha256_idx" ON "KnowledgeBaseImportRun"("sourceSha256");

-- CreateIndex
CREATE INDEX "KnowledgeBaseImportRun_createdAt_idx" ON "KnowledgeBaseImportRun"("createdAt");

-- CreateIndex
CREATE INDEX "KnowledgeBaseImportEntry_runId_outcome_idx" ON "KnowledgeBaseImportEntry"("runId", "outcome");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeBaseImportEntry_runId_entryIndex_key" ON "KnowledgeBaseImportEntry"("runId", "entryIndex");

-- AddForeignKey
ALTER TABLE "KnowledgeBaseCategory" ADD CONSTRAINT "KnowledgeBaseCategory_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "KnowledgeBaseCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "KnowledgeBaseCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_owningDepartmentId_fkey" FOREIGN KEY ("owningDepartmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_responsibleUserId_fkey" FOREIGN KEY ("responsibleUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_publishedVersionId_fkey" FOREIGN KEY ("publishedVersionId") REFERENCES "KnowledgeBaseItemVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItem" ADD CONSTRAINT "KnowledgeBaseItem_sourceTicketId_fkey" FOREIGN KEY ("sourceTicketId") REFERENCES "Ticket"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItemVersion" ADD CONSTRAINT "KnowledgeBaseItemVersion_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItemVersion" ADD CONSTRAINT "KnowledgeBaseItemVersion_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "KnowledgeBaseFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItemVersion" ADD CONSTRAINT "KnowledgeBaseItemVersion_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseFile" ADD CONSTRAINT "KnowledgeBaseFile_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseFile" ADD CONSTRAINT "KnowledgeBaseFile_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseVersionAttachment" ADD CONSTRAINT "KnowledgeBaseVersionAttachment_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "KnowledgeBaseItemVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseVersionAttachment" ADD CONSTRAINT "KnowledgeBaseVersionAttachment_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "KnowledgeBaseFile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseDocumentPage" ADD CONSTRAINT "KnowledgeBaseDocumentPage_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "KnowledgeBaseItemVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItemTicketCategory" ADD CONSTRAINT "KnowledgeBaseItemTicketCategory_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseItemTicketCategory" ADD CONSTRAINT "KnowledgeBaseItemTicketCategory_ticketCategoryId_fkey" FOREIGN KEY ("ticketCategoryId") REFERENCES "TicketCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseCategoryTicketCategory" ADD CONSTRAINT "KnowledgeBaseCategoryTicketCategory_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "KnowledgeBaseCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseCategoryTicketCategory" ADD CONSTRAINT "KnowledgeBaseCategoryTicketCategory_ticketCategoryId_fkey" FOREIGN KEY ("ticketCategoryId") REFERENCES "TicketCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseTicketLink" ADD CONSTRAINT "KnowledgeBaseTicketLink_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseTicketLink" ADD CONSTRAINT "KnowledgeBaseTicketLink_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseTicketLink" ADD CONSTRAINT "KnowledgeBaseTicketLink_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "KnowledgeBaseItemVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseTicketLink" ADD CONSTRAINT "KnowledgeBaseTicketLink_linkedById_fkey" FOREIGN KEY ("linkedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseRelatedItem" ADD CONSTRAINT "KnowledgeBaseRelatedItem_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseRelatedItem" ADD CONSTRAINT "KnowledgeBaseRelatedItem_relatedItemId_fkey" FOREIGN KEY ("relatedItemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseFeedback" ADD CONSTRAINT "KnowledgeBaseFeedback_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseFeedback" ADD CONSTRAINT "KnowledgeBaseFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseFeedback" ADD CONSTRAINT "KnowledgeBaseFeedback_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "KnowledgeBaseItemVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseUsageDaily" ADD CONSTRAINT "KnowledgeBaseUsageDaily_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "KnowledgeBaseItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseAuditLog" ADD CONSTRAINT "KnowledgeBaseAuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseImportRun" ADD CONSTRAINT "KnowledgeBaseImportRun_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeBaseImportEntry" ADD CONSTRAINT "KnowledgeBaseImportEntry_runId_fkey" FOREIGN KEY ("runId") REFERENCES "KnowledgeBaseImportRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ─── Integrity objects Prisma cannot express ────────────────────────────────

-- Category names are unique per parent (root = ''), case/accent-insensitive
-- via the application-computed nameKey.
CREATE UNIQUE INDEX "KnowledgeBaseCategory_parent_nameKey_key"
  ON "KnowledgeBaseCategory" (COALESCE("parentId", ''), "nameKey");

-- A category can never be its own parent (deeper cycles are rejected in
-- lib/knowledge-base/category-service.ts inside a locked transaction).
ALTER TABLE "KnowledgeBaseCategory"
  ADD CONSTRAINT "KnowledgeBaseCategory_not_self_parent" CHECK ("parentId" IS NULL OR "parentId" <> "id");

-- At most one open (DRAFT / IN_REVIEW) version and one PUBLISHED version per
-- item — concurrent "new version" / "publish" requests cannot both succeed.
CREATE UNIQUE INDEX "KnowledgeBaseItemVersion_one_open_per_item"
  ON "KnowledgeBaseItemVersion" ("itemId") WHERE "status" IN ('DRAFT', 'IN_REVIEW');
CREATE UNIQUE INDEX "KnowledgeBaseItemVersion_one_published_per_item"
  ON "KnowledgeBaseItemVersion" ("itemId") WHERE "status" = 'PUBLISHED';

ALTER TABLE "KnowledgeBaseRelatedItem"
  ADD CONSTRAINT "KnowledgeBaseRelatedItem_not_self" CHECK ("itemId" <> "relatedItemId");

ALTER TABLE "KnowledgeBaseFeedback"
  ADD CONSTRAINT "KnowledgeBaseFeedback_comment_length" CHECK ("comment" IS NULL OR char_length("comment") <= 2000);

-- ─── Full-text search ───────────────────────────────────────────────────────
-- tsvectors are built from accent-stripped, lower-cased text (normalized in
-- the application) with BOTH the 'greek' configuration (Greek Snowball
-- stemming; Latin words use the English stemmer) and 'simple' (exact
-- tokens). See lib/knowledge-base/search-service.ts.
CREATE INDEX "KnowledgeBaseItemVersion_searchVector_idx"
  ON "KnowledgeBaseItemVersion" USING GIN ("searchVector");
CREATE INDEX "KnowledgeBaseDocumentPage_searchVector_idx"
  ON "KnowledgeBaseDocumentPage" USING GIN ("searchVector");

-- Typo tolerance (optional): pg_trgm is a trusted contrib extension shipped
-- with the official postgres images. If it cannot be created, search falls
-- back to full-text + prefix matching only (detected at runtime).
DO $$
BEGIN
  BEGIN
    CREATE EXTENSION IF NOT EXISTS pg_trgm;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'pg_trgm unavailable (%): Knowledge Base typo tolerance disabled', SQLERRM;
  END;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS "KnowledgeBaseItemVersion_searchTitleNorm_trgm_idx" ON "KnowledgeBaseItemVersion" USING GIN ("searchTitleNorm" gin_trgm_ops)';
  END IF;
END
$$;

-- ─── Permissions (ADMIN only; owner enables per role) ───────────────────────
INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'knowledgeBase.create', 'Create Knowledge Base documents, articles and FAQs (drafts).', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.edit', 'Edit Knowledge Base drafts and create new versions of published items.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.review', 'Review submitted Knowledge Base versions and return them for changes.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.publish', 'Publish Knowledge Base versions.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.archive', 'Archive and restore Knowledge Base items.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.manageCategories', 'Manage the Knowledge Base category catalogue (global).', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.manageMappings', 'Manage Knowledge Base to Ticket Category associations.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.import', 'Import Knowledge Base document collections (global).', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.linkTicket', 'Link and unlink Knowledge Base items to/from Tickets the user can access.', 'knowledgeBase', now(), now()),
(gen_random_uuid()::text, 'knowledgeBase.viewAnalytics', 'View Knowledge Base usage analytics (global).', 'knowledgeBase', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" LIKE 'knowledgeBase.%'
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
