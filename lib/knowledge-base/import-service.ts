/**
 * Knowledge Base bulk import — ONE implementation used by both the operator
 * CLI (scripts/kb-import/cli.ts → dist/ops/kb-import.cjs) and the administration UI.
 *
 *   upload ─▶ UPLOADED ─▶ preview ─▶ PREVIEWED ─▶ apply ─▶ APPLYING ─▶ COMPLETED
 *                                                         (resumable)  └▶ COMPLETED_WITH_ERRORS (retry failed)
 *
 * Preview writes ONLY import-run/entry rows (never items, files or
 * categories). Apply re-verifies the stored archive's SHA-256 against the
 * previewed one, then processes entries one at a time, each claimed
 * atomically (PENDING → PROCESSING), so a crash leaves completed items valid
 * and the rest PENDING; a stale lease is re-taken by the next process call
 * (UI progress poll or CLI) — no new scheduler/sidecar. Items are
 * published only when the whole entry succeeded (file stored + verified,
 * text extracted SUCCEEDED, rows committed in one transaction).
 *
 * IDEMPOTENCY: each source file has a stable identity
 *   sourceKey = "zip:" + normalized relative path (category folders + filename)
 * plus its content hash. Re-importing an unchanged file → SKIP_DUPLICATE;
 * same path with different bytes → POTENTIAL_NEW_VERSION (applied only when
 * explicitly confirmed); identical bytes at another path → CONFLICT (review).
 * Item uniqueness is a database constraint (KnowledgeBaseItem.sourceKey).
 * Similar titles (e.g. a dated copy) are only FLAGGED — both files are kept.
 */
import "server-only";
import { createHash } from "crypto";
import { createReadStream } from "fs";
import { Prisma, type KnowledgeBaseImportAction } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import { type KbActor, KB_PERMISSION, hasKbGlobal } from "@/lib/knowledge-base/authz";
import { walkZipArchive, ZipArchiveError, DEFAULT_ZIP_LIMITS, type ZipEntryInfo } from "@/lib/knowledge-base/zip-reader";
import { extractPdfText, looksLikePdf } from "@/lib/knowledge-base/pdf-extract";
import { storeKbFile, resolveKbPath, streamImportArchive, copyImportArchive, deleteImportArchive, KbStorageError } from "@/lib/knowledge-base/storage";
import { indexVersion } from "@/lib/knowledge-base/search-service";
import { KbError, kbAudit } from "@/lib/knowledge-base/item-service";
import { cleanDisplayName, normalizeNameKey, versionFamilyKey } from "@/lib/knowledge-base/text-normalize";

import { MAX_BROWSER_IMPORT_ARCHIVE_BYTES, MAX_CLI_IMPORT_ARCHIVE_BYTES, browserImportTooLargeMessage } from "@/lib/knowledge-base/import-limits";

/** CLI / file-based import limit (unchanged). Browser uploads use MAX_BROWSER_IMPORT_ARCHIVE_BYTES. */
export const MAX_IMPORT_ARCHIVE_BYTES = MAX_CLI_IMPORT_ARCHIVE_BYTES;
const LEASE_MS = 120_000;

async function requireImporter(actor: KbActor) {
  if (!(await hasKbGlobal(actor, KB_PERMISSION.import))) throw new KbError("forbidden", "You do not have permission to import Knowledge Base content.", 403);
}

// ─── Upload ──────────────────────────────────────────────────────────────────

async function newRun(actor: KbActor, sourceFilename: string) {
  return prisma.knowledgeBaseImportRun.create({ data: { sourceFilename: cleanDisplayName(sourceFilename).slice(0, 255) || "archive.zip", sourceSha256: "", sourceSize: 0, createdById: actor.id } });
}

/**
 * Browser upload. The body has passed through middleware, so it is capped at
 * MAX_BROWSER_IMPORT_ARCHIVE_BYTES (below the middleware limit — see
 * import-limits.ts). When the client declared a Content-Length, the received
 * byte count must match it exactly.
 */
