/**
 * Knowledge Base import — production operator CLI.
 *
 * Compiled by `npm run ops:build` to dist/ops/kb-import.cjs (plain Node, no
 * tsx, no test stubs) and run in the "ops" image stage:
 *
 *   docker compose --profile ops run --rm kinsen-helpdesk-ops node dist/ops/kb-import.cjs <command> …
 *
 * Uses exactly the same service as the Administration UI
 * (lib/knowledge-base/import-service.ts) — including its authorization: the
 * --as user must be ACTIVE and hold GLOBAL knowledgeBase.import, and global
 * knowledgeBase.publish for --publish. Every command requires --as.
 *
 *   preview <archive.zip> --as <email> [--json <file>]
 *   apply   <runId> --as <email> [--publish] [--confirm-new-version <entryId,...>]
 *   status  <runId> --as <email> [--json <file>]
 *   resume  <runId> --as <email>       continue an interrupted APPLYING run
 *   retry   <runId> --as <email>       re-queue failed entries and continue
 *   cancel  <runId> --as <email>
 *   check-storage                      verify UPLOAD_DIR is the persistent mount and exit
 *
 * Storage safety: before anything else, the CLI verifies (via the shared
 * attachment-storage verifier) that UPLOAD_DIR is its own mount point on
 * Linux, and refuses to run otherwise — so it can never write Knowledge
 * Base files into a container's ephemeral writable layer. "preview" creates
 * no Knowledge Base items (only the import run, its manifest and the stored
 * archive).
 */
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { UPLOAD_DIR } from "@/lib/attachment-policy";
import { verifyAttachmentStorage } from "@/lib/attachment-storage-service";
import { actorFromSession, hasKbGlobal, KB_PERMISSION, type KbActor } from "@/lib/knowledge-base/authz";
import { createImportRunFromFile, previewImportRun, requestApply, retryFailed, cancelImportRun, processUntilDone } from "@/lib/knowledge-base/import-service";

const USAGE = `Usage: node dist/ops/kb-import.cjs <command> …
  preview <archive.zip> --as <email> [--json <file>]
  apply   <runId> --as <email> [--publish] [--confirm-new-version <entryId,...>]
  status  <runId> --as <email> [--json <file>]
  resume  <runId> --as <email>
  retry   <runId> --as <email>
  cancel  <runId> --as <email>
  check-storage`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function requirePersistentStorage(): Promise<void> {
  const v = await verifyAttachmentStorage();
  console.log(`Storage: UPLOAD_DIR=${path.resolve(UPLOAD_DIR)} — ${v.verified ? "verified" : "NOT VERIFIED"} (${v.reason})`);
  if (!v.verified) throw new Error("Refusing to run: UPLOAD_DIR is not a verified persistent mount. Mount the uploads volume (see docs/knowledge-base.md).");
}

async function actor(): Promise<KbActor> {
  const email = arg("--as");
  if (!email) throw new Error("--as <email> is required");
  const u = await prisma.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true, role: true, customRoleId: true, isActive: true } });
  if (!u || !u.isActive) throw new Error("User not found or inactive");
  const a = actorFromSession(u);
  if (!(await hasKbGlobal(a, KB_PERMISSION.import))) throw new Error("This user does not hold the global knowledgeBase.import permission.");
  return a;
}

async function printRun(runId: string) {
  const run = await prisma.knowledgeBaseImportRun.findUniqueOrThrow({ where: { id: runId }, select: { id: true, status: true, sourceFilename: true, sourceSha256: true, sourceSize: true, publishOnImport: true, summary: true, error: true } });
  const entries = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId }, orderBy: { entryIndex: "asc" } });
  console.log(`Run ${run.id}  status=${run.status}  archive=${run.sourceFilename}  size=${run.sourceSize}  sha256=${run.sourceSha256}${run.publishOnImport ? "  publish=yes" : ""}`);
  if (run.error) console.log(`Error: ${run.error}`);
  console.log(JSON.stringify(run.summary, null, 2));
  for (const e of entries) {
    if (e.proposedAction === "IGNORED_METADATA") continue;
    console.log([String(e.entryIndex + 1).padStart(4), e.proposedAction.padEnd(22), e.outcome.padEnd(12), (e.categoryPath.join(" / ") || "-").padEnd(28), `${e.pageCount ?? "-"}p`, e.sha256?.slice(0, 12) ?? "-", e.relativePath ?? e.sourcePath, e.notes.length ? `\n        ${e.notes.join("\n        ")}` : "", e.validationErrors.length ? `\n        ! ${e.validationErrors.join("; ")}` : "", e.outcomeMessage ? `\n        → ${e.outcomeMessage}` : ""].join("  "));
  }
  const out = arg("--json");
  if (out) fs.writeFileSync(out, JSON.stringify({ run, entries }, null, 2));
}

async function main() {
  const [cmd, target] = process.argv.slice(2);
  const commands = ["preview", "apply", "status", "resume", "retry", "cancel", "check-storage"];
  if (!cmd || !commands.includes(cmd)) { console.log(USAGE); process.exitCode = 2; return; }
  await requirePersistentStorage();
  if (cmd === "check-storage") return;
  if (!target) throw new Error(cmd === "preview" ? "archive path required" : "runId required");
  const a = await actor();
  if (cmd === "preview") {
    const abs = path.resolve(target);
    if (!fs.existsSync(abs)) throw new Error(`Archive not found: ${abs}`);
    const run = await createImportRunFromFile(a, abs, path.basename(abs));
    await previewImportRun(a, run.id);
    await printRun(run.id);
    console.log(`\nPreview stored as run ${run.id}. Nothing was imported. Review it, then: apply ${run.id} --as <email> [--publish]`);
  } else if (cmd === "status") {
    await printRun(target);
  } else if (cmd === "cancel") {
    await cancelImportRun(a, target);
    await printRun(target);
  } else {
    if (cmd === "apply") {
      const confirm = (arg("--confirm-new-version") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      await requestApply(a, target, { publish: process.argv.includes("--publish"), confirmNewVersionEntryIds: confirm });
    } else if (cmd === "retry") {
      await retryFailed(a, target);
    }
    const r = await processUntilDone(target, (p) => console.log(`… processed ${p.processed}, remaining ${p.remaining} (${p.status})`));
    console.log(`Finished: ${r.status}`);
    await printRun(target);
  }
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
