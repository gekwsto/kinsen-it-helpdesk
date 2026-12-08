/**
 * Historical import — 2026-12 "Project List" batch: end-to-end verification
 * against SYNTHETIC records that mirror the production dry-run scenarios
 * (never the real workbook, never production data).
 *
 * Covers:
 *  G.  Gates (fail-closed): blank owner not excluded, title collision not
 *      excluded, wrong expected count, inactive owner → nothing written.
 *  M.  Manifest: explicit exclusions get no id / no entry; existing entries
 *      untouched; re-run byte-identical.
 *  P.  Plan mode writes nothing.
 *  E.  Execute: exact status definition (not the canonical sibling), owner,
 *      null Department Belongs to (missing AND ambiguous), explicitly empty
 *      Workspaces (audited), manual Expected Total Initial Days incl. null,
 *      automatic Actual Total Days, exact UTC calendar dates, audiences
 *      ("Group" ignored, missing omitted), responsible people (ambiguous
 *      omitted), IMPORTED/HISTORICAL_IMPORT, no fabricated workflow data,
 *      no notifications, no feedback obligations, metadata null.
 *  I.  Idempotency: re-run → ALREADY_EXISTED; same id + different payload →
 *      external_source_id_conflict, record unchanged.
 *  F.  Fingerprints of earlier-style inputs are byte-identical to the
 *      previous implementation's canonical form (earlier imports stay
 *      idempotent).
 *  R.  Atomic rollback: a failure inside the transaction leaves neither a
 *      Request nor a Project.
 *  D.  Database enforcement: STANDARD request without department and a
 *      non-historical Project without Workspace are both rejected.
 *  A.  Access: a missing department/Workspace never broadens access (legacy
 *      department members get nothing; global ADMIN, owners and audience
 *      keep their existing rights); Activities cannot be created in / linked
 *      into a Project without Department Belongs to; editing keeps the
 *      >= 1 Workspace rule for explicit Workspace changes.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-historical-import-project-list-batch.ts
 */
import { mock } from "node:test";
import * as React from "react";
import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
let failEmptyWorkspaceAudit = false;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const RUN_ID = Date.now();
const REPO = path.resolve(__dirname, "..");

const HEADERS = ["Ενεργό", "Τίτλος", "Group/Parent", "Status", "Team", "Team's Owner", "Expected Start Date", "Expected Finish Date", "Actual Start Date", "Actual Finish Date", "Total Days", "Project Owner", "Ticket ID", "Zoho Link", "Audiences", "Responsible People", "Feedback(s) User(s)"];
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