export async function createImportRunFromStream(actor: KbActor, body: AsyncIterable<Uint8Array>, sourceFilename: string, opts: { declaredBytes?: number | null } = {}) {
  await requireImporter(actor);
  const run = await newRun(actor, sourceFilename);
  let storedPath: string | null = null;
  try {
    const stored = await streamImportArchive(body, run.id, MAX_BROWSER_IMPORT_ARCHIVE_BYTES).catch((err) => {
      if (err instanceof KbStorageError && err.statusCode === 413) throw new KbError("too_large", browserImportTooLargeMessage(opts.declaredBytes), 413);
      throw err;
    });
    storedPath = stored.storedPath;
    if (opts.declaredBytes && stored.sizeBytes !== opts.declaredBytes) {
      throw new KbError("upload_incomplete", `The upload was incomplete: received ${stored.sizeBytes} of ${opts.declaredBytes} bytes. Please try again.`, 400);
    }
    const updated = await prisma.knowledgeBaseImportRun.update({ where: { id: run.id }, data: { archivePath: stored.storedPath, sourceSha256: stored.sha256, sourceSize: stored.sizeBytes } });
    await kbAudit(prisma, { entityType: "import", entityId: run.id, action: "import_uploaded", actorId: actor.id, metadata: { sourceFilename, size: stored.sizeBytes, sha256: stored.sha256 } });
    return updated;
  } catch (err) {
    if (storedPath) await deleteImportArchive(storedPath).catch(() => undefined);
    await prisma.knowledgeBaseImportRun.delete({ where: { id: run.id } }).catch(() => undefined);
    throw err;
  }
}

export async function createImportRunFromFile(actor: KbActor, filePath: string, sourceFilename: string) {
  await requireImporter(actor);
  const run = await newRun(actor, sourceFilename);
  try {
    const stored = await copyImportArchive(filePath, run.id, MAX_IMPORT_ARCHIVE_BYTES);
    const updated = await prisma.knowledgeBaseImportRun.update({ where: { id: run.id }, data: { archivePath: stored.storedPath, sourceSha256: stored.sha256, sourceSize: stored.sizeBytes } });
    await kbAudit(prisma, { entityType: "import", entityId: run.id, action: "import_uploaded", actorId: actor.id, metadata: { sourceFilename, size: stored.sizeBytes, sha256: stored.sha256, via: "cli" } });
    return updated;
  } catch (err) {
    await prisma.knowledgeBaseImportRun.delete({ where: { id: run.id } }).catch(() => undefined);
    throw err;
  }
}

// ─── Preview ─────────────────────────────────────────────────────────────────

type PlannedEntry = {
  entryIndex: number;
  sourcePath: string;
  rawNameHex: string;
  wasDecomposed: boolean;
  relativePath: string | null;
  fileName: string | null;
  title: string | null;
  categoryPath: string[];
  proposedAction: KnowledgeBaseImportAction;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  pageCount: number | null;
  extractionStatus: "NOT_APPLICABLE" | "SUCCEEDED" | "EMPTY" | "FAILED";
  extractionError: string | null;
  matchItemId: string | null;
  notes: string[];
  validationErrors: string[];
};

function archiveRoot(infos: ZipEntryInfo[]): string | null {
  const relevant = infos.filter((i) => i.kind === "file" || i.kind === "directory");
  if (!relevant.length) return null;
  const first = relevant[0].segments[0];
  // Strip a single wrapping folder only when everything is inside it AND it contains folders/files below.
  if (relevant.every((i) => i.segments[0] === first) && relevant.some((i) => i.kind === "file" && i.segments.length >= 3)) return first;
  return null;
}

export function sourceKeyFor(relativeSegments: string[]): string {
  return `zip:${relativeSegments.map((s) => normalizeNameKey(s)).join("/")}`;
}

function titleFromFilename(name: string): string {
  return cleanDisplayName(name.replace(/\.pdf$/i, "")).slice(0, 300);
}

async function latestFileHash(itemId: string): Promise<string | null> {
  const v = await prisma.knowledgeBaseItemVersion.findFirst({ where: { itemId, status: { not: "DISCARDED" } }, orderBy: { versionNumber: "desc" }, select: { file: { select: { sha256: true } } } });
  return v?.file?.sha256 ?? null;
}

