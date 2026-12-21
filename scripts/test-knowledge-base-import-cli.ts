/**
 * Production Knowledge Base import CLI (dist/ops/kb-import.cjs) — exercised
 * as the COMPILED artifact with plain `node` (no tsx, no test stubs), exactly
 * as the ops image runs it. Runs in a disposable database (mode "isolated")
 * with a private temporary UPLOAD_DIR; synthetic archives only.
 *
 * Covers: build via `npm run ops:build`, usage, storage preflight,
 * authorization (--as required, inactive / non-importer / no-publish refused),
 * preview (no items), apply + publish, byte identity, idempotent re-import,
 * status, cancel, and that the bundle contains no test-support stub.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { check, section, summary, initKbHarness, makeFixtures, cleanupKbStorage } from "./kb-test-harness";
import { makePdf, makeZip } from "./kb-test-fixtures";

async function main() {
  const db = new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.slice(1);
  if (!db.startsWith("kinsen_disposable_")) { console.error("Refusing: not a disposable database."); process.exit(2); }
  if (!process.env.UPLOAD_DIR || !/^(\/private)?\/(tmp|var\/folders)/.test(process.env.UPLOAD_DIR)) process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kb-cli-uploads-"));
  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "KBCLI");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kb-cli-"));

  section("build");
  const b = spawnSync("npm", ["run", "-s", "ops:build"], { encoding: "utf8" });
  const bundle = "dist/ops/kb-import.cjs";
  check("npm run ops:build produces dist/ops/kb-import.cjs", b.status === 0 && fs.existsSync(bundle), b.stderr?.slice(-400));
  const src = fs.readFileSync(bundle, "utf8");
  check("bundle contains no test-support stub", !src.includes("test-support-server-only-stub") && !src.includes("test-support"));

  const env = { ...process.env, NODE_OPTIONS: "" };
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [bundle, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };

  const admin = await fx.mkUser("admin", fx.Role.ADMIN);
  const adminEmail = (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).email;
  const importOnly = await fx.mkRole("G_IMPORT", "GLOBAL", ["knowledgeBase.import"]);
  const importer = await fx.mkUser("importer", fx.Role.USER, importOnly.id);
  const importerEmail = (await prisma.user.findUniqueOrThrow({ where: { id: importer.id } })).email;
  const plain = await fx.mkUser("plain");
  const plainEmail = (await prisma.user.findUniqueOrThrow({ where: { id: plain.id } })).email;
  const inactive = await fx.mkUser("inactive", fx.Role.ADMIN, null, false);
  const inactiveEmail = (await prisma.user.findUniqueOrThrow({ where: { id: inactive.id } })).email;

  const pdfA = makePdf(["Οδηγός CLI σελίδα 1", "Second page cliword"]);
  const pdfB = makePdf(["Another guide"]);
  const zip = path.join(tmp, "kb.zip");
  fs.writeFileSync(zip, makeZip([{ name: "Sales/Οδηγός CLI.pdf", data: pdfA }, { name: "Financial/Another.pdf", data: pdfB }, { name: "__MACOSX/Sales/._Οδηγός CLI.pdf", data: Buffer.from("x") }, { name: "Sales/.DS_Store", data: Buffer.from("x") }]));

  section("usage, storage preflight and authorization");
  check("no command → usage, exit 2", cli().code === 2 && cli().out.includes("preview <archive.zip>"));
  const cs = cli("check-storage");
  check("check-storage verifies UPLOAD_DIR before anything", cs.code === 0 && /Storage: UPLOAD_DIR=.* — verified/.test(cs.out), cs.out);
  check("--as is required", cli("preview", zip).code === 1 && cli("preview", zip).out.includes("--as <email> is required"));
  check("inactive user refused", cli("preview", zip, "--as", inactiveEmail).out.includes("inactive"));
  check("user without global knowledgeBase.import refused", cli("preview", zip, "--as", plainEmail).out.includes("knowledgeBase.import"));
  check("missing archive refused", cli("preview", path.join(tmp, "nope.zip"), "--as", adminEmail).out.includes("Archive not found"));
  check("nothing created by refused commands", (await prisma.knowledgeBaseImportRun.count()) === 0);

  section("preview / apply");
  const pv = cli("preview", zip, "--as", importerEmail, "--json", path.join(tmp, "p.json"));
  const run = await prisma.knowledgeBaseImportRun.findFirst({ orderBy: { createdAt: "desc" } });
  check("preview succeeds and prints the manifest", pv.code === 0 && !!run && run.status === "PREVIEWED" && pv.out.includes("Nothing was imported"), pv.out.slice(-600));
  check("preview creates no items", (await prisma.knowledgeBaseItem.count()) === 0);
  const pj = JSON.parse(fs.readFileSync(path.join(tmp, "p.json"), "utf8"));
  check("--json manifest: 2 CREATE, metadata ignored", pj.run.summary.actions.CREATE === 2 && pj.run.summary.actions.IGNORED_METADATA >= 2, { actions: pj.run.summary.actions, entries: pj.entries.map((e: any) => [e.sourcePath, e.proposedAction, e.validationErrors]) });
  const denied = cli("apply", run!.id, "--as", importerEmail, "--publish");
  check("--publish without knowledgeBase.publish refused", denied.code === 1 && (await prisma.knowledgeBaseItem.count()) === 0, denied.out.slice(-300));
  const ap = cli("apply", run!.id, "--as", adminEmail, "--publish");
  check("apply --publish by an authorized user completes", ap.code === 0 && ap.out.includes("Finished: COMPLETED"), ap.out.slice(-600));
  const items = await prisma.knowledgeBaseItem.findMany({ include: { publishedVersion: { include: { file: true } } } });
  check("2 published Documents", items.length === 2 && items.every((i) => i.status === "PUBLISHED"), items.map((i) => [i.status, i.publishedVersion?.title]));
  const { readKbFile } = await import("@/lib/knowledge-base/storage");
  const shas = new Set([pdfA, pdfB].map((b) => crypto.createHash("sha256").update(b).digest("hex")));
  let same = 0;
  for (const i of items) { const buf = await readKbFile(i.publishedVersion!.file!.storedPath); if (shas.has(crypto.createHash("sha256").update(buf).digest("hex"))) same++; }
  check("stored files are byte-identical to the archive PDFs", same === 2);
  check("files written under UPLOAD_DIR/knowledge-base", items.every((i) => fs.existsSync(path.join(process.env.UPLOAD_DIR!, "knowledge-base", i.publishedVersion!.file!.storedPath))));

  section("idempotency, status, cancel");
  const before = { items: await prisma.knowledgeBaseItem.count(), versions: await prisma.knowledgeBaseItemVersion.count(), files: await prisma.knowledgeBaseFile.count() };
  cli("preview", zip, "--as", adminEmail, "--json", path.join(tmp, "p2.json"));
  const p2 = JSON.parse(fs.readFileSync(path.join(tmp, "p2.json"), "utf8"));
  check("re-preview: everything SKIP_DUPLICATE", p2.run.summary.actions.SKIP_DUPLICATE === 2 && p2.run.summary.actions.CREATE === 0);
  cli("apply", p2.run.id, "--as", adminEmail, "--publish");
  const after = { items: await prisma.knowledgeBaseItem.count(), versions: await prisma.knowledgeBaseItemVersion.count(), files: await prisma.knowledgeBaseFile.count() };
  check("re-import adds nothing", JSON.stringify(before) === JSON.stringify(after), { before, after });
  const st = cli("status", run!.id, "--as", importerEmail);
  check("status prints the run", st.code === 0 && st.out.includes(`Run ${run!.id}`) && st.out.includes("COMPLETED"));
  cli("preview", zip, "--as", adminEmail);
  const r3 = await prisma.knowledgeBaseImportRun.findFirst({ orderBy: { createdAt: "desc" } });
  const cn = cli("cancel", r3!.id, "--as", adminEmail);
  check("cancel a previewed run", cn.code === 0 && (await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: r3!.id } })).status === "CANCELLED", cn.out.slice(-300));

  await cleanupKbStorage(prisma);
  fs.rmSync(tmp, { recursive: true, force: true });
  summary();
}

main().catch((e) => { console.error(e); console.log("\n0 passed, 1 failed"); process.exit(1); }).finally(async () => { const { prisma } = await import("@/lib/prisma"); await prisma.$disconnect(); });
