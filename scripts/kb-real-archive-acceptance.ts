/**
 * Real-archive acceptance gate for the Knowledge Base import (§31). Run ONLY
 * inside a disposable database with a temporary UPLOAD_DIR:
 *
 *   UPLOAD_DIR=$(mktemp -d) KB_ACCEPTANCE_ZIP="/path/knowledge base.zip" \
 *   KB_ACCEPTANCE_OUT=/tmp/out KB_ACCEPTANCE_SHA=/tmp/independent-sha.json \
 *   node --env-file=.env --import tsx scripts/run-in-disposable-db.ts kb-real-archive-acceptance
 *
 * KB_ACCEPTANCE_SHA (optional): JSON [{sha,size}] computed independently
 * from the archive (e.g. with Python zipfile) to prove byte identity.
 * Writes the reviewable preview manifest to KB_ACCEPTANCE_OUT. Never commit
 * the archive or its extracted content. Refuses to run against a
 * non-disposable database.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { check, section, summary, initKbHarness, call, makeFixtures } from "./kb-test-harness";
import { cleanupKbStorage } from "./kb-test-harness";

async function main() {
  const dbName = new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.slice(1);
  if (!dbName.startsWith("kinsen_disposable_")) { console.error("Refusing: not a disposable database."); process.exit(2); }
  const zip = process.env.KB_ACCEPTANCE_ZIP;
  const out = process.env.KB_ACCEPTANCE_OUT;
  if (!zip || !out || !process.env.UPLOAD_DIR) { console.error("KB_ACCEPTANCE_ZIP, KB_ACCEPTANCE_OUT and UPLOAD_DIR are required."); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });

  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "KBACC");
  const svc = await import("@/lib/knowledge-base/import-service");
  const storage = await import("@/lib/knowledge-base/storage");
  const search = await import("@/app/api/knowledge-base/search/route");
  const files = await import("@/app/api/knowledge-base/files/[fileId]/route");
  const itemRoute = await import("@/app/api/knowledge-base/items/[id]/route");
  const recs = await import("@/app/api/knowledge-base/recommendations/route");
  const cats = await import("@/lib/knowledge-base/category-service");

  const admin = await fx.mkUser("admin", fx.Role.ADMIN);
  const director = await fx.mkUser("director", fx.Role.DIRECTOR);
  const plain = await fx.mkUser("plain"); // no membership, no Ticket rights
  const coA = await fx.mkCompany("A"); const coB = await fx.mkCompany("B");
  const dA = await fx.mkDept("DA", coA.id); const dB = await fx.mkDept("DB", coB.id);
  const memberA = await fx.mkUser("memberA"); await fx.member(memberA.id, dA.id, null);
  const memberAB = await fx.mkUser("memberAB"); await fx.member(memberAB.id, dA.id, null); await fx.member(memberAB.id, dB.id, null);
  const readers = { admin, director, plain, memberA, memberAB };

  // ── preview ───────────────────────────────────────────────────────────────
  section("preview");
  const run = await svc.createImportRunFromFile(admin, zip, path.basename(zip));
  await svc.previewImportRun(admin, run.id);
  const pr = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: run.id } });
  const s = pr.summary as any;
  const entries = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId: run.id }, orderBy: { entryIndex: "asc" } });
  fs.writeFileSync(path.join(out, "preview-summary.json"), JSON.stringify({ sourceFilename: pr.sourceFilename, sourceSize: pr.sourceSize, sourceSha256: pr.sourceSha256, ...s }, null, 2));
  const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const cols = ["entryIndex", "proposedAction", "categoryPath", "fileName", "title", "relativePath", "mimeType", "sizeBytes", "pageCount", "sha256", "extractionStatus", "wasDecomposed", "notes", "validationErrors"] as const;
  fs.writeFileSync(path.join(out, "preview-manifest.csv"), "﻿" + [cols.join(","), ...entries.map((e: any) => cols.map((c) => csvCell(Array.isArray(e[c]) ? e[c].join(" / ") : e[c])).join(","))].join("\n"));
  check("1. exactly 10 top-level categories", s.categoryCount === 10, s.categories);
  check("2. exactly 71 valid PDFs", s.validPdfs === 71 && s.actions.CREATE === 71, s.actions);
  const pdfEntries = entries.filter((e) => e.mimeType === "application/pdf");
  const others = entries.filter((e) => e.mimeType !== "application/pdf");
  check("3. every source entry accounted for (PDF → CREATE; everything else ignored metadata / directory)", pdfEntries.length === 71 && others.every((e) => e.proposedAction === "IGNORED_METADATA"), others.filter((e) => e.proposedAction !== "IGNORED_METADATA").map((e) => e.sourcePath));
  check("4. exactly 292 pages", s.totalPages === 292, s.totalPages);
  check("   all 71 extracted successfully", s.extraction.SUCCEEDED === 71, s.extraction);
  check("   no byte-identical duplicates", s.byteIdenticalDuplicates === 0);
  const fam = (s.versionFamilies as Array<{ files: string[] }>).find((f) => f.files.some((n) => n.normalize("NFC").includes("Backorder")));
  check("9. Backorder pair flagged as a possible version family (both kept, not merged)", !!fam && fam.files.length === 2, s.versionFamilies);
  const titles = pdfEntries.map((e) => e.title ?? "");
  check("6. titles are NFC, readable (no U+FFFD / mojibake) and Greek preserved", titles.every((t) => t && t === t.normalize("NFC") && !t.includes("�") && !/Î|Ï/.test(t)) && titles.some((t) => /[Ͱ-Ͽ]/.test(t)), titles.filter((t) => !t || t !== t.normalize("NFC")));
  check("   decomposed (NFD) source names detected and normalized", s.decomposedNames > 0, s.decomposedNames);
  check("   preview created no items", (await prisma.knowledgeBaseItem.count()) === 0);

  // ── apply + publish ───────────────────────────────────────────────────────
  section("apply (import and publish)");
  await svc.requestApply(admin, run.id, { publish: true });
  const t0 = Date.now();
  const res = await svc.processUntilDone(run.id);
  console.log(`  apply finished: ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const items = await prisma.knowledgeBaseItem.findMany({ include: { category: true, publishedVersion: { include: { file: true } } } });
  check("10. 71 Documents created and published", items.length === 71 && items.every((i) => i.status === "PUBLISHED" && i.type === "DOCUMENT" && i.publishedVersion), items.length);
  check("7. no metadata entry became an item", items.every((i) => !/^\._|\.DS_Store|__MACOSX/.test(i.publishedVersion?.file?.originalFilename ?? "")));
  check("   10 categories created with original names", (await prisma.knowledgeBaseCategory.count({ where: { parentId: null } })) === 10);
  const pages = await prisma.knowledgeBaseDocumentPage.count();
  check("   292 page records stored", pages === 292, pages);

  // byte identity
  section("byte identity");
  const indep = process.env.KB_ACCEPTANCE_SHA ? (JSON.parse(fs.readFileSync(process.env.KB_ACCEPTANCE_SHA, "utf8")) as Array<{ sha: string }>).map((x) => x.sha).sort() : null;
  const diskShas: string[] = [];
  let diskOk = true;
  for (const i of items) {
    const f = i.publishedVersion!.file!;
    const buf = await storage.readKbFile(f.storedPath);
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    diskShas.push(sha);
    if (sha !== f.sha256 || buf.length !== f.sizeBytes) diskOk = false;
  }
  check("5. stored files hash-identical to the archive bytes", diskOk && JSON.stringify([...diskShas].sort()) === JSON.stringify(pdfEntries.map((e) => e.sha256).sort()));
  if (indep) check("5. …and to an independent extraction of the archive (Python zipfile)", JSON.stringify([...diskShas].sort()) === JSON.stringify(indep));

  // universal visibility + downloads
  section("universal visibility and downloads");
  for (const [label, u] of Object.entries(readers)) {
    const r = await call(u, search.GET, "/api/knowledge-base/search?pageSize=50");
    const r2 = await call(u, search.GET, "/api/knowledge-base/search?pageSize=50&page=2");
    check(`11. ${label}: browses all 71 published Documents`, r.status === 200 && r.body.total === 71 && r.body.results.length + r2.body.results.length === 71, r.body?.total);
  }
  const tech = items.filter((i) => i.category.name.toLowerCase().includes("technical"));
  check("11. Technical and PowerUsers documents open for an ordinary user", tech.length === 3 && (await Promise.all(tech.map((i) => call(plain, itemRoute.GET, `/api/knowledge-base/items/${i.id}`, { params: { id: i.id } })))).every((r) => r.status === 200), tech.length);
  let dlOk = 0;
  for (const i of items) {
    const f = i.publishedVersion!.file!;
    const r = await call(plain, files.GET, `/api/knowledge-base/files/${f.id}?download=1`, { params: { fileId: f.id }, bytes: true });
    if (r.status === 200 && crypto.createHash("sha256").update(r.bytes!).digest("hex") === f.sha256) dlOk++;
  }
  check("14. every download (ordinary user) returns the original bytes", dlOk === 71, dlOk);
  check("    unauthenticated download refused", (await call(null, files.GET, `/api/knowledge-base/files/${items[0].publishedVersion!.fileId}`, { params: { fileId: items[0].publishedVersion!.fileId! }, bytes: true })).status === 401);

  // Greek content search with page hits
  section("Greek content search and page-level hits");
  const sampled: Array<{ title: string; word: string; page: number; found: boolean; pageOk: boolean }> = [];
  const multi = items.filter((i) => (i.publishedVersion?.pageCount ?? 0) >= 2).slice(0, 20);
  for (const i of multi) {
    const pg = await prisma.knowledgeBaseDocumentPage.findFirst({ where: { versionId: i.publishedVersionId!, pageNumber: { gte: 2 } }, orderBy: { pageNumber: "asc" } });
    const words = (pg?.text ?? "").match(/[Ͱ-Ͽἀ-῿]{9,}/g) ?? [];
    if (!pg || !words.length) continue;
    const word = words.sort((a, b) => b.length - a.length)[0]!;
    const r = await call(plain, search.GET, `/api/knowledge-base/search?pageSize=50&q=${encodeURIComponent(word)}`);
    const hit = (r.body?.results ?? []).find((x: any) => x.id === i.id);
    const pc = i.publishedVersion!.pageCount ?? 0;
    sampled.push({ title: i.publishedVersion!.title, word, page: pg.pageNumber, found: !!hit, pageOk: !!hit && hit.pageHits.length > 0 && hit.pageHits.every((h: any) => h.pageNumber >= 1 && h.pageNumber <= pc) && hit.pageHits.some((h: any) => h.pageNumber === pg.pageNumber) });
  }
  fs.writeFileSync(path.join(out, "search-samples.json"), JSON.stringify(sampled.map(({ title, page, found, pageOk }) => ({ title, page, found, pageOk })), null, 2));
  check(`12. Greek words taken from page ≥2 text find their Document (${sampled.length} samples)`, sampled.length >= 10 && sampled.every((x) => x.found), sampled.filter((x) => !x.found).map((x) => x.title));
  check("13. page-level hits are valid page numbers and include the source page", sampled.every((x) => x.pageOk), sampled.filter((x) => !x.pageOk).map((x) => `${x.title} p${x.page}`));
  for (const q of ["Backorder", "παραγγελία", "παραγγελια", "ΠΑΡΑΓΓΕΛΙΑ"]) {
    const r = await call(plain, search.GET, `/api/knowledge-base/search?pageSize=50&q=${encodeURIComponent(q)}`);
    check(`12. "${q}" returns results`, r.status === 200 && r.body.total > 0, r.body?.total);
  }
  const back = await call(plain, search.GET, `/api/knowledge-base/search?pageSize=50&q=Backorder`);
  check("12. both Backorder documents are searchable", items.filter((i) => i.publishedVersion!.title.includes("Backorder")).every((i) => back.body.results.some((x: any) => x.id === i.id)));

  // recommendation mapping
  section("recommendation mapping with imported Documents");
  const inv = await prisma.knowledgeBaseCategory.findFirstOrThrow({ where: { parentId: null, name: "Inventory" } });
  const tc = await prisma.ticketCategory.create({ data: { name: "Stock question", departmentId: dA.id } });
  await cats.addCategoryMappings(admin, [inv.id], [tc.id], true);
  const rr = await call(plain, recs.POST, "/api/knowledge-base/recommendations", { body: { departmentId: dA.id, ticketCategoryId: tc.id } });
  const invIds = new Set(items.filter((i) => i.categoryId === inv.id).map((i) => i.id));
  check("15. a category-level mapping recommends imported Inventory Documents", rr.status === 200 && rr.body.results.length > 0 && rr.body.results.every((x: any) => invIds.has(x.id)), rr.body?.results?.length);
  await prisma.knowledgeBaseCategoryTicketCategory.deleteMany({ where: { ticketCategoryId: tc.id } });

  // idempotency
  section("idempotency (re-import of the same archive)");
  const counts = async () => ({ items: await prisma.knowledgeBaseItem.count(), versions: await prisma.knowledgeBaseItemVersion.count(), files: await prisma.knowledgeBaseFile.count(), pages: await prisma.knowledgeBaseDocumentPage.count(), cats: await prisma.knowledgeBaseCategory.count() });
  const before = await counts();
  const run2 = await svc.createImportRunFromFile(admin, zip, path.basename(zip));
  await svc.previewImportRun(admin, run2.id);
  const s2 = (await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: run2.id } })).summary as any;
  check("16. re-import preview: all 71 are SKIP_DUPLICATE, nothing to create", s2.actions.SKIP_DUPLICATE === 71 && s2.actions.CREATE === 0 && s2.actions.POTENTIAL_NEW_VERSION === 0 && s2.actions.CONFLICT === 0, s2.actions);
  try { await svc.requestApply(admin, run2.id, { publish: true }); await svc.processUntilDone(run2.id); } catch (e) { console.log(`  (apply of an all-duplicate run: ${(e as Error).message})`); }
  const after = await counts();
  check("16. re-import adds no item, version, file, page or category", JSON.stringify(before) === JSON.stringify(after), { before, after });
  const storedOnDisk = (await storage.listStoredKbFiles()).length;
  check("    no orphan files written by the re-import", storedOnDisk === after.files, { storedOnDisk, files: after.files });

  fs.writeFileSync(path.join(out, "result-counts.json"), JSON.stringify({ ...after, applyStatus: res.status }, null, 2));
  await cleanupKbStorage(prisma);
  summary();
}

main().catch((e) => { console.error(e); process.exit(1); });