export async function previewImportRun(actor: KbActor, runId: string): Promise<void> {
  await requireImporter(actor);
  const claimed = await prisma.knowledgeBaseImportRun.updateMany({ where: { id: runId, status: { in: ["UPLOADED", "PREVIEWED"] } }, data: { status: "PREVIEWING", error: null } });
  if (claimed.count !== 1) throw new KbError("invalid_state", "This import cannot be previewed in its current state.", 409);
  const run = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runId } });
  const abs = run.archivePath ? resolveKbPath(run.archivePath) : null;
  try {
    if (!abs) throw new KbError("archive_missing", "The uploaded archive is no longer available.", 409);
    const planned = await planArchive(abs);
    await prisma.$transaction(async (tx) => {
      await tx.knowledgeBaseImportEntry.deleteMany({ where: { runId } });
      for (let i = 0; i < planned.entries.length; i += 200) {
        await tx.knowledgeBaseImportEntry.createMany({ data: planned.entries.slice(i, i + 200).map((e) => ({ runId, ...e })) });
      }
      await tx.knowledgeBaseImportRun.update({ where: { id: runId }, data: { status: "PREVIEWED", previewedAt: new Date(), summary: planned.summary as Prisma.InputJsonValue } });
    }, { timeout: 120_000 });
    await kbAudit(prisma, { entityType: "import", entityId: runId, action: "import_previewed", actorId: actor.id, metadata: planned.summary as Prisma.InputJsonValue });
  } catch (err) {
    const message = err instanceof ZipArchiveError || err instanceof KbError ? err.message : `Preview failed: ${err instanceof Error ? err.message : String(err)}`;
    await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { status: "FAILED", error: message.slice(0, 2000) } });
    throw err instanceof KbError ? err : new KbError("preview_failed", message, 422);
  }
}

