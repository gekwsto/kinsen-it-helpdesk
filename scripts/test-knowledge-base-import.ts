/**
 * Knowledge Base bulk import (synthetic archives built in code — never the
 * real source archive): ZIP safety, preview without content changes, NFC
 * names with provenance, macOS metadata ignored, nested sub-categories,
 * byte-identical preservation, page counts, extraction, duplicate and
 * version-family detection, re-import idempotency, changed-source new
 * versions, authorization, corrupt archives, interrupted / concurrent
 * processing, storage failure + retry, and source re-verification.
 * Runs in a disposable database (mode "isolated"); private UPLOAD_DIR.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
if (!process.env.UPLOAD_DIR || !process.env.UPLOAD_DIR.startsWith(os.tmpdir()) && !process.env.UPLOAD_DIR.startsWith("/private/tmp") && !process.env.UPLOAD_DIR.startsWith("/tmp")) {
  process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kb-import-uploads-"));
}
import { check, section, summary, initKbHarness, call, makeFixtures, type U } from "./kb-test-harness";
import { cleanupKbStorage } from "./kb-test-harness";
import { makePdf, makeZip } from "./kb-test-fixtures";

async function main() {
  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "KBI");
  const { Role } = fx;
  const svc = await import("@/lib/knowledge-base/import-service");
  const { kbRootDir, readKbFile } = await import("@/lib/knowledge-base/storage");
  const importsRoute = await import("@/app/api/knowledge-base/manage/imports/route");
  const importRoute = await import("@/app/api/knowledge-base/manage/imports/[id]/route");
  const files = await import("@/app/api/knowledge-base/files/[fileId]/route");
  const searchRoute = await import("@/app/api/knowledge-base/search/route");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-import-src-"));
  const writeZip = (name: string, buf: Buffer) => { const p = path.join(tmp, name); fs.writeFileSync(p, buf); return p; };

  const gImporter = await fx.mkRole("G_IMP", "GLOBAL", ["knowledgeBase.import"]);
  const gImpPub = await fx.mkRole("G_IMPPUB", "GLOBAL", ["knowledgeBase.import", "knowledgeBase.publish"]);
  const importer = await fx.mkUser("importer", Role.USER, gImporter.id);
  const impPub = await fx.mkUser("impPub", Role.USER, gImpPub.id);
  const requester = await fx.mkUser("requester");
  const admin = await fx.mkUser("admin", Role.ADMIN);

  // Synthetic source corpus
  const p1 = makePdf(["Ο πελάτης και η παραγγελία πώλησης", "Δεύτερη σελίδα"]);
  const p2 = makePdf(["Γραμμές Backorder ανοιχτών παραγγελιών"]);
  const p3 = makePdf(["Γραμμές Backorder ανοιχτών παραγγελιών - ενημέρωση", "Νέα οθόνη"]);
  const p4 = makePdf(["Workshop nested sub category guide", "Σελίδα 2", "Σελίδα 3"]);
  const p5 = makePdf(["Τεχνικές ρυθμίσεις PowerUsers"]);
  const nfd = (s: string) => s.normalize("NFD");
  const archive1 = makeZip([
    { name: "knowledge base/", dir: true },
    { name: "knowledge base/Sales/", dir: true },
    { name: nfd("knowledge base/Sales/Παραγγελία πώλησης.pdf"), data: p1 },
    { name: nfd("knowledge base/Sales/Γραμμές Backorder Ανοιχτών παραγγελιών.pdf"), data: p2 },
    { name: nfd("knowledge base/Sales/Γραμμές Backorder Ανοιχτών παραγγελιών (3-6-2026).pdf"), data: p3 },
    { name: "knowledge base/Workshop/Service/Nested guide.pdf", data: p4 },
    { name: "knowledge base/Technical and PowerUsers/Ρυθμίσεις.pdf", data: p5 },
    { name: "knowledge base/Technical and PowerUsers/Copy of Ρυθμίσεις.pdf", data: p5 },
    { name: "knowledge base/Sales/.DS_Store", data: Buffer.from("x") },
    { name: "__MACOSX/knowledge base/Sales/._Παραγγελία πώλησης.pdf", data: Buffer.from("x") },
    { name: "knowledge base/Sales/._hidden.pdf", data: Buffer.from("x") },
    { name: "knowledge base/Sales/readme.txt", data: Buffer.from("text") },
    { name: "knowledge base/Sales/broken.pdf", data: Buffer.from("not a pdf at all") },
    { name: "knowledge base/loose.pdf", data: p2 },
  ]);
  const zip1 = writeZip("kb1.zip", archive1);

  try {
    // ── authorization ──────────────────────────────────────────────────────
    section("authorization");
    const up = (u: U | null, buf: Buffer, name = "kb.zip") => call(u, importsRoute.POST, `/api/knowledge-base/manage/imports?filename=${encodeURIComponent(name)}`, { method: "POST", raw: new Uint8Array(buf) as any, headers: { "content-type": "application/zip", "content-length": String(buf.length) } });
    check("requester upload → 403", (await up(requester, archive1)).status === 403);
    check("unauthenticated upload → 401", (await up(null, archive1)).status === 401);
    check("non-.zip name → 422", (await up(importer, archive1, "kb.rar")).status === 422);
    check("requester list imports → 403", (await call(requester, importsRoute.GET, "/api/knowledge-base/manage/imports")).status === 403);

    // ── browser upload size limits (middleware body limit) ─────────────────
    section("browser upload size limits");
    {
      const lim = await import("@/lib/knowledge-base/import-limits");
      const { deleteImportArchive } = await import("@/lib/knowledge-base/storage");
      const MiB = 1024 * 1024;
      const cfg = fs.readFileSync(path.join(process.cwd(), "next.config.ts"), "utf8");
      check("L1. next.config.ts keeps middlewareClientMaxBodySize \"100mb\" and serverActions 10mb", /middlewareClientMaxBodySize:\s*"100mb"/.test(cfg) && /bodySizeLimit:\s*"10mb"/.test(cfg));
      check("L2. limits: middleware 100 MB, browser 95 MB (below it), CLI unchanged at 300 MB",
        lim.MIDDLEWARE_CLIENT_MAX_BODY_BYTES === 100 * MiB && lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES === 95 * MiB && lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES < lim.MIDDLEWARE_CLIENT_MAX_BODY_BYTES && svc.MAX_IMPORT_ARCHIVE_BYTES === 300 * MiB && lim.MAX_CLI_IMPORT_ARCHIVE_BYTES === 300 * MiB);
      const importsDir = path.join(kbRootDir(), "imports");
      const archiveFiles = () => (fs.existsSync(importsDir) ? fs.readdirSync(importsDir).sort().join("|") : "");
      const runsBefore = await prisma.knowledgeBaseImportRun.count();
      const filesBefore = archiveFiles();
      const noLeftovers = async () => (await prisma.knowledgeBaseImportRun.count()) === runsBefore && archiveFiles() === filesBefore;
      const raw = (u: U, buf: Buffer, headers: Record<string, string>) => call(u, importsRoute.POST, `/api/knowledge-base/manage/imports?filename=big.zip`, { method: "POST", raw: new Uint8Array(buf) as any, headers: { "content-type": "application/zip", ...headers } });

      const r1 = await raw(importer, Buffer.alloc(1024), { "content-length": String(lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES + 1) });
      check("L3. declared Content-Length above 95 MB → 413 too_large before reading the body", r1.status === 413 && r1.body?.error?.code === "too_large" || (r1.status === 413 && JSON.stringify(r1.body).includes("too_large")), r1);
      check("L4. 413 message states the browser limit and points to the CLI", /95 MB/.test(JSON.stringify(r1.body)) && /command-line import/.test(JSON.stringify(r1.body)), r1.body);
      check("L5. ...no import run or archive file left behind", await noLeftovers());

      // What middleware leaves after truncation: exactly the middleware limit, no usable Content-Length.
      const truncated = Buffer.alloc(lim.MIDDLEWARE_CLIENT_MAX_BODY_BYTES);
      const r2 = await raw(importer, truncated, {});
      check("L6. a body truncated at the 100 MB middleware limit (no Content-Length) → 413, never a corrupt-ZIP preview", r2.status === 413 && /command-line import/.test(JSON.stringify(r2.body)), r2.status);
      const r2b = await raw(importer, Buffer.alloc(lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES + 1), {});
      check("L7. received body one byte over 95 MB → 413 (actual body is checked, not only the header)", r2b.status === 413, r2b.status);
      check("L8. ...no import run or archive file left behind", await noLeftovers());

      const r3 = await raw(importer, Buffer.alloc(1000), { "content-length": "2000" });
      check("L9. received bytes ≠ declared Content-Length → 400 upload_incomplete", r3.status === 400 && JSON.stringify(r3.body).includes("upload_incomplete"), r3);
      check("L10. ...no import run or archive file left behind", await noLeftovers());

      const exact = Buffer.alloc(lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES);
      const r4 = await raw(importer, exact, { "content-length": String(exact.length) });
      const run4 = r4.body?.id ? await prisma.knowledgeBaseImportRun.findUnique({ where: { id: r4.body.id } }) : null;
      check("L11. exactly 95 MB is accepted (201) and stored in full", r4.status === 201 && run4?.sourceSize === exact.length, { status: r4.status, size: run4?.sourceSize });
      if (run4) { await deleteImportArchive(run4.archivePath).catch(() => undefined); await prisma.knowledgeBaseImportRun.delete({ where: { id: run4.id } }); }

      const bigPath = writeZip("big-cli.zip", Buffer.alloc(lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES + 1 * MiB));
      const run5 = await svc.createImportRunFromFile(admin, bigPath, "big-cli.zip").catch((e) => e);
      check("L12. CLI/file import still accepts an archive above the browser limit (300 MB cap unchanged)", !(run5 instanceof Error) && run5.sourceSize === lim.MAX_BROWSER_IMPORT_ARCHIVE_BYTES + 1 * MiB, run5 instanceof Error ? run5.message : run5.sourceSize);
      if (!(run5 instanceof Error)) { await deleteImportArchive(run5.archivePath).catch(() => undefined); await prisma.knowledgeBaseImportRun.delete({ where: { id: run5.id } }); }
      fs.rmSync(bigPath, { force: true });
      check("L13. size-limit checks left no runs or archive files", await noLeftovers());
    }

    const itemsBefore = await prisma.knowledgeBaseItem.count();

    // ── preview ────────────────────────────────────────────────────────────
    section("preview");
    const upRes = await up(importer, archive1, "knowledge base.zip");
    check("importer upload (raw body) → 201", upRes.status === 201, upRes.body);
    const runId = upRes.body.id as string;
    const pv = await call(importer, importRoute.POST, `/api/knowledge-base/manage/imports/${runId}`, { body: { action: "preview" }, params: { id: runId } });
    check("preview → 200", pv.status === 200, pv.body);
    const run1 = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runId } });
    const sum = run1.summary as any;
    const entries = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId }, orderBy: { entryIndex: "asc" } });
    const byName = (n: string) => entries.find((e: any) => e.fileName === n.normalize("NFC"));
    check("status PREVIEWED", run1.status === "PREVIEWED");
    check("preview created no Knowledge Base items", (await prisma.knowledgeBaseItem.count()) === itemsBefore);
    check("valid PDFs = 6 (incl. byte-identical copy)", sum.validPdfs === 6, sum.validPdfs);
    check("categories = 3 (Sales, Workshop, Technical and PowerUsers)", sum.categoryCount === 3, sum.categories);
    check("pages = 2+1+2+3+1+1 = 10", sum.totalPages === 10, sum.totalPages);
    check("wrapping root folder stripped", byName("Nested guide.pdf")?.categoryPath.join("/") === "Workshop/Service");
    check("nested folder → sub-category", sum.subcategories.includes("Workshop / Service"), sum.subcategories);
    check("macOS metadata ignored (__MACOSX, .DS_Store, ._*)", sum.actions.IGNORED_METADATA === 3, sum.actions);
    check("unsupported .txt flagged invalid", byName("readme.txt")?.proposedAction === "INVALID");
    check("non-PDF bytes flagged invalid", byName("broken.pdf")?.proposedAction === "INVALID");
    check("file outside a category folder flagged invalid", byName("loose.pdf")?.proposedAction === "INVALID");
    const greek = byName("Παραγγελία πώλησης.pdf");
    check("NFD name decoded + normalized to NFC", !!greek && greek.title === "Παραγγελία πώλησης" && greek.wasDecomposed, greek?.title);
    check("original raw name bytes retained (hex)", !!greek && Buffer.from(greek.rawNameHex, "hex").toString("utf8") === nfd("knowledge base/Sales/Παραγγελία πώλησης.pdf"));
    check("page count + SHA-256 + extraction in preview", greek?.pageCount === 2 && /^[0-9a-f]{64}$/.test(greek?.sha256 ?? "") && greek?.extractionStatus === "SUCCEEDED");
    check("byte-identical copy → CONFLICT (not silently dropped)", byName("Copy of Ρυθμίσεις.pdf")?.proposedAction === "CONFLICT" && sum.byteIdenticalDuplicates === 1);
    const fam = sum.versionFamilies.find((f: any) => f.files.some((x: string) => x.includes("(3-6-2026)")));
    check("Backorder pair flagged as possibly related versions", !!fam && fam.files.length === 2, sum.versionFamilies);
    check("both Backorder files remain CREATE (neither discarded)", byName("Γραμμές Backorder Ανοιχτών παραγγελιών.pdf")?.proposedAction === "CREATE" && byName("Γραμμές Backorder Ανοιχτών παραγγελιών (3-6-2026).pdf")?.proposedAction === "CREATE");
    check("preview hides the stored archive path", !("archivePath" in ((await call(importer, importRoute.GET, `/api/knowledge-base/manage/imports/${runId}`, { params: { id: runId } })).body.run)));

    // ── apply (publish permission required for Import and Publish) ─────────
    section("apply");
    check("importer without publish: Import and Publish → 403", (await call(importer, importRoute.POST, `/api/knowledge-base/manage/imports/${runId}`, { body: { action: "apply", publish: true }, params: { id: runId } })).status === 403);
    check("requester cannot apply → 403", (await call(requester, importRoute.POST, `/api/knowledge-base/manage/imports/${runId}`, { body: { action: "apply", publish: false }, params: { id: runId } })).status === 403);
    // Source re-verification: tamper the stored archive → apply refused.
    const archAbs = path.join(kbRootDir(), run1.archivePath!);
    const original = fs.readFileSync(archAbs);
    fs.writeFileSync(archAbs, Buffer.concat([original, Buffer.from("tamper")]));
    const tampered = await call(impPub, importRoute.POST, `/api/knowledge-base/manage/imports/${runId}`, { body: { action: "apply", publish: true }, params: { id: runId } });
    check("archive changed after preview → apply refused", tampered.status >= 400, tampered.status);
    fs.writeFileSync(archAbs, original);
    check("Import and Publish by import+publish user → 200", (await call(impPub, importRoute.POST, `/api/knowledge-base/manage/imports/${runId}`, { body: { action: "apply", publish: true }, params: { id: runId } })).status === 200);
    // Concurrent processors: only one lease holder; no duplicates.
    const [r1, r2] = await Promise.all([svc.processImportRun(runId, { maxMs: 60_000 }), svc.processImportRun(runId, { maxMs: 60_000 })]);
    check("concurrent processing: one lease holder", [r1.leased, r2.leased].filter(Boolean).length === 1, [r1, r2]);
    await svc.processUntilDone(runId);
    const done1 = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runId } });
    check("run COMPLETED", done1.status === "COMPLETED", done1.status);
    check("archive removed after a clean run", !fs.existsSync(archAbs));
    const items: any[] = await prisma.knowledgeBaseItem.findMany({ where: { sourceKey: { startsWith: "zip:" } }, include: { publishedVersion: { include: { file: true } }, category: true } });
    check("5 items created (6 valid − 1 byte-identical conflict)", items.length === 5, items.length);
    check("all published", items.every((i: any) => i.status === "PUBLISHED" && i.publishedVersionId));
    const cats = await prisma.knowledgeBaseCategory.findMany({ select: { name: true, parentId: true } });
    check("categories created with original names", ["Sales", "Workshop", "Technical and PowerUsers"].every((n) => cats.some((c: any) => c.name === n && !c.parentId)));
    check("sub-category created under Workshop", cats.some((c: any) => c.name === "Service" && c.parentId));
    const gi: any = items.find((i: any) => i.publishedVersion.title === "Παραγγελία πώλησης");
    check("item records original filename/provenance", gi?.sourceOriginalName?.includes("Παραγγελία") && gi?.publishedVersion.file.originalFilename === "Παραγγελία πώλησης.pdf", gi?.sourceOriginalName);
    let identical = true;
    const srcBySha = new Map([p1, p2, p3, p4, p5].map((b) => [require("node:crypto").createHash("sha256").update(b).digest("hex"), b]));
    for (const i of items) {
      const stored = await readKbFile(i.publishedVersion.file.storedPath);
      const src = srcBySha.get(i.publishedVersion.file.sha256);
      if (!src || !stored.equals(src)) identical = false;
    }
    check("every stored PDF is byte-identical to its source", identical);
    const dl = await call(requester, files.GET, `/api/knowledge-base/files/${gi.publishedVersion.file.id}`, { params: { fileId: gi.publishedVersion.file.id }, bytes: true });
    check("ordinary user downloads original bytes", dl.status === 200 && dl.bytes!.equals(p1));
    check("page rows stored (2 for the Greek doc)", (await prisma.knowledgeBaseDocumentPage.count({ where: { versionId: gi.publishedVersionId } })) === 2);
    const sr = await call(requester, searchRoute.GET, `/api/knowledge-base/search?q=${encodeURIComponent("παραγγελια πωλησης")}`);
    check("imported Greek PDF text searchable by everyone", sr.body.results.some((r: any) => r.id === gi.id));
    const outcomes = await prisma.knowledgeBaseImportEntry.groupBy({ by: ["outcome"], where: { runId }, _count: { _all: true } });
    check("per-entry outcomes recorded", outcomes.some((o: any) => o.outcome === "CREATED" && o._count._all === 5), outcomes);
    check("import audit trail recorded", (await prisma.knowledgeBaseAuditLog.count({ where: { action: { contains: "import" } } })) > 0);

    // ── idempotent re-import ───────────────────────────────────────────────
    section("idempotency");
    const counts = async () => ({ items: await prisma.knowledgeBaseItem.count(), versions: await prisma.knowledgeBaseItemVersion.count(), files: await prisma.knowledgeBaseFile.count() });
    const before = await counts();
    const run2 = await svc.createImportRunFromFile(admin, zip1, "knowledge base.zip");
    await svc.previewImportRun(admin, run2.id);
    const e2 = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId: run2.id, mimeType: "application/pdf" } });
    check("re-preview: unchanged files → SKIP_DUPLICATE", e2.filter((e: any) => e.proposedAction === "SKIP_DUPLICATE").length === 5, e2.map((e: any) => e.proposedAction));
    await svc.requestApply(admin, run2.id, { publish: true });
    await svc.processUntilDone(run2.id);
    check("re-import adds no items, versions or files", JSON.stringify(await counts()) === JSON.stringify(before), { before, after: await counts() });

    // ── changed file at the same source path ───────────────────────────────
    section("changed source");
    const p1b = makePdf(["Ο πελάτης και η παραγγελία πώλησης - αναθεώρηση", "Δεύτερη σελίδα", "Τρίτη σελίδα"]);
    const zip3 = writeZip("kb3.zip", makeZip([{ name: nfd("knowledge base/Sales/Παραγγελία πώλησης.pdf"), data: p1b }]));
    const run3 = await svc.createImportRunFromFile(admin, zip3, "kb3.zip");
    await svc.previewImportRun(admin, run3.id);
    const e3 = await prisma.knowledgeBaseImportEntry.findFirstOrThrow({ where: { runId: run3.id, mimeType: "application/pdf" } });
    check("changed content at same path → POTENTIAL_NEW_VERSION", e3.proposedAction === "POTENTIAL_NEW_VERSION" && e3.matchItemId === gi.id);
    await svc.requestApply(admin, run3.id, { publish: true });
    await svc.processUntilDone(run3.id);
    check("unconfirmed new version is not applied", (await prisma.knowledgeBaseItemVersion.count({ where: { itemId: gi.id } })) === 1);
    const run3b = await svc.createImportRunFromFile(admin, zip3, "kb3.zip");
    await svc.previewImportRun(admin, run3b.id);
    const e3b = await prisma.knowledgeBaseImportEntry.findFirstOrThrow({ where: { runId: run3b.id, mimeType: "application/pdf" } });
    await svc.requestApply(admin, run3b.id, { publish: false, confirmNewVersionEntryIds: [e3b.id] });
    await svc.processUntilDone(run3b.id);
    const vers = await prisma.knowledgeBaseItemVersion.findMany({ where: { itemId: gi.id }, orderBy: { versionNumber: "asc" } });
    check("confirmed → new DRAFT version on the same item; v1 still published", vers.length === 2 && vers[0].status === "PUBLISHED" && vers[1].status === "DRAFT", vers.map((v: any) => v.status));
    check("old file preserved", (await readKbFile(gi.publishedVersion.file.storedPath)).equals(p1));

    // ── hostile archives ───────────────────────────────────────────────────
    section("hostile archives");
    const hostile = writeZip("hostile.zip", makeZip([
      { name: "../evil/Sales/escape.pdf", data: p2 },
      { name: "/abs/Sales/abs.pdf", data: p2 },
      { name: "kb/Sales/link.pdf", data: Buffer.from("/etc/passwd"), symlink: true },
      { name: "kb/Sales/ok.pdf", data: p5 },
      { name: Buffer.from([0x6b, 0x62, 0x2f, 0xff, 0xfe, 0x2e, 0x70, 0x64, 0x66]), data: p2, utf8Flag: false },
    ]));
    const runH = await svc.createImportRunFromFile(admin, hostile, "hostile.zip");
    await svc.previewImportRun(admin, runH.id);
    const eh = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId: runH.id }, orderBy: { entryIndex: "asc" } });
    check("path traversal entry rejected", eh[0]?.proposedAction === "INVALID", eh[0]);
    check("absolute path entry rejected", eh[1]?.proposedAction === "INVALID", eh[1]);
    check("symlink entry rejected", eh[2]?.proposedAction === "INVALID", eh[2]);
    check("undecodable name rejected (no garbled title)", eh[4]?.proposedAction === "INVALID" && !eh[4]?.title, eh[4]);
    check("nothing written outside the storage root", !fs.existsSync(path.join(kbRootDir(), "..", "evil")) && !fs.existsSync("/abs"));
    const corrupt = writeZip("corrupt.zip", Buffer.from("PK\u0003\u0004 this is not really a zip"));
    const runC = await svc.createImportRunFromFile(admin, corrupt, "corrupt.zip");
    let threw = false;
    try { await svc.previewImportRun(admin, runC.id); } catch { threw = true; }
    const rc = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runC.id } });
    check("corrupt archive → preview fails with recorded error", (threw || rc.status === "FAILED") && !!rc.error, rc);

    // ── interruption + storage failure + retry ─────────────────────────────
    section("interruption, storage failure, retry");
    const zip4 = writeZip("kb4.zip", makeZip([
      { name: "kb/Inventory/Απογραφή.pdf", data: makePdf(["Απογραφή αποθήκης"]) },
      { name: "kb/Inventory/Μεταφορές.pdf", data: makePdf(["Μεταφορές μεταξύ αποθηκών"]) },
    ]));
    const run4 = await svc.createImportRunFromFile(admin, zip4, "kb4.zip");
    await svc.previewImportRun(admin, run4.id);
    await svc.requestApply(admin, run4.id, { publish: true });
    // Simulate a crashed worker: one entry stuck PROCESSING, lease expired.
    const stuck = await prisma.knowledgeBaseImportEntry.findFirstOrThrow({ where: { runId: run4.id, proposedAction: "CREATE" } });
    await prisma.knowledgeBaseImportEntry.update({ where: { id: stuck.id }, data: { outcome: "PROCESSING" } });
    await prisma.knowledgeBaseImportRun.update({ where: { id: run4.id }, data: { leaseUntil: new Date(Date.now() - 1000) } });
    // Storage failure: make the files directory read-only for the first pass.
    const filesDir = path.join(kbRootDir(), "files");
    fs.mkdirSync(filesDir, { recursive: true });
    const lockDirs = (mode: number) => { const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name)); fs.chmodSync(d, mode); }; walk(filesDir); };
    lockDirs(0o500);
    await svc.processUntilDone(run4.id);
    lockDirs(0o755);
    const r4 = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: run4.id } });
    const failedEntries = await prisma.knowledgeBaseImportEntry.count({ where: { runId: run4.id, outcome: "FAILED" } });
    check("storage failure → entries FAILED, run COMPLETED_WITH_ERRORS", failedEntries === 2 && r4.status === "COMPLETED_WITH_ERRORS", { failedEntries, s: r4.status });
    check("stale PROCESSING entry was resumed (not left stuck)", (await prisma.knowledgeBaseImportEntry.count({ where: { runId: run4.id, outcome: "PROCESSING" } })) === 0);
    check("no visible broken items after failed writes", (await prisma.knowledgeBaseItem.count({ where: { sourceKey: { startsWith: svc.sourceKeyFor(["Inventory", ""]) } } })) === 0);
    check("archive kept for retry", !!r4.archivePath && fs.existsSync(path.join(kbRootDir(), r4.archivePath)));
    check("retry via API (importer) → 200", (await call(admin, importRoute.POST, `/api/knowledge-base/manage/imports/${run4.id}`, { body: { action: "retry" }, params: { id: run4.id } })).status === 200);
    await svc.processUntilDone(run4.id);
    const r4b = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: run4.id } });
    check("retry completes the run", r4b.status === "COMPLETED", r4b.status);
    check("retried entries created + published once each", (await prisma.knowledgeBaseItem.count({ where: { sourceKey: { startsWith: svc.sourceKeyFor(["Inventory", ""]) }, status: "PUBLISHED" } })) === 2);

    // Applier lost authorization before processing → run fails safely.
    const zip5 = writeZip("kb5.zip", makeZip([{ name: "kb/General/Γενικά.pdf", data: makePdf(["Γενικές οδηγίες"]) }]));
    const temp = await fx.mkUser("tempImporter", Role.USER, gImporter.id);
    const run5 = await svc.createImportRunFromFile(temp, zip5, "kb5.zip");
    await svc.previewImportRun(temp, run5.id);
    await svc.requestApply(temp, run5.id, { publish: false });
    await prisma.user.update({ where: { id: temp.id }, data: { isActive: false } });
    await svc.processUntilDone(run5.id);
    const r5 = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: run5.id } });
    check("deactivated applier → run FAILED, nothing created", r5.status === "FAILED" && (await prisma.knowledgeBaseItem.count({ where: { sourceKey: svc.sourceKeyFor(["General", "Γενικά.pdf"]) } })) === 0, r5.status);

    // Import as Draft keeps items unpublished.
    const zip6 = writeZip("kb6.zip", makeZip([{ name: "kb/Finance/Draftonly.pdf", data: makePdf(["draftonlyword"]) }]));
    const run6 = await svc.createImportRunFromFile(admin, zip6, "kb6.zip");
    await svc.previewImportRun(admin, run6.id);
    await svc.requestApply(admin, run6.id, { publish: false });
    await svc.processUntilDone(run6.id);
    const d6 = await prisma.knowledgeBaseItem.findFirst({ where: { sourceKey: svc.sourceKeyFor(["Finance", "Draftonly.pdf"]) } });
    const s6 = await call(requester, searchRoute.GET, "/api/knowledge-base/search?q=draftonlyword");
    check("Import as Draft → item DRAFT, not searchable", d6?.status === "DRAFT" && s6.status === 200 && s6.body.results.length === 0, { st: d6?.status, run: (await prisma.knowledgeBaseImportRun.findUnique({ where: { id: run6.id } }))?.status, s6: s6.body });
  } finally {
    try { const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(d, e.name)); fs.chmodSync(d, 0o755); }; walk(path.join(kbRootDir(), "files")); } catch { /* ok */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  await cleanupKbStorage(prisma);
  summary();
}

main().catch((e) => { console.error(e); console.log("\n0 passed, 1 failed"); process.exit(1); }).finally(async () => { const { prisma } = await import("@/lib/prisma"); await prisma.$disconnect(); });
