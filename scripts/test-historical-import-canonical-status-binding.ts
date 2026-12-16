/**
 * Historical import — canonical status is bound into the approved plan.
 * SYNTHETIC data, local database only.
 *
 *  1. Changing a definition's canonicalStatus changes the affected rows'
 *     fingerprints AND the plan fingerprint (unaffected rows keep theirs).
 *  2. EXECUTE with the stale approved fingerprint is rejected before writing.
 *  3. A change between pre-write validation and the row write is rejected —
 *     verified with REAL concurrent transactions and observed lock waits:
 *     a) remap committed before the service reads the definition
 *        → invalid_status_definition, nothing written;
 *     b) remap in flight while the row is written: the Project INSERT blocks on
 *        the definition row (trigger FOR SHARE), then sees the committed remap
 *        → project_status_mismatch, Request + Project rolled back together;
 *     c) remap attempted after the Project row was written but before commit:
 *        the remap blocks, then is rejected (project_status_in_use);
 *        the import commits consistently.
 *  4. Partial execution + recovery stay safe: a definition already used by
 *     imported rows can no longer be remapped; recovery with the same
 *     fingerprint creates only the remainder; re-run creates nothing.
 *  6. Repeated PLAN runs on unchanged data produce identical fingerprints.
 * (5 — previous-batch compatibility — is covered by the F section of
 *  test-historical-import-project-list-batch.ts and the first-batch suites.)
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-historical-import-canonical-status-binding.ts
 */
import { mock } from "node:test";
import * as React from "react";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
mock.module("server-only", { namedExports: {} });
const RUN_ID = Date.now();
const REPO = path.resolve(__dirname, "..");
const HEADERS = ["Ενεργό", "Τίτλος", "Group/Parent", "Status", "Team", "Team's Owner", "Expected Start Date", "Expected Finish Date", "Actual Start Date", "Actual Finish Date", "Total Days", "Project Owner", "Ticket ID", "Zoho Link", "Audiences", "Responsible People", "Feedback(s) User(s)"];
let pauseAfterProjectInsert: { reached: () => void; release: Promise<void> } | null = null;