/** Pure planning over an archive on disk (no writes). Exported for tests. */
export async function planArchive(absPath: string) {
  const infos = await walkZipArchive(absPath, null, DEFAULT_ZIP_LIMITS);
  const root = archiveRoot(infos);
  const strip = (segs: string[]) => (root && segs[0] === root ? segs.slice(1) : segs);
  const entries: PlannedEntry[] = [];
  const byIndex = new Map<number, PlannedEntry>();
  for (const info of infos) {
    if (info.kind === "directory") continue;
    const rel = info.kind === "invalid" ? null : strip(info.segments);
    const e: PlannedEntry = {
      entryIndex: info.index,
      sourcePath: info.name || `(undecodable name #${info.index})`,
      rawNameHex: info.rawNameHex.slice(0, 2000),
      wasDecomposed: info.wasDecomposed,
      relativePath: rel ? rel.join("/") : null,
      fileName: rel ? rel[rel.length - 1] : null,
      title: null,
      categoryPath: rel ? rel.slice(0, -1) : [],
      proposedAction: "INVALID",
      mimeType: null,
      sizeBytes: info.uncompressedSize,
      sha256: null,
      pageCount: null,
      extractionStatus: "NOT_APPLICABLE",
      extractionError: null,
      matchItemId: null,
      notes: [],
      validationErrors: [],
    };
    if (info.kind === "ignored_metadata") {
      e.proposedAction = "IGNORED_METADATA";
      e.notes.push(info.reason ?? "Metadata");
    } else if (info.kind === "invalid") {
      e.validationErrors.push(info.reason ?? "Invalid entry");
    } else if (!/\.pdf$/i.test(info.name)) {
      e.validationErrors.push("Unsupported file type (only PDF documents are imported).");
    } else if (!rel || rel.length < 2) {
      e.validationErrors.push("The file is not inside a category folder.");
    } else {
      e.proposedAction = "CREATE"; // refined below once the bytes are read
      e.title = titleFromFilename(rel[rel.length - 1]);
    }
    entries.push(e);
    byIndex.set(info.index, e);
  }

  // Second pass: read, hash, extract every candidate PDF.
  await walkZipArchive(absPath, async (info, read) => {
    const e = byIndex.get(info.index);
    if (!e || e.proposedAction !== "CREATE") return;
    const buf = await read();
    e.sizeBytes = buf.length;
    e.sha256 = createHash("sha256").update(buf).digest("hex");
    if (!looksLikePdf(buf)) {
      e.proposedAction = "INVALID";
      e.validationErrors.push("The file is not a valid PDF (missing %PDF- header).");
      return;
    }
    e.mimeType = "application/pdf";
    const ex = await extractPdfText(buf);
    e.pageCount = ex.pageCount || null;
    e.extractionStatus = ex.status;
    e.extractionError = ex.error;
    if (ex.status === "FAILED") {
      e.proposedAction = "INVALID";
      e.validationErrors.push(ex.error ?? "The PDF could not be parsed.");
    } else if (ex.status === "EMPTY") {
      e.notes.push("No extractable text — will be imported as a Draft only (cannot be auto-published).");
    }
  }, DEFAULT_ZIP_LIMITS);

  // Duplicates inside the archive, existing items, related-version families.
  const firstByHash = new Map<string, PlannedEntry>();
  const candidates = entries.filter((e) => e.proposedAction === "CREATE");
  for (const e of candidates) {
    const relSegs = e.relativePath!.split("/");
    const key = sourceKeyFor(relSegs);
    const existing = await prisma.knowledgeBaseItem.findUnique({ where: { sourceKey: key }, select: { id: true } });
    if (existing) {
      e.matchItemId = existing.id;
      const h = await latestFileHash(existing.id);
      if (h === e.sha256) {
        e.proposedAction = "SKIP_DUPLICATE";
        e.notes.push("Already imported (same source path and identical content).");
      } else {
        e.proposedAction = "POTENTIAL_NEW_VERSION";
        e.notes.push("Same source path as an existing item but different content — confirm to import as a new version.");
      }
      continue;
    }
    const dupInArchive = firstByHash.get(e.sha256!);
    if (dupInArchive) {
      e.proposedAction = "CONFLICT";
      e.notes.push(`Byte-identical to "${dupInArchive.relativePath}" in this archive — review required.`);
      continue;
    }
    firstByHash.set(e.sha256!, e);
    const sameBytes = await prisma.knowledgeBaseFile.findFirst({ where: { sha256: e.sha256!, kind: "DOCUMENT_PDF" }, select: { itemId: true } });
    if (sameBytes?.itemId) {
      e.proposedAction = "CONFLICT";
      e.matchItemId = sameBytes.itemId;
      e.notes.push("Byte-identical to an existing Knowledge Base document at a different source path — review required.");
    }
  }
  const families = new Map<string, PlannedEntry[]>();
  for (const e of entries) {
    if (!e.title || (e.proposedAction !== "CREATE" && e.proposedAction !== "POTENTIAL_NEW_VERSION" && e.proposedAction !== "SKIP_DUPLICATE")) continue;
    const fk = `${e.categoryPath.map(normalizeNameKey).join("/")}|${versionFamilyKey(e.title)}`;
    families.set(fk, [...(families.get(fk) ?? []), e]);
  }
  const versionFamilies: Array<{ category: string; files: string[] }> = [];
  for (const group of families.values()) {
    if (group.length < 2) continue;
    versionFamilies.push({ category: group[0].categoryPath.join(" / "), files: group.map((g) => g.fileName ?? "") });
    for (const g of group) g.notes.push(`Possibly related version of: ${group.filter((o) => o !== g).map((o) => `"${o.fileName}"`).join(", ")} — both are kept; not merged.`);
  }

  const count = (a: KnowledgeBaseImportAction) => entries.filter((e) => e.proposedAction === a).length;
  const pdfs = entries.filter((e) => e.mimeType === "application/pdf" && e.proposedAction !== "INVALID");
  const categories = new Map<string, number>();
  for (const e of pdfs) {
    const top = e.categoryPath[0];
    if (top) categories.set(top, (categories.get(top) ?? 0) + 1);
  }
  const summary = {
    archiveRoot: root,
    totalEntries: infos.length,
    directories: infos.filter((i) => i.kind === "directory").length,
    validPdfs: pdfs.length,
    totalPages: pdfs.reduce((s, e) => s + (e.pageCount ?? 0), 0),
    totalBytes: pdfs.reduce((s, e) => s + (e.sizeBytes ?? 0), 0),
    categories: [...categories.entries()].map(([name, files]) => ({ name, files })),
    categoryCount: categories.size,
    subcategories: [...new Set(pdfs.filter((e) => e.categoryPath.length > 1).map((e) => e.categoryPath.join(" / ")))],
    actions: {
      CREATE: count("CREATE"),
      SKIP_DUPLICATE: count("SKIP_DUPLICATE"),
      POTENTIAL_NEW_VERSION: count("POTENTIAL_NEW_VERSION"),
      CONFLICT: count("CONFLICT"),
      INVALID: count("INVALID"),
      IGNORED_METADATA: count("IGNORED_METADATA"),
    },
    extraction: {
      SUCCEEDED: pdfs.filter((e) => e.extractionStatus === "SUCCEEDED").length,
      EMPTY: pdfs.filter((e) => e.extractionStatus === "EMPTY").length,
    },
    decomposedNames: entries.filter((e) => e.wasDecomposed && e.proposedAction !== "IGNORED_METADATA").length,
    byteIdenticalDuplicates: entries.filter((e) => e.proposedAction === "CONFLICT" && e.notes.some((n) => n.startsWith("Byte-identical"))).length,
    versionFamilies,
  };
  return { entries, summary };
}

// ─── Apply ───────────────────────────────────────────────────────────────────