function runTool(script: string, args: string[]) {
  const r = spawnSync(process.execPath, ["--env-file=.env", "--require", "./scripts/test-support-server-only-stub.cjs", "--import", "tsx", script, ...args], { cwd: REPO, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

async function main() {
  const realAssign = await import("@/lib/services/workspace-assignment-service");
  mock.module("@/lib/services/workspace-assignment-service", {
    namedExports: {
      ...realAssign,
      // R: lets a test fail the transaction AFTER the Request and Project rows were written.
      recordHistoricalEmptyProjectWorkspaces: async (...a: Parameters<typeof realAssign.recordHistoricalEmptyProjectWorkspaces>) => {
        if (failEmptyWorkspaceAudit) throw new Error("injected failure inside the import transaction");
        return realAssign.recordHistoricalEmptyProjectWorkspaces(...a);
      },
    },
  });

  const ExcelJS = (await import("exceljs")).default;
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, MembershipSource, DepartmentRole, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { createHistoricalProjectRequest, computeImportPayloadFingerprint } = await import("@/lib/services/project-request-historical-import-service");
  const { hasProjectViewAccess } = await import("@/lib/services/project-access-service");
  const { canEditProjectFields, canDeleteProject, getProjectWorkspaceIds } = await import("@/lib/services/workspace-authorization-service");
  const { canViewProjectRequest } = await import("@/lib/services/project-request-service");
  const { buildProjectListWhere, buildImplementationScopeWhere } = await import("@/lib/services/department-scope-service");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hi-batch-test-"));
  const ids = { depts: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], activities: [] as string[], requests: [] as string[], statusDefs: [] as string[] };
  const req = (b?: unknown, method = "PATCH") => new NextRequest("http://localhost/x", { method, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const user = async (tag: string, name?: string, role: any = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `hib-${tag}-${RUN_ID}@kinsen.gr`, name: name ?? `HIB ${tag} ${RUN_ID}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return u;
  };
  const dept = async (name: string, slug: string) => { const x = await createDepartment({ name, slug: `${slug}-${RUN_ID}` }); ids.depts.push(x.id); return x; };
  const role = async (tag: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `HIB_${tag}_${RUN_ID}`, name: `HIB ${tag} ${RUN_ID}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  const admin = await user("admin", undefined, Role.ADMIN);
  try {
    // ── Synthetic reference data mirroring the production scenarios ──
    const T = `HIB${RUN_ID}`;
    const deptBelongs = await dept(`${T} ICT Infrastructure`, "hib-ict");
    const team = await dept(`${T} Team Infra`, "hib-team");
    const audDept = await dept(`${T} Marketing`, "hib-mkt");
    await dept(`${T} Human Resources`, "hib-hr1");
    await dept(`${T} Human Resources`, "hib-hr2"); // ambiguous name, like production
    const ownerA = await user("ownerA", `${T} Spiros Owner`);
    const ownerB = await user("ownerB", `${T} Maria Owner`);
    const resp = await user("resp", `${T} Nikos Responsible`);
    await user("dupA", `${T} Dimitris Twin`);
    await user("dupB", `${T} Dimitris Twin`); // ambiguous responsible person
    const mkDef = async (tag: string, label: string, canonicalStatus: any) => {
      const x = await prisma.projectStatusDefinition.create({ data: { key: `HIB_${tag}_${RUN_ID}`, label, canonicalStatus, isActive: true } });
      ids.statusDefs.push(x.id);
      return x;
    };
    const defDelivered = await mkDef("DELIVERED", `${T} Delivered`, ProjectStatus.COMPLETED); // sibling of the system "Completed"
    const defNotStarted = await mkDef("NOT_STARTED", `${T} Not Started`, ProjectStatus.PLANNING);
    const defInProgress = await mkDef("IN_PROGRESS", `${T} In Progress`, ProjectStatus.IN_PROGRESS);
    const collision = await fixtureCreateProject(prisma, { data: { title: `${T} Existing Project`, departmentId: deptBelongs.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [deptBelongs.id] });
    ids.projects.push(collision.id);
    const collisionBefore = await prisma.project.findUniqueOrThrow({ where: { id: collision.id }, select: { updatedAt: true, title: true } });

    // ── Synthetic workbook (rows 2..7) ──
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Project List");
    ws.addRow(HEADERS);
    const row = (o: Record<string, unknown>) => ws.addRow(HEADERS.map((h) => (o[h] === undefined ? null : o[h])));
    row({ "Ενεργό": true, "Τίτλος": `${T} Full Row`, "Group/Parent": "Some Parent", Status: `${T} Delivered`, Team: team.name, "Team's Owner": ownerA.name, "Expected Start Date": d("2025-06-02"), "Expected Finish Date": d("2026-06-30"), "Actual Start Date": d("2025-06-02"), "Actual Finish Date": d("2025-06-27"), "Total Days": 155, "Project Owner": deptBelongs.name, "Ticket ID": "T-1", "Zoho Link": "https://zoho.example/1", Audiences: `Group, ${audDept.name}, ${T} Missing Dept`, "Responsible People": `${resp.name}, ${T} Dimitris Twin, ${T} Nobody`, "Feedback(s) User(s)": "someone" }); // 2
    row({ "Ενεργό": false, "Τίτλος": `${T} Empty Workspace`, Status: `${T} In Progress`, Team: `${T} Erp`, "Team's Owner": ownerB.name, "Actual Start Date": d("2026-06-23"), "Actual Finish Date": d("2026-06-26"), "Project Owner": `${T} Finance Directory`, Audiences: "Group" }); // 3
    row({ "Τίτλος": `${T} Ambiguous Department`, Status: `${T} Not Started`, Team: team.name, "Team's Owner": ownerA.name, "Expected Start Date": d("2026-01-05"), "Total Days": 0, "Project Owner": `${T} Human Resources` }); // 4
    row({ "Τίτλος": `${T} Blank Owner`, Status: `${T} Delivered`, Team: team.name, "Project Owner": deptBelongs.name, "Total Days": 3 }); // 5
    row({ "Τίτλος": `${T} Existing Project`, Status: `${T} Delivered`, Team: team.name, "Team's Owner": ownerA.name, "Project Owner": deptBelongs.name, "Total Days": 4 }); // 6
    row({ "Τίτλος": `${T} Only Group`, Status: `${T} Delivered`, Team: team.name, "Team's Owner": ownerB.name, "Project Owner": deptBelongs.name, Audiences: "Group", "Responsible People": `${T} Dimitris Twin`, "Total Days": 12 }); // 7
    for (let i = 8; i <= 13; i++) row({ "Τίτλος": `${T} Plain ${i}`, Status: `${T} In Progress`, Team: team.name, "Team's Owner": ownerA.name, "Project Owner": deptBelongs.name, "Expected Start Date": d("2026-02-02"), "Total Days": i }); // 8..13
    const xlsx = path.join(tmp, "synthetic.xlsx");
    await wb.xlsx.writeFile(xlsx);
    const manifestPath = path.join(tmp, "manifest.json");
    const original = await fs.readFile(path.join(REPO, "scripts/historical-import/manifests/project-list-2026-11-23.json"), "utf8");
    await fs.writeFile(manifestPath, original);
    const originalManifest = JSON.parse(original);
    const authoritativeBefore = crypto.createHash("sha256").update(original).digest("hex");

    const importArgs = (extra: string[]) => [`--source=${xlsx}`, `--manifest=${manifestPath}`, "--confirm-database=kinsen_helpdesk", `--output=${path.join(tmp, "report.json")}`, ...extra];
    const legacyNull = await prisma.project.count({ where: { departmentId: null, OR: [{ projectRequestId: null }, { projectRequest: { source: { not: "HISTORICAL_IMPORT" } } }] } });
    const ack = `--acknowledge-nonhistorical-without-department=${legacyNull}`;
    const importer = "scripts/historical-import/project-list-import.ts";
    const countAll = async () => ({ p: await prisma.project.count(), r: await prisma.projectRequest.count() });

    // ═══ M. Manifest ═══
    console.log("\n=== M. Manifest (explicit exclusions) ===\n");
    let r = runTool("scripts/historical-import/generate-manifest.ts", [`--source=${xlsx}`, `--manifest=${manifestPath}`, "--approve-new", "--exclude-rows=5,6"]);
    check("generate-manifest --approve-new --exclude-rows=5,6 succeeds", r.code === 0, r.out);
    const m1 = await fs.readFile(manifestPath, "utf8");
    const man = JSON.parse(m1);
    check("Existing manifest entries are unchanged (verbatim, same order)", JSON.stringify(man.entries.slice(0, originalManifest.entries.length)) === JSON.stringify(originalManifest.entries));
    check("Top-level sourceFile of the first batch is preserved", man.sourceFile === originalManifest.sourceFile);
    const newEntries = man.entries.slice(originalManifest.entries.length);
    check("Exactly 10 new entries (the approved batch), each tagged with its source file", newEntries.length === 10 && newEntries.every((e: any) => e.sourceFile === "synthetic.xlsx"), JSON.stringify(newEntries.map((e: any) => e.naturalKey.title)));
    check("Skipped rows (blank owner 5, existing 6) received NO id and NO entry", !man.entries.some((e: any) => e.naturalKey.title === `${T} Blank Owner` || e.naturalKey.title === `${T} Existing Project`));
    check("No review-required file left behind", !(await fs.stat(manifestPath.replace(/\.json$/, ".review-required.json")).then(() => true).catch(() => false)));
    r = runTool("scripts/historical-import/generate-manifest.ts", [`--source=${xlsx}`, `--manifest=${manifestPath}`, "--approve-new", "--exclude-rows=5,6"]);
    check("Re-run is byte-identical (ids never regenerated)", r.code === 0 && (await fs.readFile(manifestPath, "utf8")) === m1);
    r = runTool("scripts/historical-import/generate-manifest.ts", [`--source=${xlsx}`, `--manifest=${path.join(tmp, "other.json")}`, "--exclude-rows=99"]);
    check("Unknown excluded row number aborts (never guessed)", r.code !== 0 && /not in the source file/.test(r.out), r.out.slice(-300));

    const SKIP = ["--skip-existing-rows=6", "--skip-no-owner-rows=5"];
    const BATCH = "--expected-count=10";
    const readReport = async () => JSON.parse(await fs.readFile(path.join(tmp, "report.json"), "utf8"));
    const batchIds = newEntries.map((e: any) => e.externalSourceId);
    const batchInDb = () => prisma.projectRequest.count({ where: { externalSourceId: { in: batchIds } } });

    // ═══ G. Gates ═══
    console.log("\n=== G. Fail-closed gates (nothing written) ===\n");
    const before = await countAll();
    r = runTool(importer, importArgs(["--skip-existing-rows=6", "--skip-no-owner-rows=", BATCH, ack]));
    check("Blank-owner row not classified → exit 2", r.code === 2 && /Project Owner is blank but the row is not in --skip-no-owner-rows/.test(r.out), r.out.slice(-400));
    r = runTool(importer, importArgs(["--skip-existing-rows=", "--skip-no-owner-rows=5", BATCH, ack]));
    check("Existing-title row not classified → exit 2 (existing record never overwritten)", r.code === 2 && /already has this title/.test(r.out), r.out.slice(-400));
    r = runTool(importer, importArgs(["--skip-existing-rows=6,7", "--skip-no-owner-rows=5", BATCH, ack]));
    check("Row listed as SKIPPED_EXISTING without a real collision → exit 2", r.code === 2 && /listed as SKIPPED_EXISTING but no other/.test(r.out), r.out.slice(-400));
    r = runTool(importer, importArgs(["--skip-existing-rows=6", "--skip-no-owner-rows=2,5", BATCH, ack]));
    check("Row listed as SKIPPED_NO_OWNER that has an owner → exit 2", r.code === 2 && /listed as SKIPPED_NO_OWNER but its Project Owner is not blank/.test(r.out), r.out.slice(-400));
    r = runTool(importer, importArgs([...SKIP, "--expected-count=11", ack]));
    check("Batch size differs from the approved count → exit 2", r.code === 2 && /Approved batch is 10 rows .*expected 11/.test(r.out), r.out.slice(-300));
    await prisma.user.update({ where: { id: ownerA.id }, data: { isActive: false } });
    r = runTool(importer, importArgs([...SKIP, BATCH, ack]));
    await prisma.user.update({ where: { id: ownerA.id }, data: { isActive: true } });
    check("Inactive owner → BLOCKED_OWNER_UNRESOLVED, exit 2 (never substituted)", r.code === 2 && /BLOCKED_OWNER_UNRESOLVED/.test(r.out), r.out.slice(-400));
    if (legacyNull > 0) {
      r = runTool(importer, importArgs([...SKIP, BATCH]));
      check("Non-historical Projects without department (not acknowledged) → exit 2", r.code === 2 && /no Department Belongs to/.test(r.out), r.out.slice(-300));
    }
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute"]));
    check("EXECUTE without an approved plan fingerprint → exit 2", r.code === 2 && /requires --approved-plan-fingerprint/.test(r.out), r.out.slice(-300));
    const after = await countAll();
    check("No Project / Request was written by any failed gate", after.p === before.p && after.r === before.r);

    // ═══ P. Plan ═══
    console.log("\n=== P. Plan mode + plan fingerprint ===\n");
    r = runTool(importer, importArgs([...SKIP, BATCH, ack]));
    const plan = await readReport();
    const FP = plan.planFingerprint as string;
    check("PLAN passes all gates and writes nothing", r.code === 0 && plan.mode === "PLAN" && JSON.stringify(await countAll()) === JSON.stringify(before), r.out.slice(-300));
    const cls = Object.fromEntries(plan.classification.map((c: any) => [c.excelRow, c.classification]));
    check("Row 6 classified SKIPPED_EXISTING, row 5 SKIPPED_NO_OWNER, the other 10 READY", cls[6] === "SKIPPED_EXISTING" && cls[5] === "SKIPPED_NO_OWNER" && [2, 3, 4, 7, 8, 9, 10, 11, 12, 13].every((n) => cls[n] === "READY"), JSON.stringify(cls));
    check("Totals: batch 10 / READY 10 / missing department 2 / missing workspace 1 / blank Total Days 1", plan.totals.batch === 10 && plan.totals.READY === 10 && plan.totals.withoutDepartmentBelongsTo === 2 && plan.totals.withoutImplementationWorkspace === 1 && plan.totals.expectedTotalInitialDaysBlank === 1, JSON.stringify(plan.totals));
    check("Plan fingerprint printed", /^[0-9a-f]{64}$/.test(FP) && r.out.includes(`PLAN FINGERPRINT: ${FP}`));
    runTool(importer, importArgs([...SKIP, BATCH, ack]));
    check("Plan fingerprint is deterministic", (await readReport()).planFingerprint === FP);
    await prisma.user.update({ where: { id: resp.id }, data: { name: `${T} Renamed` } });
    runTool(importer, importArgs([...SKIP, BATCH, ack]));
    const changedFp = (await readReport()).planFingerprint;
    await prisma.user.update({ where: { id: resp.id }, data: { name: resp.name } });
    check("A resolution change (responsible person no longer matches) changes the fingerprint", changedFp !== FP);
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${"0".repeat(64)}`]));
    check("EXECUTE with a fingerprint that is not the current plan → exit 2, nothing written", r.code === 2 && /differs from the approved/.test(r.out) && (await batchInDb()) === 0, r.out.slice(-300));

    // ═══ C. Concurrency ═══
    console.log("\n=== C. Concurrent import protection ===\n");
    let lockedRun = { code: -1 as number | null, out: "" };
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('kinsen-helpdesk:historical-import'))`);
      lockedRun = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${FP}`]));
    }, { timeout: 180000 });
    check("While another session holds the import lock → exit 5, nothing written", lockedRun.code === 5 && /holds the database lock/.test(lockedRun.out) && (await batchInDb()) === 0, lockedRun.out.slice(-300));

    // ═══ R1. Partial run: process killed mid-batch ═══
    console.log("\n=== R1. Partial run — importer killed after 2 rows ===\n");
    const killed = await new Promise<{ createdLines: number; code: number | null; signal: string | null }>((resolve) => {
      const child = spawn(process.execPath, ["--env-file=.env", "--require", "./scripts/test-support-server-only-stub.cjs", "--import", "tsx", importer, ...importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${FP}`])], { cwd: REPO });
      let createdLines = 0;
      child.stdout.on("data", (b) => { createdLines += (String(b).match(/: created/g) ?? []).length; if (createdLines >= 2) child.kill("SIGKILL"); });
      child.on("exit", (code, signal) => resolve({ createdLines, code, signal }));
    });
    const afterKill = await batchInDb();
    check("Importer was killed mid-run (SIGKILL) after 2 committed rows", killed.signal === "SIGKILL" && killed.createdLines >= 2, JSON.stringify(killed));
    check("Only whole rows exist: committed rows are complete, the in-flight row left nothing", (afterKill === 2 || afterKill === 3) && (await prisma.project.count({ where: { projectRequest: { externalSourceId: { in: batchIds } } } })) === afterKill, `requests=${afterKill}`);

    // ═══ R2. Deterministic row failure after several successes ═══
    console.log("\n=== R2. Row failure after several successful rows ===\n");
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION hib_fail_${RUN_ID}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure for row 10'; END $f$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER hib_fail_${RUN_ID} BEFORE INSERT ON "ProjectRequest" FOR EACH ROW WHEN (NEW.title = '${T} Plain 10') EXECUTE FUNCTION hib_fail_${RUN_ID}()`);
    runTool(importer, importArgs([...SKIP, BATCH, ack]));
    const recoveryPlan = await readReport();
    check("Recovery PLAN: same fingerprint, the approved batch is still 10 (ALREADY_IMPORTED + READY)", recoveryPlan.planFingerprint === FP && recoveryPlan.totals.batch === 10 && recoveryPlan.totals.ALREADY_IMPORTED === afterKill && recoveryPlan.totals.READY === 10 - afterKill, JSON.stringify(recoveryPlan.totals));
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${FP}`]));
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS hib_fail_${RUN_ID} ON "ProjectRequest"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS hib_fail_${RUN_ID}()`);
    const afterFail = await batchInDb();
    const failRep = await readReport();
    check("Row 10 fails → exit 4 with recovery instructions", r.code === 4 && /Row 10 failed/.test(r.out) && /re-run EXECUTE/.test(r.out), r.out.slice(-400));
    check("Rows before row 10 committed (rows 2..9 = 6 batch rows), row 10 rolled back completely", afterFail === 6 && (await prisma.projectRequest.count({ where: { title: `${T} Plain 10` } })) === 0 && (await prisma.project.count({ where: { title: `${T} Plain 10` } })) === 0, `batch=${afterFail}`);
    check("Report records the failed row", failRep.results.some((x: any) => x.excelRow === 10 && x.outcome === "FAILED"));

    // ═══ R3. Recovery run ═══
    console.log("\n=== R3. Recovery: same approved fingerprint imports only the remainder ===\n");
    const notifBefore = await prisma.notification.count();
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, `--imported-by-email=${admin.email}`, "--execute", `--approved-plan-fingerprint=${FP}`]));
    const rep = await readReport();
    const createdNow = rep.results.filter((x: any) => x.outcome === "CREATED").length;
    const existedNow = rep.results.filter((x: any) => x.outcome === "ALREADY_EXISTED").length;
    check("Recovery run: exit 0, creates exactly the 4 remaining rows, recognises 6 as already imported", r.code === 0 && createdNow === 4 && existedNow === 6, `${r.code} created=${createdNow} existed=${existedNow} ${r.out.slice(-300)}`);
    check("Whole approved batch verified: 10/10 in database, 0 problems", rep.verification.batchRecordsInDatabase === 10 && rep.verification.problems.length === 0, JSON.stringify(rep.verification));
    check("No duplicate records for any batch id", (await batchInDb()) === 10 && (await prisma.project.count({ where: { projectRequest: { externalSourceId: { in: batchIds } } } })) === 10);
    for (const x of rep.results) { ids.projects.push(x.projectId); ids.requests.push(x.projectRequestId); }

    // ═══ E. Read-back of the imported data ═══
    console.log("\n=== E. Imported data ===\n");
    const byRow = (n: number) => rep.results.find((x: any) => x.excelRow === n);
    const load = (n: number) => prisma.project.findUniqueOrThrow({
      where: { id: byRow(n).projectId },
      include: { projectRequest: true, implementationWorkspaces: true, owners: true, audienceDepartments: true, responsiblePeople: true, feedbackRequests: true },
    });
    const p2 = await load(2), p3 = await load(3), p4 = await load(4), p7 = await load(7);
    check("Exact status definition chosen (Delivered), NOT the canonical sibling 'Completed'", p2.statusDefinitionId === defDelivered.id && p2.status === ProjectStatus.COMPLETED);
    check("Not Started → PLANNING definition; In Progress definition exact", p4.statusDefinitionId === defNotStarted.id && p4.status === ProjectStatus.PLANNING && p3.statusDefinitionId === defInProgress.id);
    check("Owner = Team's Owner (Project.ownerId and owners)", p2.ownerId === ownerA.id && p2.owners.map((o) => o.id).join() === ownerA.id && p3.ownerId === ownerB.id);
    check("Department Belongs to resolved on both Project and Request", p2.departmentId === deptBelongs.id && p2.projectRequest!.departmentId === deptBelongs.id);
    check("Missing Department Belongs to → null on Project AND Request", p3.departmentId === null && p3.projectRequest!.departmentId === null);
    check("AMBIGUOUS Department Belongs to → null (never chosen)", p4.departmentId === null && p4.projectRequest!.departmentId === null);
    check("Implemented by resolved → that Workspace only", p2.implementationWorkspaces.map((w) => w.departmentId).join() === team.id);
    check("Implemented by unresolved → EMPTY (not defaulted to Department Belongs to)", p3.implementationWorkspaces.length === 0);
    const emptyAudit = await prisma.workspaceAssignmentAuditEvent.findFirst({ where: { entityId: p3.id, action: "WORKSPACES_INITIALIZED" } });
    check("Empty Workspaces are audited (explicitlyEmpty)", (emptyAudit?.metadata as any)?.explicitlyEmpty === true);
    check("Expected Total Initial Days = Total Days verbatim, MANUAL", p2.expectedTotalInitialDays === 155 && p2.expectedTotalInitialDaysOverridden && p4.expectedTotalInitialDays === 0 && p4.expectedTotalInitialDaysOverridden);
    check("Blank Total Days → null, still MANUAL (never calculated)", p3.expectedTotalInitialDays === null && p3.expectedTotalInitialDaysOverridden);
    check("Actual Total Days: working days when both actual dates exist (both days included, holidays excluded: Tue 23 → Fri 26 June = 4; Mon 2025-06-02 → Fri 06-27 = 20)", p3.actualTotalDays === 4 && p2.actualTotalDays === 20 && !p3.actualTotalDaysOverridden, `${p3.actualTotalDays} ${p2.actualTotalDays}`);
    check("Actual Total Days null when an actual date is missing", p4.actualTotalDays === null && p7.actualTotalDays === null);
    const iso = (x: Date | null) => x?.toISOString() ?? null;
    check("Dates stored as exact calendar dates (UTC midnight), blanks null", iso(p2.expectedStartDate) === "2025-06-02T00:00:00.000Z" && iso(p2.expectedFinishDate) === "2026-06-30T00:00:00.000Z" && iso(p2.startDate) === "2025-06-02T00:00:00.000Z" && iso(p2.endDate) === "2025-06-27T00:00:00.000Z" && p3.expectedStartDate === null && p4.endDate === null);
    check("Audiences: matched Department only ('Group' ignored, missing omitted)", p2.audienceDepartments.map((a) => a.id).join() === audDept.id && p3.audienceDepartments.length === 0);
    check("Responsible People: resolved only (ambiguous and missing omitted)", p2.responsiblePeople.map((x) => x.id).join() === resp.id && p7.responsiblePeople.length === 0);
    const r2 = p2.projectRequest!;
    check("Request: HISTORICAL_IMPORT / IMPORTED, one per Project", r2.source === "HISTORICAL_IMPORT" && r2.status === "IMPORTED" && r2.id === p2.projectRequestId);
    check("No fabricated requester / submission / approval data", r2.requesterId === null && r2.submittedAt === null && r2.approverId === null && r2.approvedAt === null && r2.businessAssessment === null);
    check("Ignored columns not persisted (metadata null; no Parent)", r2.historicalSourceMetadata === null && p2.parentId === null);
    check("No feedback obligation on a Delivered (COMPLETED) import", p2.feedbackRequestedAt === null && p2.feedbackRequests.length === 0 && p7.feedbackRequests.length === 0);
    check("No notification created by the import", (await prisma.notification.count()) === notifBefore);
    check("SKIPPED_EXISTING record left untouched; SKIPPED rows created nothing", JSON.stringify(await prisma.project.findUniqueOrThrow({ where: { id: collision.id }, select: { updatedAt: true, title: true } })) === JSON.stringify(collisionBefore) && (await prisma.project.count({ where: { title: `${T} Existing Project` } })) === 1 && (await prisma.projectRequest.count({ where: { title: { in: [`${T} Existing Project`, `${T} Blank Owner`] } } })) === 0 && (await prisma.project.count({ where: { title: `${T} Blank Owner` } })) === 0);
    check("Authoritative manifest in the repository was not modified", crypto.createHash("sha256").update(await fs.readFile(path.join(REPO, "scripts/historical-import/manifests/project-list-2026-11-23.json"), "utf8")).digest("hex") === authoritativeBefore);

    // ═══ I. Idempotency / never overwrite ═══
    console.log("\n=== I. Idempotency and fingerprint conflicts ===\n");
    const counts = await countAll();
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${FP}`]));
    const rep2 = await readReport();
    check("Re-run: all 10 ALREADY_EXISTED, nothing new written", r.code === 0 && rep2.results.every((x: any) => x.outcome === "ALREADY_EXISTED") && JSON.stringify(await countAll()) === JSON.stringify(counts), r.out.slice(-400));
    const storedFp = r2.historicalImportFingerprint!;
    await prisma.$executeRawUnsafe(`UPDATE "ProjectRequest" SET "historicalImportFingerprint" = $1 WHERE id = $2`, "f".repeat(64), r2.id);
    r = runTool(importer, importArgs([...SKIP, BATCH, ack, "--execute", `--approved-plan-fingerprint=${FP}`]));
    await prisma.$executeRawUnsafe(`UPDATE "ProjectRequest" SET "historicalImportFingerprint" = $1 WHERE id = $2`, storedFp, r2.id);
    check("Fingerprint conflict on an imported row → exit 2 (fail closed), nothing written", r.code === 2 && /fingerprint conflict/.test(r.out) && JSON.stringify(await countAll()) === JSON.stringify(counts), r.out.slice(-300));
    const planned2 = plan.rows.find((x: any) => x.excelRow === 2);
    const p2Before = await prisma.project.findUniqueOrThrow({ where: { id: p2.id }, select: { updatedAt: true, expectedTotalInitialDays: true } });
    const conflict = await createHistoricalProjectRequest({ title: p2.title, externalSourceId: planned2.externalSourceId, departmentId: deptBelongs.id, implementationDepartmentIds: [team.id], projectStatusDefinitionId: defDelivered.id, expectedTotalInitialDays: 999, ownerIds: [ownerA.id] });
    check("Service: same externalSourceId + different payload → external_source_id_conflict", !conflict.ok && conflict.error.code === "external_source_id_conflict");
    check("…and the existing record is unchanged", JSON.stringify(await prisma.project.findUniqueOrThrow({ where: { id: p2.id }, select: { updatedAt: true, expectedTotalInitialDays: true } })) === JSON.stringify(p2Before));

    // ═══ F. Fingerprint compatibility ═══
    console.log("\n=== F. Fingerprints of earlier imports ===\n");
    // Canonical form of the PREVIOUS implementation (verbatim field order/defaults).
    const legacyFingerprint = (i: any) => {
      const nd = (x: Date | null | undefined) => (x ? x.toISOString() : null);
      const ns = (x: string[] | undefined) => [...(x ?? [])].sort();
      const c = {
        title: i.title, description: i.description ?? null, importance: i.importance ?? null, teamConcerned: i.teamConcerned ?? null, expectedBenefits: i.expectedBenefits ?? null,
        replacesExisting: i.replacesExisting ?? false, replacementDescription: i.replacesExisting ? i.replacementDescription ?? null : null, departmentId: i.departmentId,
        ...(i.implementationDepartmentIds?.length ? { implementationDepartmentIds: ns(i.implementationDepartmentIds) } : {}),
        requesterId: i.requesterId ?? null, requesterDepartmentId: i.requesterDepartmentId ?? null, submittedAt: nd(i.submittedAt), approverId: i.approverId ?? null, approvedAt: nd(i.approvedAt), businessAssessment: i.businessAssessment ?? null,
        projectStatus: i.projectStatus, projectTitle: i.projectTitle ?? null, projectDescription: i.projectDescription !== undefined ? i.projectDescription : null,
        startDate: nd(i.startDate), endDate: nd(i.endDate), expectedStartDate: nd(i.expectedStartDate), expectedFinishDate: nd(i.expectedFinishDate),
        historicalSourceMetadata: { feedbackUsers: i.historicalSourceMetadata?.feedbackUsers ?? null, originalEstimatedCost: i.historicalSourceMetadata?.originalEstimatedCost ?? null, originalActualCost: i.historicalSourceMetadata?.originalActualCost ?? null, originalTotalDays: i.historicalSourceMetadata?.originalTotalDays ?? null },
        ownerIds: ns(i.ownerIds), audienceIds: ns(i.audienceIds), audienceDepartmentIds: ns(i.audienceDepartmentIds), audienceBusinessUnitIds: ns(i.audienceBusinessUnitIds), responsiblePeopleIds: ns(i.responsiblePeopleIds),
      };
      return crypto.createHash("sha256").update(JSON.stringify(c)).digest("hex");
    };
    const earlier = [
      { title: "Earlier A", externalSourceId: "x1", departmentId: "d1", projectStatus: ProjectStatus.COMPLETED, ownerIds: ["u2", "u1"] },
      { title: "Earlier B", externalSourceId: "x2", departmentId: "d1", implementationDepartmentIds: ["w2", "w1"], projectStatus: ProjectStatus.IN_PROGRESS, ownerIds: ["u1"], startDate: d("2025-01-01"), expectedStartDate: d("2025-01-02"), historicalSourceMetadata: { feedbackUsers: "x", originalTotalDays: 10 }, audienceDepartmentIds: ["a2", "a1"], responsiblePeopleIds: ["r1"] },
      { title: "Earlier C", externalSourceId: "x3", description: null, importance: 3, departmentId: "d2", projectStatus: ProjectStatus.ON_HOLD, ownerIds: ["u3"], replacesExisting: true, replacementDescription: "old", approverId: "u9", approvedAt: d("2024-05-05") },
    ];
    check("Earlier-style inputs fingerprint byte-identically to the previous implementation", earlier.every((i) => computeImportPayloadFingerprint(i as any) === legacyFingerprint(i)));
    check("A new optional field changes the fingerprint (it is part of the identity)", computeImportPayloadFingerprint({ ...earlier[0], expectedTotalInitialDays: null } as any) !== legacyFingerprint(earlier[0]));

    // ═══ R. Atomic rollback ═══
    console.log("\n=== R. Atomic rollback ===\n");
    failEmptyWorkspaceAudit = true;
    let threw = false;
    try {
      await createHistoricalProjectRequest({ title: `${T} Rollback`, externalSourceId: `hib-rollback-${RUN_ID}`, departmentId: null, noImplementationWorkspaces: true, projectStatusDefinitionId: defInProgress.id, ownerIds: [ownerA.id] });
    } catch { threw = true; }
    failEmptyWorkspaceAudit = false;
    check("A failure after both rows were written rolls back the whole import", threw && (await prisma.projectRequest.count({ where: { externalSourceId: `hib-rollback-${RUN_ID}` } })) === 0 && (await prisma.project.count({ where: { title: `${T} Rollback` } })) === 0);

    // ═══ D. Database enforcement ═══
    console.log("\n=== D. Database enforcement ===\n");
    const err = async (f: () => Promise<unknown>) => { try { await f(); return ""; } catch (e) { return String((e as Error).message); } };
    let m = await err(() => prisma.projectRequest.create({ data: { title: `${T} Std no dept`, source: "STANDARD", status: "PENDING_APPROVAL", requesterId: admin.id } as any }));
    check("STANDARD request without department → rejected by CHECK", /ProjectRequest_departmentId_required_unless_historical|check constraint/i.test(m), m.slice(-200));
    m = await err(() => prisma.$transaction(async (tx) => {
      const rq = await tx.projectRequest.create({ data: { title: `${T} Std`, source: "STANDARD", status: "APPROVED", departmentId: deptBelongs.id, requesterId: admin.id } });
      await tx.project.create({ data: { title: `${T} Std project`, ownerId: admin.id, departmentId: deptBelongs.id, projectRequestId: rq.id } });
    }));
    check("Project of a STANDARD request without Workspace → rejected at commit", /project_implementation_workspace_required|at least one implementation Workspace/.test(m), m.slice(-200));
    m = await err(() => prisma.project.create({ data: { title: `${T} Manual no ws`, ownerId: admin.id, departmentId: deptBelongs.id } }));
    check("Manual Project without Workspace → rejected", /implementation Workspace/.test(m), m.slice(-200));
    check("Nothing from the rejected writes persisted", (await prisma.project.count({ where: { title: { in: [`${T} Std project`, `${T} Manual no ws`] } } })) === 0 && (await prisma.projectRequest.count({ where: { title: { in: [`${T} Std no dept`, `${T} Std`] } } })) === 0);

    // ═══ A. Access — missing assignments never broaden ═══
    console.log("\n=== A. Access ===\n");
    const pm = await role("PM", ["project.view", "project.edit", "project.delete", "project.create", "activity.view", "activity.create", "activity.edit", "projectRequest.approve"]);
    const legacy = await prisma.department.findUniqueOrThrow({ where: { slug: process.env.DEFAULT_DEPARTMENT_SLUG || "it" }, select: { id: true } });
    const legacyMember = await user("legacy"); await member(legacyMember.id, legacy.id, pm.id);
    const audMember = await user("aud"); await member(audMember.id, audDept.id, pm.id);
    const teamMember = await user("team"); await member(teamMember.id, team.id, pm.id);
    const a = (u: { id: string }, r: any = Role.USER) => ({ userId: u.id, role: r, customRoleId: null });
    const ref3 = { id: p3.id, departmentId: null, workspaceIds: await getProjectWorkspaceIds(p3.id) };
    check("Legacy-department member: cannot VIEW a project without department/Workspace", !(await hasProjectViewAccess(legacyMember.id, Role.USER, null, { id: p3.id, departmentId: null, projectRequestId: p3.projectRequestId })));
    check("Legacy-department member: cannot EDIT or DELETE it", !(await canEditProjectFields(a(legacyMember), ref3)) && !(await canDeleteProject(a(legacyMember), ref3)));
    check("Legacy-department approver: cannot view its Request", !(await canViewProjectRequest(legacyMember.id, Role.USER, null, { id: p3.projectRequestId!, requesterId: null, departmentId: null })));
    const listWhere = await buildProjectListWhere(legacyMember.id, Role.USER);
    check("Legacy-department member: not in project lists / dashboard / search scope", (await prisma.project.count({ where: { AND: [listWhere as any, { id: { in: [p3.id, p4.id] } }] } })) === 0);
    const implWhere = await buildImplementationScopeWhere(legacyMember.id, Role.USER, "project.view");
    check("Legacy-department member: not in Gantt / Resource Planning scope", (await prisma.project.count({ where: { AND: [implWhere as any, { id: p3.id }] } })) === 0);
    as(legacyMember);
    const getRes = await projectRoute.GET(req(undefined, "GET"), ctx(p3.id));
    check("GET /api/projects/[id] as legacy member → denied", getRes.status === 403 || getRes.status === 404, String(getRes.status));
    const control = await fixtureCreateProject(prisma, { data: { title: `${T} Legacy control`, departmentId: legacy.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [legacy.id] });
    ids.projects.push(control.id);
    check("Control: same member still sees projects of their own (legacy) department", await hasProjectViewAccess(legacyMember.id, Role.USER, null, { id: control.id, departmentId: legacy.id, projectRequestId: null }));
    check("Global ADMIN: view + edit", (await hasProjectViewAccess(admin.id, Role.ADMIN, null, { id: p3.id, departmentId: null, projectRequestId: p3.projectRequestId })) && (await canEditProjectFields(a(admin, Role.ADMIN), ref3)));
    check("Owner: view (existing request-origin owner rule), no edit", (await hasProjectViewAccess(ownerB.id, Role.USER, null, { id: p3.id, departmentId: null, projectRequestId: p3.projectRequestId })) && !(await canEditProjectFields(a(ownerB), ref3)));
    check("Audience Department member: view only (existing audience rule)", (await hasProjectViewAccess(audMember.id, Role.USER, null, { id: p2.id, departmentId: deptBelongs.id, projectRequestId: p2.projectRequestId })) && !(await canEditProjectFields(a(audMember), { id: p2.id, departmentId: deptBelongs.id, workspaceIds: [team.id] })));
    check("Implementation Workspace member of a department-less project (row 4): view, but no shared-field edit", (await hasProjectViewAccess(teamMember.id, Role.USER, null, { id: p4.id, departmentId: null, projectRequestId: p4.projectRequestId })) && !(await canEditProjectFields(a(teamMember), { id: p4.id, departmentId: null, workspaceIds: [team.id] })));

    // Activities never inherit a missing department.
    as(admin, Role.ADMIN);
    const taskType = await prisma.taskType.findFirstOrThrow({ where: { isActive: true }, select: { id: true } });
    const actRes = await activitiesPOST(req({ title: `${T} Act`, projectId: p4.id, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: team.id }], ownerId: admin.id, expectedStartDate: "2026-01-05", expectedFinishDate: "2026-01-09", taskSubTypeId: null }, "POST"));
    const actBody = await actRes.json().catch(() => ({}));
    check("Activity creation in a project without Department Belongs to → 400 project_department_required", actRes.status === 400 && actBody.code === "project_department_required", `${actRes.status} ${JSON.stringify(actBody)}`);
    const standalone = await fixtureCreateActivity(prisma, { data: { title: `${T} Standalone`, departmentId: team.id, projectId: null, createdById: admin.id } }, { workspaces: [team.id] });
    ids.activities.push(standalone.id);
    let linkErr = "";
    try { await prisma.$transaction((tx) => realAssign.linkActivityToProject(tx, { id: standalone.id, title: standalone.title }, p4.id, undefined, { userId: admin.id, label: "admin" })); } catch (e) { linkErr = (e as any).code ?? String(e); }
    check("Linking an Activity into it → project_department_required (activity unchanged)", linkErr === "project_department_required" && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: standalone.id } })).projectId === null, linkErr);

    // Editing.
    const patch1 = await projectRoute.PATCH(req({ description: "Edited by admin" }), ctx(p3.id));
    check("ADMIN can edit a shared field of a Workspace-less historical project; Workspaces stay empty", patch1.status === 200 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: p3.id } })) === 0, String(patch1.status) + " " + JSON.stringify(await patch1.json().catch(() => ({}))));
    const patch2 = await projectRoute.PATCH(req({ implementationWorkspaces: [] }), ctx(p3.id));
    check("Explicitly setting Workspaces to [] is still rejected (>= 1 rule for edits)", patch2.status >= 400 && patch2.status < 500, String(patch2.status));
    as(legacyMember);
    const patch3 = await projectRoute.PATCH(req({ description: "x" }), ctx(p3.id));
    check("Legacy-department member PATCH → 403", patch3.status === 403, String(patch3.status));
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["status defs", () => prisma.projectStatusDefinition.deleteMany({ where: { id: { in: ids.statusDefs } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["tmp", () => fs.rm(tmp, { recursive: true, force: true })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