async function main() {
  const realAssign = await import("@/lib/services/workspace-assignment-service");
  mock.module("@/lib/services/workspace-assignment-service", {
    namedExports: {
      ...realAssign,
      // Runs INSIDE the import transaction, right after the Project INSERT.
      initializeProjectWorkspaces: async (...a: Parameters<typeof realAssign.initializeProjectWorkspaces>) => {
        if (pauseAfterProjectInsert) { const p = pauseAfterProjectInsert; pauseAfterProjectInsert = null; p.reached(); await p.release; }
        return realAssign.initializeProjectWorkspaces(...a);
      },
    },
  });
  const ExcelJS = (await import("exceljs")).default;
  const { prisma } = await import("@/lib/prisma");
  const { ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { createHistoricalProjectRequest, computeImportPayloadFingerprint } = await import("@/lib/services/project-request-historical-import-service");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hi-canon-"));
  const ids = { depts: [] as string[], users: [] as string[], defs: [] as string[], ext: [] as string[], extra: [] as string[] };
  const T = `HIC${RUN_ID}`;
  const err = async (f: () => Promise<unknown>) => { try { await f(); return ""; } catch (e) { return String((e as Error).message); } };
  const lockWaiters = async () => (await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].n;
  const waitFor = async (cond: () => Promise<boolean>, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  try {
    const team = await createDepartment({ name: `${T} Team`, slug: `hic-team-${RUN_ID}` });
    const belongs = await createDepartment({ name: `${T} Dept`, slug: `hic-dept-${RUN_ID}` });
    ids.depts.push(team.id, belongs.id);
    const owner = await prisma.user.create({ data: { email: `hic-${RUN_ID}@kinsen.gr`, name: `${T} Owner`, role: "USER", authProvider: "CREDENTIALS", isActive: true } });
    ids.users.push(owner.id);
    const mkDef = async (tag: string, canonicalStatus: any) => { const x = await prisma.projectStatusDefinition.create({ data: { key: `HIC_${tag}_${RUN_ID}`, label: `${T} ${tag}`, canonicalStatus } }); ids.defs.push(x.id); return x; };
    const defNS = await mkDef("NotStarted", ProjectStatus.IN_PROGRESS); // the production situation: "Not Started" initially mapped to IN_PROGRESS
    const defIP = await mkDef("InProgress", ProjectStatus.IN_PROGRESS);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Project List");
    ws.addRow(HEADERS);
    const rows: [string, string][] = [["A", "NotStarted"], ["B", "InProgress"], ["C", "NotStarted"], ["D", "InProgress"]]; // Excel rows 2..5
    for (const [t, st] of rows) ws.addRow(HEADERS.map((h) => (({ "Τίτλος": `${T} Row ${t}`, Status: `${T} ${st}`, Team: team.name, "Team's Owner": owner.name, "Project Owner": belongs.name, "Total Days": 5 }) as any)[h] ?? null));
    const xlsx = path.join(tmp, "s.xlsx");
    await wb.xlsx.writeFile(xlsx);
    const manifest = path.join(tmp, "m.json");
    await fs.copyFile(path.join(REPO, "scripts/historical-import/manifests/project-list-2026-11-23.json"), manifest);
    const base = JSON.parse(await fs.readFile(manifest, "utf8")).entries.length;
    spawnSync(process.execPath, ["--import", "tsx", "scripts/historical-import/generate-manifest.ts", `--source=${xlsx}`, `--manifest=${manifest}`, "--approve-new"], { cwd: REPO });
    ids.ext = JSON.parse(await fs.readFile(manifest, "utf8")).entries.slice(base).map((e: any) => e.externalSourceId);
    const legacy = await prisma.project.count({ where: { departmentId: null, OR: [{ projectRequestId: null }, { projectRequest: { source: { not: "HISTORICAL_IMPORT" } } }] } });
    const args = [`--source=${xlsx}`, `--manifest=${manifest}`, `--confirm-database=${new URL(process.env.DATABASE_URL!).pathname.slice(1)}`, "--skip-existing-rows=", "--skip-no-owner-rows=", "--expected-count=4", `--acknowledge-nonhistorical-without-department=${legacy}`, `--output=${path.join(tmp, "r.json")}`];
    const tool = (extra: string[] = []) => { const r = spawnSync(process.execPath, ["--env-file=.env", "--require", "./scripts/test-support-server-only-stub.cjs", "--import", "tsx", "scripts/historical-import/project-list-import.ts", ...args, ...extra], { cwd: REPO, encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; };
    const report = async () => JSON.parse(await fs.readFile(path.join(tmp, "r.json"), "utf8"));
    const rowFp = (rep: any, n: number) => rep.rows.find((r: any) => r.excelRow === n)?.fingerprint;
    const inDb = () => prisma.projectRequest.count({ where: { externalSourceId: { in: ids.ext } } });

    // ═══ 6 + 1 ═══
    console.log("\n=== 1 / 6. Fingerprint binding ===\n");
    tool(); const p1 = await report();
    tool(); const p1b = await report();
    check("6. Repeated PLAN on unchanged data → identical plan and row fingerprints", p1.planFingerprint === p1b.planFingerprint && [2, 3, 4, 5].every((n) => rowFp(p1, n) === rowFp(p1b, n)));
    check("Plan shows the canonical status the payload binds (IN_PROGRESS)", p1.rows.every((r: any) => r.canonicalStatus === "IN_PROGRESS"));
    await prisma.projectStatusDefinition.update({ where: { id: defNS.id }, data: { canonicalStatus: ProjectStatus.PLANNING } });
    tool(); const p2 = await report();
    check("1. Remap 'Not Started' IN_PROGRESS → PLANNING changes the PLAN fingerprint", p2.planFingerprint !== p1.planFingerprint);
    check("1. …and the fingerprints of exactly the affected rows (2, 4); rows 3, 5 unchanged", rowFp(p2, 2) !== rowFp(p1, 2) && rowFp(p2, 4) !== rowFp(p1, 4) && rowFp(p2, 3) === rowFp(p1, 3) && rowFp(p2, 5) === rowFp(p1, 5));
    check("1. Plan now shows PLANNING for rows 2 and 4", p2.rows.find((r: any) => r.excelRow === 2).canonicalStatus === "PLANNING" && p2.rows.find((r: any) => r.excelRow === 4).canonicalStatus === "PLANNING");

    // ═══ 2 ═══
    console.log("\n=== 2. Stale approved fingerprint ===\n");
    const stale = tool(["--execute", `--approved-plan-fingerprint=${p1.planFingerprint}`]);
    check("2. EXECUTE with the fingerprint approved BEFORE the remap → exit 2, nothing written", stale.code === 2 && /differs from the approved/.test(stale.out) && (await inDb()) === 0, stale.out.slice(-300));

    // ═══ 3 ═══
    console.log("\n=== 3. Change between validation and write (real concurrency) ===\n");
    const payload = (tag: string, statusDefId: string, projectStatus: any) => ({ title: `${T} Conc ${tag}`, externalSourceId: `hic-${tag}-${RUN_ID}`, departmentId: belongs.id, implementationDepartmentIds: [team.id], projectStatusDefinitionId: statusDefId, projectStatus, expectedTotalInitialDays: 1, ownerIds: [owner.id] });
    const nothingFor = async (tag: string) => (await prisma.projectRequest.count({ where: { externalSourceId: `hic-${tag}-${RUN_ID}` } })) === 0 && (await prisma.project.count({ where: { title: `${T} Conc ${tag}` } })) === 0;
    // a) remap already committed before the service reads the definition.
    const defA = await mkDef("ConcA", ProjectStatus.IN_PROGRESS);
    await prisma.projectStatusDefinition.update({ where: { id: defA.id }, data: { canonicalStatus: ProjectStatus.ON_HOLD } });
    const ra = await createHistoricalProjectRequest(payload("a", defA.id, ProjectStatus.IN_PROGRESS) as any);
    check("3a. Remap committed before the service read → invalid_status_definition, nothing written", !ra.ok && ra.error.code === "invalid_status_definition" && (await nothingFor("a")), JSON.stringify(ra));
    // b) remap in flight during the row write.
    const defB = await mkDef("ConcB", ProjectStatus.IN_PROGRESS);
    let commitRemap!: () => void; let remapApplied!: () => void;
    const applied = new Promise<void>((r) => (remapApplied = r));
    const remapTx = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`UPDATE "ProjectStatusDefinition" SET "canonicalStatus" = 'ON_HOLD' WHERE id = $1`, defB.id);
      remapApplied();
      await new Promise<void>((r) => (commitRemap = r));
    }, { timeout: 60000, maxWait: 10000 });
    await applied;
    const waitersBefore = await lockWaiters();
    const importB = createHistoricalProjectRequest(payload("b", defB.id, ProjectStatus.IN_PROGRESS) as any).then((x) => ({ x, e: "" }), (e) => ({ x: null, e: String(e?.message ?? e) }));
    const blocked = await waitFor(async () => (await lockWaiters()) > waitersBefore);
    check("3b. The row write BLOCKS on the definition row while the remap is uncommitted (observed Lock wait)", blocked);
    commitRemap(); await remapTx;
    const resB = await importB;
    check("3b. After the remap commits, the INSERT sees it → project_status_mismatch, nothing written (Request rolled back too)", /project_status_mismatch/.test(resB.e) && (await nothingFor("b")), resB.e.slice(-200) || JSON.stringify(resB.x));
    // c) remap attempted after the Project row exists but before commit.
    const defC = await mkDef("ConcC", ProjectStatus.IN_PROGRESS);
    let reached!: () => void; let release!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    pauseAfterProjectInsert = { reached: () => reached(), release: new Promise<void>((r) => (release = r)) };
    const importC = createHistoricalProjectRequest(payload("c", defC.id, ProjectStatus.IN_PROGRESS) as any);
    await reachedP;
    const waitersC = await lockWaiters();
    const remapC = err(() => prisma.projectStatusDefinition.update({ where: { id: defC.id }, data: { canonicalStatus: ProjectStatus.ON_HOLD } }));
    const remapBlocked = await waitFor(async () => (await lockWaiters()) > waitersC);
    check("3c. A remap attempted while the import transaction holds the row BLOCKS (observed Lock wait)", remapBlocked);
    release();
    const resC = await importC;
    const remapErr = await remapC;
    if (resC.ok) ids.extra.push(resC.projectRequestId);
    const projC = resC.ok ? await prisma.project.findUnique({ where: { id: resC.projectId }, select: { status: true, statusDefinitionId: true } }) : null;
    check("3c. The import commits consistently (IN_PROGRESS + its exact definition)", resC.ok && projC?.status === ProjectStatus.IN_PROGRESS && projC?.statusDefinitionId === defC.id, JSON.stringify(resC));
    check("3c. …and the remap is then REJECTED (project_status_in_use); definition unchanged", /project_status_in_use/.test(remapErr) && (await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { id: defC.id } })).canonicalStatus === ProjectStatus.IN_PROGRESS, remapErr.slice(-200));
    check("3. Service fingerprint now includes the canonical status (same definition, different status → different fingerprint)", computeImportPayloadFingerprint(payload("x", defC.id, ProjectStatus.IN_PROGRESS) as any) !== computeImportPayloadFingerprint(payload("x", defC.id, ProjectStatus.PLANNING) as any));

    // ═══ 4 ═══
    console.log("\n=== 4. Partial execution and recovery ===\n");
    const FP = p2.planFingerprint;
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION hic_fail_${RUN_ID}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure'; END $f$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER hic_fail_${RUN_ID} BEFORE INSERT ON "ProjectRequest" FOR EACH ROW WHEN (NEW.title = '${T} Row C') EXECUTE FUNCTION hic_fail_${RUN_ID}()`);
    const part = tool(["--execute", `--approved-plan-fingerprint=${FP}`]);
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS hic_fail_${RUN_ID} ON "ProjectRequest"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS hic_fail_${RUN_ID}()`);
    check("4. Row 4 fails → exit 4; rows 2, 3 committed, row 4 nothing", part.code === 4 && (await inDb()) === 2 && (await prisma.projectRequest.count({ where: { title: `${T} Row C` } })) === 0, part.out.slice(-300));
    const remapUsed = await err(() => prisma.projectStatusDefinition.update({ where: { id: defNS.id }, data: { canonicalStatus: ProjectStatus.IN_PROGRESS } }));
    check("4. The definition already used by imported row 2 can no longer be remapped (project_status_in_use)", /project_status_in_use/.test(remapUsed), remapUsed.slice(-200));
    tool(); const rp = await report();
    check("4. Recovery PLAN: same fingerprint; ALREADY_IMPORTED 2 + READY 2", rp.planFingerprint === FP && rp.totals.ALREADY_IMPORTED === 2 && rp.totals.READY === 2, JSON.stringify(rp.totals));
    const rec = tool(["--execute", `--approved-plan-fingerprint=${FP}`]);
    check("4. Recovery EXECUTE: creates only the remaining 2, verified 4/4", rec.code === 0 && /Created 2, already existed 2; batch records in database 4\/4/.test(rec.out), rec.out.slice(-300));
    const statuses = await prisma.project.findMany({ where: { projectRequest: { externalSourceId: { in: ids.ext } } }, select: { title: true, status: true, statusDefinitionId: true } });
    check("4. Imported statuses follow the approved plan (Not Started → PLANNING, In Progress → IN_PROGRESS), exact definitions", statuses.length === 4 && statuses.every((s) => (s.statusDefinitionId === defNS.id && s.status === ProjectStatus.PLANNING) || (s.statusDefinitionId === defIP.id && s.status === ProjectStatus.IN_PROGRESS)), JSON.stringify(statuses));
    const again = tool(["--execute", `--approved-plan-fingerprint=${FP}`]);
    check("4. Re-run: nothing new, still verified", again.code === 0 && /Created 0, already existed 4/.test(again.out));
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { projectRequest: { OR: [{ externalSourceId: { in: ids.ext } }, { id: { in: ids.extra } }] } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { OR: [{ externalSourceId: { in: ids.ext } }, { id: { in: ids.extra } }] } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["defs", () => prisma.projectStatusDefinition.deleteMany({ where: { id: { in: ids.defs } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["tmp", () => fs.rm(tmp, { recursive: true, force: true })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