async function hashFile(abs: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(abs)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export async function requestApply(actor: KbActor, runId: string, opts: { publish: boolean; confirmNewVersionEntryIds?: string[] }): Promise<void> {
  await requireImporter(actor);
  if (opts.publish && !(await hasKbGlobal(actor, KB_PERMISSION.publish))) {
    throw new KbError("forbidden", "Import and Publish requires both the import and the (global) publish permission.", 403);
  }
  const run = await prisma.knowledgeBaseImportRun.findUnique({ where: { id: runId } });
  if (!run) throw new KbError("not_found", "Import not found.", 404);
  if (run.status !== "PREVIEWED") throw new KbError("invalid_state", "Only a previewed import can be applied.", 409);
  const abs = run.archivePath ? resolveKbPath(run.archivePath) : null;
  if (!abs) throw new KbError("archive_missing", "The uploaded archive is no longer available.", 409);
  // Revalidate the source identity: the bytes applied are exactly the bytes previewed.
  if ((await hashFile(abs)) !== run.sourceSha256) throw new KbError("source_changed", "The stored archive no longer matches the previewed archive. Upload and preview again.", 409);
  const confirm = new Set(opts.confirmNewVersionEntryIds ?? []);
  await prisma.$transaction(async (tx) => {
    const ok = await tx.knowledgeBaseImportRun.updateMany({ where: { id: runId, status: "PREVIEWED" }, data: { status: "APPLYING", publishOnImport: opts.publish, appliedById: actor.id, applyRequestedAt: new Date(), leaseUntil: null } });
    if (ok.count !== 1) throw new KbError("invalid_state", "This import is already being applied.", 409);
    if (confirm.size) await tx.knowledgeBaseImportEntry.updateMany({ where: { runId, id: { in: [...confirm] }, proposedAction: "POTENTIAL_NEW_VERSION" }, data: { confirmNewVersion: true } });
    await tx.knowledgeBaseImportEntry.updateMany({ where: { runId, proposedAction: "CREATE" }, data: { outcome: "PENDING" } });
    await tx.knowledgeBaseImportEntry.updateMany({ where: { runId, proposedAction: "POTENTIAL_NEW_VERSION", confirmNewVersion: true }, data: { outcome: "PENDING" } });
    await tx.knowledgeBaseImportEntry.updateMany({
      where: { runId, OR: [{ proposedAction: { in: ["SKIP_DUPLICATE", "CONFLICT", "INVALID", "IGNORED_METADATA"] } }, { proposedAction: "POTENTIAL_NEW_VERSION", confirmNewVersion: false }] },
      data: { outcome: "NOT_APPLICABLE" },
    });
    await kbAudit(tx, { entityType: "import", entityId: runId, action: "import_apply_requested", actorId: actor.id, metadata: { publish: opts.publish, confirmedNewVersions: [...confirm] } });
  });
}

/** Resets FAILED entries of a finished run back to PENDING and resumes. */
export async function retryFailed(actor: KbActor, runId: string): Promise<void> {
  await requireImporter(actor);
  await prisma.$transaction(async (tx) => {
    const ok = await tx.knowledgeBaseImportRun.updateMany({ where: { id: runId, status: "COMPLETED_WITH_ERRORS" }, data: { status: "APPLYING", leaseUntil: null, finishedAt: null } });
    if (ok.count !== 1) throw new KbError("invalid_state", "Only an import completed with errors can be retried.", 409);
    await tx.knowledgeBaseImportEntry.updateMany({ where: { runId, outcome: "FAILED" }, data: { outcome: "PENDING", outcomeMessage: null } });
    await kbAudit(tx, { entityType: "import", entityId: runId, action: "import_retry_failed", actorId: actor.id });
  });
}

export async function cancelImportRun(actor: KbActor, runId: string): Promise<void> {
  await requireImporter(actor);
  const run = await prisma.knowledgeBaseImportRun.findUnique({ where: { id: runId } });
  if (!run) throw new KbError("not_found", "Import not found.", 404);
  if (!["UPLOADED", "PREVIEWED", "FAILED", "COMPLETED_WITH_ERRORS"].includes(run.status)) throw new KbError("invalid_state", "This import cannot be cancelled in its current state.", 409);
  await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { status: "CANCELLED", finishedAt: new Date() } });
  await deleteImportArchive(run.archivePath);
  await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { archivePath: null } });
  await kbAudit(prisma, { entityType: "import", entityId: runId, action: "import_cancelled", actorId: actor.id });
}

async function findOrCreateCategoryPath(tx: Prisma.TransactionClient, path: string[]): Promise<string> {
  let parentId: string | null = null;
  for (const rawName of path) {
    const name = cleanDisplayName(rawName).slice(0, 120);
    const nameKey = normalizeNameKey(name);
    const found: { id: string } | null = await tx.knowledgeBaseCategory.findFirst({ where: { parentId, nameKey }, select: { id: true } });
    if (found) {
      parentId = found.id;
      continue;
    }
    // ON CONFLICT on the expression index: a concurrent import may create the same category.
    const maxOrder = await tx.knowledgeBaseCategory.aggregate({ where: { parentId }, _max: { sortOrder: true } });
    const id = `kbc${createHash("sha1").update(`${parentId ?? ""}/${nameKey}`).digest("hex").slice(0, 22)}`;
    await tx.$executeRaw`
      INSERT INTO "KnowledgeBaseCategory" ("id", "name", "nameKey", "parentId", "sortOrder", "isActive", "createdAt", "updatedAt")
      VALUES (${id}, ${name}, ${nameKey}, ${parentId}, ${(maxOrder._max.sortOrder ?? -1) + 1}, true, now(), now())
      ON CONFLICT DO NOTHING`;
    const after: { id: string } = await tx.knowledgeBaseCategory.findFirstOrThrow({ where: { parentId, nameKey }, select: { id: true } });
    parentId = after.id;
  }
  return parentId!;
}

async function loadApplier(userId: string | null): Promise<KbActor | null> {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, customRoleId: true, isActive: true } });
  return u && u.isActive ? { id: u.id, role: u.role, customRoleId: u.customRoleId } : null;
}

export type ProcessResult = { status: string; processed: number; remaining: number; leased: boolean };

/**
 * Processes PENDING entries of an APPLYING run within `maxMs`. Safe to call
 * concurrently/repeatedly: only the holder of the lease processes; a stale
 * lease (crashed worker) is taken over and its in-flight entries retried.
 */
export async function processImportRun(runId: string, opts: { maxMs?: number } = {}): Promise<ProcessResult> {
  const deadline = Date.now() + (opts.maxMs ?? 45_000);
  const leaseUntil = new Date(Date.now() + LEASE_MS);
  const got = await prisma.knowledgeBaseImportRun.updateMany({
    where: { id: runId, status: "APPLYING", OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
    data: { leaseUntil },
  });
  const remainingCount = () => prisma.knowledgeBaseImportEntry.count({ where: { runId, outcome: { in: ["PENDING", "PROCESSING"] } } });
  if (got.count !== 1) {
    const r = await prisma.knowledgeBaseImportRun.findUnique({ where: { id: runId }, select: { status: true } });
    return { status: r?.status ?? "UNKNOWN", processed: 0, remaining: await remainingCount(), leased: false };
  }
  const run = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runId } });
  // Whatever a crashed worker left mid-flight is retried (its transaction never committed).
  await prisma.knowledgeBaseImportEntry.updateMany({ where: { runId, outcome: "PROCESSING" }, data: { outcome: "PENDING" } });

  const applier = await loadApplier(run.appliedById);
  const canImport = applier ? await hasPermission(applier.role, KB_PERMISSION.import, applier.customRoleId) : false;
  const canPublish = applier && run.publishOnImport ? await hasPermission(applier.role, KB_PERMISSION.publish, applier.customRoleId) : false;
  if (!applier || !canImport) {
    await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { status: "FAILED", error: "The user who requested this import is no longer authorized to import.", leaseUntil: null, finishedAt: new Date() } });
    return { status: "FAILED", processed: 0, remaining: await remainingCount(), leased: true };
  }
  const abs = run.archivePath ? resolveKbPath(run.archivePath) : null;
  let processed = 0;
  try {
    if (!abs) throw new Error("The stored archive is missing.");
    const pending = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId, outcome: "PENDING" }, select: { entryIndex: true } });
    const wanted = new Set(pending.map((p) => p.entryIndex));
    if (wanted.size) {
      await walkZipArchive(abs, async (info, read) => {
        if (!wanted.has(info.index) || Date.now() > deadline) return;
        const entry = await prisma.knowledgeBaseImportEntry.findUnique({ where: { runId_entryIndex: { runId, entryIndex: info.index } } });
        if (!entry || entry.outcome !== "PENDING") return;
        const claim = await prisma.knowledgeBaseImportEntry.updateMany({ where: { id: entry.id, outcome: "PENDING" }, data: { outcome: "PROCESSING" } });
        if (claim.count !== 1) return;
        try {
          const buf = await read();
          const sha = createHash("sha256").update(buf).digest("hex");
          if (sha !== entry.sha256) throw new Error("The file content differs from the previewed content.");
          const result = await applyEntry(applier, entry, buf, canPublish);
          await prisma.knowledgeBaseImportEntry.update({ where: { id: entry.id }, data: { outcome: result.outcome, outcomeMessage: result.message, itemId: result.itemId, versionId: result.versionId, processedAt: new Date() } });
        } catch (err) {
          await prisma.knowledgeBaseImportEntry.update({ where: { id: entry.id }, data: { outcome: "FAILED", outcomeMessage: (err instanceof Error ? err.message : String(err)).slice(0, 1000), processedAt: new Date() } });
        }
        processed++;
        await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { leaseUntil: new Date(Date.now() + LEASE_MS) } });
      }, DEFAULT_ZIP_LIMITS);
    }
  } catch (err) {
    await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { error: `Processing interrupted: ${err instanceof Error ? err.message : String(err)}`.slice(0, 2000), leaseUntil: null } });
    return { status: "APPLYING", processed, remaining: await remainingCount(), leased: true };
  }
  const remaining = await remainingCount();
  if (remaining === 0) {
    const failed = await prisma.knowledgeBaseImportEntry.count({ where: { runId, outcome: "FAILED" } });
    const counts = await prisma.knowledgeBaseImportEntry.groupBy({ by: ["outcome"], where: { runId }, _count: { _all: true } });
    const status = failed ? "COMPLETED_WITH_ERRORS" : "COMPLETED";
    await prisma.knowledgeBaseImportRun.update({
      where: { id: runId },
      data: { status, leaseUntil: null, finishedAt: new Date(), ...(failed ? {} : { archivePath: null }), summary: { ...((run.summary as object) ?? {}), outcomes: Object.fromEntries(counts.map((c) => [c.outcome, c._count._all])) } },
    });
    if (!failed) await deleteImportArchive(run.archivePath);
    await kbAudit(prisma, { entityType: "import", entityId: runId, action: "import_finished", actorId: applier.id, metadata: { status, failed } });
    return { status, processed, remaining: 0, leased: true };
  }
  await prisma.knowledgeBaseImportRun.update({ where: { id: runId }, data: { leaseUntil: null } });
  return { status: "APPLYING", processed, remaining, leased: true };
}

type EntryRow = { id: string; runId: string; relativePath: string | null; fileName: string | null; title: string | null; categoryPath: string[]; proposedAction: KnowledgeBaseImportAction; matchItemId: string | null; sha256: string | null };

async function applyEntry(actor: KbActor, entry: EntryRow, buf: Buffer, publish: boolean): Promise<{ outcome: "CREATED" | "NEW_VERSION" | "SKIPPED"; message: string; itemId: string | null; versionId: string | null }> {
  const ex = await extractPdfText(buf);
  if (ex.status === "FAILED") throw new Error(ex.error ?? "PDF could not be parsed.");
  const relSegs = entry.relativePath!.split("/");
  const sourceKey = sourceKeyFor(relSegs);
  const autoPublish = publish && ex.status === "SUCCEEDED";

  if (entry.proposedAction === "CREATE") {
    const existing = await prisma.knowledgeBaseItem.findUnique({ where: { sourceKey }, select: { id: true } });
    if (existing) return { outcome: "SKIPPED", message: "Already imported by another run.", itemId: existing.id, versionId: null };
  }
  // File first (verified, immutable), rows second.
  const stored = await storeKbFile(buf, "application/pdf");
  const now = new Date();
  try {
    return await prisma.$transaction(async (tx) => {
      const categoryId = await findOrCreateCategoryPath(tx, entry.categoryPath);
      let itemId: string;
      let versionNumber = 1;
      if (entry.proposedAction === "POTENTIAL_NEW_VERSION") {
        if (!entry.matchItemId) throw new Error("No matching item for the new version.");
        itemId = entry.matchItemId;
        await tx.$queryRaw`SELECT "id" FROM "KnowledgeBaseItem" WHERE "id" = ${itemId} FOR UPDATE`;
        const item = await tx.knowledgeBaseItem.findUniqueOrThrow({ where: { id: itemId } });
        if (item.archivedAt) throw new Error("The matching item is archived; restore it first.");
        const open = await tx.knowledgeBaseItemVersion.findFirst({ where: { itemId, status: { in: ["DRAFT", "IN_REVIEW"] } }, select: { id: true } });
        if (open) throw new Error("The matching item already has an open draft or review version.");
        versionNumber = ((await tx.knowledgeBaseItemVersion.aggregate({ where: { itemId }, _max: { versionNumber: true } }))._max.versionNumber ?? 0) + 1;
      } else {
        const item = await tx.knowledgeBaseItem.create({
          data: { type: "DOCUMENT", status: "DRAFT", categoryId, createdById: actor.id, sourceKey, sourceOriginalName: entry.fileName },
        });
        itemId = item.id;
      }
      const file = await tx.knowledgeBaseFile.create({
        data: { kind: "DOCUMENT_PDF", itemId, storedPath: stored.storedPath, originalFilename: entry.fileName ?? "document.pdf", mimeType: "application/pdf", sizeBytes: stored.sizeBytes, sha256: stored.sha256, uploadedById: actor.id },
      });
      const version = await tx.knowledgeBaseItemVersion.create({
        data: {
          itemId,
          versionNumber,
          status: "DRAFT",
          title: entry.title ?? titleFromFilename(entry.fileName ?? "Document"),
          fileId: file.id,
          pageCount: ex.pageCount,
          extractionStatus: ex.status,
          extractionError: ex.error,
          extractedAt: now,
          changeSummary: entry.proposedAction === "POTENTIAL_NEW_VERSION" ? `Imported new version from ${entry.relativePath}` : `Imported from ${entry.relativePath}`,
          authorId: actor.id,
        },
      });
      if (ex.pages.length) await tx.knowledgeBaseDocumentPage.createMany({ data: ex.pages.map((p) => ({ versionId: version.id, pageNumber: p.pageNumber, text: p.text })) });
      await indexVersion(tx, version.id);
      if (autoPublish) {
        const item = await tx.knowledgeBaseItem.findUniqueOrThrow({ where: { id: itemId } });
        if (item.publishedVersionId) await tx.knowledgeBaseItemVersion.update({ where: { id: item.publishedVersionId }, data: { status: "SUPERSEDED", supersededAt: now } });
        await tx.knowledgeBaseItemVersion.update({ where: { id: version.id }, data: { status: "PUBLISHED", publishedAt: now, publishedById: actor.id, reviewDecision: "APPROVED", reviewedAt: now, reviewedById: actor.id, reviewNote: "Published by approved bulk import." } });
        await tx.knowledgeBaseItem.update({ where: { id: itemId }, data: { publishedVersionId: version.id, status: "PUBLISHED", lastPublishedAt: now, firstPublishedAt: item.firstPublishedAt ?? now } });
      } else if (entry.proposedAction !== "POTENTIAL_NEW_VERSION") {
        await tx.knowledgeBaseItem.update({ where: { id: itemId }, data: { status: "DRAFT" } });
      }
      await kbAudit(tx, { entityType: "item", entityId: itemId, itemId, action: entry.proposedAction === "POTENTIAL_NEW_VERSION" ? "imported_new_version" : "imported", actorId: actor.id, metadata: { runId: entry.runId, entryId: entry.id, versionId: version.id, published: autoPublish } });
      return {
        outcome: entry.proposedAction === "POTENTIAL_NEW_VERSION" ? "NEW_VERSION" : "CREATED",
        message: autoPublish ? "Imported and published." : ex.status === "EMPTY" ? "Imported as Draft (no extractable text)." : "Imported as Draft.",
        itemId,
        versionId: version.id,
      } as const;
    }, { timeout: 60_000 });
  } catch (err) {
    // The verified file is now unreferenced; record it for reconciliation (files are never deleted automatically).
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const existing = await prisma.knowledgeBaseItem.findUnique({ where: { sourceKey }, select: { id: true } });
      if (existing) return { outcome: "SKIPPED", message: `Already imported by a concurrent run (unreferenced file ${stored.storedPath} left for reconciliation).`, itemId: existing.id, versionId: null };
    }
    throw new Error(`${err instanceof Error ? err.message : String(err)} (unreferenced file ${stored.storedPath} left for reconciliation)`);
  }
}

/** Runs apply processing to completion in-process (CLI). */
export async function processUntilDone(runId: string, onProgress?: (r: ProcessResult) => void): Promise<ProcessResult> {
  for (let i = 0; i < 10_000; i++) {
    const r = await processImportRun(runId, { maxMs: 60_000 });
    onProgress?.(r);
    if (r.status !== "APPLYING") return r;
    if (!r.leased) await new Promise((res) => setTimeout(res, 2000));
  }
  throw new Error("Import did not finish.");
}
