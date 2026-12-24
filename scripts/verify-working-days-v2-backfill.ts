/**
 * End-to-end verification of the working-days v2 backfill
 * (scripts/working-days-v2-backfill/) — ONLY against a DISPOSABLE database
 * created (all migrations) and dropped by this script. The database named in
 * DATABASE_URL is only ever read, to prove it was left untouched.
 *
 *   P  Provenance: every category on purpose-built records (manual,
 *      historical import, pre-indicator, inconsistent, changed after
 *      completion, reference-rule ambiguity, missing inputs, eligible,
 *      already current, holiday-affected).
 *   D  Dry run is the default and writes nothing.
 *   G  Apply gates: confirmation, fingerprint format, stale plan after a
 *      record change, after a holiday edit and after a holiday addition;
 *      calendar missing -> fails closed (never weekends-only).
 *   A  Apply: exactly the eligible fields change, to the current rule;
 *      manual / historical / uncertain untouched; updatedAt, dates,
 *      completion, taskSubTypeCost snapshot unchanged; ledger with original
 *      and recalculated days and costs; fingerprints recorded; derived
 *      costs follow.
 *   I  Idempotency: same fingerprint again = no-op; re-plan = 0 writes.
 *   R  Rollback version protection both ways (v1 tool refuses this real v2
 *      run; v2 tool refuses v1 runs); restores exactly (incl. updatedAt);
 *      idempotent.
 *   T  Transactional consistency: an injected failure part-way through apply
 *      or rollback leaves nothing changed (no run, no ledger, no restore).
 *   S  Rollback never overwrites a later change — duration value, manual
 *      override flags (Project + Activity), start/finish dates, completion
 *      date, cost snapshot, or a normal app edit — each detected from the
 *      recorded guard even when updatedAt did NOT move; conflicts abort
 *      unless --skip-conflicts, which keeps the later changes.
 *   O  Report files: apply/rollback --out and audit export; inside the ops
 *      container an output path outside /out is refused.
 *   V1 The frozen v1 tool still runs (read-only report) on the same database.
 *
 * Usage: node --env-file=.env --import tsx scripts/verify-working-days-v2-backfill.ts
 */
import { execFileSync } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { PrismaClient, Prisma } from "@prisma/client";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const BASE_URL = process.env.DATABASE_URL!;
const RUN = Date.now();
const urlFor = (db: string) => { const u = new URL(BASE_URL); u.pathname = `/${db}`; return u.toString(); };
const admin = new PrismaClient({ datasources: { db: { url: urlFor("postgres") } } });
const DB_NAME = `kh_wd2_${RUN}`;
const URL_ = urlFor(DB_NAME);
let OUT_DIR = ""; // report files (apply/rollback/audit --out), in a scratch dir removed at the end

const exec = (args: string[]) => execFileSync("npx", args, { env: { ...process.env, DATABASE_URL: URL_ }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const cli = (...args: string[]) => JSON.parse(exec(["tsx", "scripts/working-days-v2-backfill/cli.ts", ...args]));
/** Runs the CLI expecting failure; returns stderr (never contains connection details). */
const cliFail = (...args: string[]): string => {
  try { exec(["tsx", "scripts/working-days-v2-backfill/cli.ts", ...args]); return "UNEXPECTED SUCCESS"; } catch (e: any) { return String(e.stderr ?? e.message); }
};
const APPLY = (fp: string) => ["apply", "--approved-plan-fingerprint", fp, "--confirm", "APPLY WORKING DAYS V2 BACKFILL"];
const ROLLBACK = (id: string, ...extra: string[]) => ["rollback", "--run", id, "--confirm", "ROLLBACK WORKING DAYS V2 BACKFILL", ...extra];

async function snapshot(db: PrismaClient) {
  const projects = await db.$queryRawUnsafe<any[]>(`SELECT id, "expectedStartDate"::text, "expectedFinishDate"::text, "startDate"::text, "endDate"::text, status::text, "updatedAt"::text, "expectedTotalInitialDays", "expectedTotalInitialDaysOverridden", "actualTotalDays", "actualTotalDaysOverridden" FROM "Project" ORDER BY id`);
  const activities = await db.$queryRawUnsafe<any[]>(`SELECT id, "expectedStartDate"::text, "expectedFinishDate"::text, "startDate"::text, "completedAt"::text, status::text, "updatedAt"::text, "taskSubTypeCost"::text, "expectedDays", "expectedDaysOverridden", "actualDays" FROM "ProjectActivity" ORDER BY id`);
  return { projects, activities };
}
const realSnapshot = async () => {
  const db = new PrismaClient({ datasources: { db: { url: BASE_URL } } });
  try {
    const s = await snapshot(db);
    const runs = (await db.$queryRawUnsafe<any[]>(`SELECT count(*)::int AS n FROM "DurationBackfillRun"`))[0].n;
    const holidays = await db.$queryRawUnsafe<any[]>(`SELECT id, date::text, "isActive", "updatedAt"::text FROM "WorkingCalendarHoliday" ORDER BY id`);
    return JSON.stringify({ s, runs, holidays });
  } finally { await db.$disconnect(); }
};

async function main() {
  const realBefore = await realSnapshot();
  OUT_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "kh-wd2-reports-"));
  await admin.$executeRawUnsafe(`CREATE DATABASE "${DB_NAME}"`);
  const db = new PrismaClient({ datasources: { db: { url: URL_ } } });
  try {
    exec(["prisma", "migrate", "deploy"]);
    const q = (sql: string, ...p: unknown[]) => db.$executeRawUnsafe(sql, ...p);
    await q(`INSERT INTO "User"(id,email,"updatedAt") VALUES('u1','wd2-${RUN}@kinsen.gr',now())`);
    await q(`INSERT INTO "Department"(id,name,slug,"updatedAt") VALUES('d1','WD2','wd2-${RUN}',now())`);
    await q(`INSERT INTO "ProjectRequest"(id,title,"departmentId","updatedAt",source,status,"historicalSourceMetadata","externalSourceId") VALUES('prH','prH','d1',now(),'HISTORICAL_IMPORT','IMPORTED','{}'::jsonb,'prH')`);
    await q(`INSERT INTO "ProjectRequest"(id,title,"departmentId","requesterId","updatedAt",source,status) VALUES('prS','prS','d1','u1',now(),'STANDARD','APPROVED')`);
    const PRE = "2026-01-01 00:00:00"; // before the override indicators existed in this database
    const UPD = "2026-06-01 12:00:00";
    const P = (id: string, f: { pre?: boolean; es?: string; ef?: string; eti?: number | null; eo?: boolean; s?: string; e?: string; atd?: number | null; ao?: boolean; pr?: string }) =>
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "Project"(id,title,"ownerId","departmentId","createdAt","updatedAt","expectedStartDate","expectedFinishDate","expectedTotalInitialDays","expectedTotalInitialDaysOverridden","startDate","endDate","actualTotalDays","actualTotalDaysOverridden","projectRequestId")
           VALUES($1,$1,'u1','d1',${f.pre ? `'${PRE}'` : "now()"},'${UPD}',$2::timestamp,$3::timestamp,$4,$5,$6::timestamp,$7::timestamp,$8,$9,$10)`,
          id, f.es ?? null, f.ef ?? null, f.eti ?? null, f.eo ?? false, f.s ?? null, f.e ?? null, f.atd ?? null, f.ao ?? false, f.pr ?? null);
        await tx.projectImplementationWorkspace.create({ data: { projectId: id, departmentId: "d1" } });
      });
    const A = (id: string, f: { pre?: boolean; project?: string; es?: string; ef?: string; ed?: number | null; eo?: boolean; s?: string; c?: string; upd?: string; ad?: number | null; rate?: string | null }) =>
      db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `INSERT INTO "ProjectActivity"(id,title,"projectId","departmentId","createdAt","updatedAt","expectedStartDate","expectedFinishDate","expectedDays","expectedDaysOverridden","startDate","completedAt","actualDays","taskSubTypeCost",status,"isCompleted")
           VALUES($1,$1,$2,'d1',${f.pre ? `'${PRE}'` : "now()"},$3::timestamp,$4::timestamp,$5::timestamp,$6,$7,$8::timestamp,$9::timestamp,$10,$11::numeric,$12::"ActivityStatus",$13)`,
          id, f.project ?? null, f.upd ?? UPD, f.es ?? null, f.ef ?? null, f.ed ?? null, f.eo ?? false, f.s ?? null, f.c ?? null, f.ad ?? null, f.rate ?? null, f.c ? "COMPLETED" : "TODO", !!f.c);
        await tx.activityImplementationWorkspace.create({ data: { activityId: id, departmentId: "d1" } });
      });

    // Projects (v1 values = Mon–Fri, finish-exclusive, no holidays).
    await P("P_ok", { es: "2026-10-05", ef: "2026-10-09", eti: 4, s: "2026-10-05", e: "2026-10-12", atd: 5 }); // -> 5 / 6
    await P("P_pre", { pre: true, es: "2026-10-05", ef: "2026-10-09", eti: 4, s: "2026-10-05", e: "2026-10-12", atd: 5 }); // Estimated uncertain; Actual eligible
    await P("P_manual", { es: "2026-10-05", ef: "2026-10-09", eti: 4, eo: true, s: "2026-10-05", e: "2026-10-12", atd: 5, ao: true });
    await P("P_hist", { es: "2026-10-05", ef: "2026-10-09", eti: 4, s: "2026-10-05", e: "2026-10-12", atd: 5, pr: "prH" });
    await P("P_incons", { es: "2026-10-05", ef: "2026-10-09", eti: 7 });
    await P("P_holiday", { es: "2026-10-26", ef: "2026-10-31", eti: 5 }); // Ohi Day Wed 28, finish Sat: v1 5 -> 4
    await P("P_current", { es: "2026-12-24", ef: "2026-12-28", eti: 2 }); // v1 2 == current 2 (Christmas)
    await P("P_null", { es: "2026-10-05", ef: "2026-10-09", eti: null });
    await P("P_ro", { es: "2026-10-01", ef: "2026-10-30", eti: null, pr: "prS" });
    // Activities
    await A("A_ok", { es: "2026-10-05", ef: "2026-10-09", ed: 4, rate: "100.00" }); // -> 5, cost 400 -> 500
    await A("A_pre", { pre: true, es: "2026-10-05", ef: "2026-10-09", ed: 4, rate: "100.00" });
    await A("A_manual", { es: "2026-10-05", ef: "2026-10-09", ed: 4, eo: true, rate: "100.00" });
    await A("A_done", { s: "2026-10-05", c: "2026-10-12 10:00:00", upd: "2026-10-12 10:00:02", ad: 5, rate: "50.00" }); // -> 6, 250 -> 300
    await A("A_edited", { s: "2026-10-05", c: "2026-10-12 10:00:00", upd: "2026-10-14 09:00:00", ad: 5, rate: "50.00" });
    await A("A_ref", { es: "2026-10-01", s: "2026-10-05", ef: "2026-10-09", ed: 4, pre: true, c: "2026-10-12 10:00:00", upd: "2026-10-12 10:00:01", ad: 5, rate: "50.00" });
    await A("A_req", { project: "P_ro", es: "2026-10-05", ef: "2026-10-09", ed: 4, eo: true, c: "2026-10-12 10:00:00", upd: "2026-10-12 10:00:01", ad: 5, rate: "70.00" }); // actual -> 6
    await A("A_noref", { c: "2026-10-12 10:00:00", upd: "2026-10-12 10:00:01", ad: 9, rate: "10.00" });

    console.log("\n=== P/D. Provenance + dry run (default, read-only) ===\n");
    const before = await snapshot(db);
    const dry = cli();
    check("No command = dry run (read-only mode reported)", dry.mode === "dry-run (read-only)" && /^[0-9a-f]{64}$/.test(dry.planFingerprint));
    check("Dry run wrote nothing", JSON.stringify(await snapshot(db)) === JSON.stringify(before));
    const { loadV2Plan } = await import("./working-days-v2-backfill/plan");
    const plan = await loadV2Plan(db);
    const cat = (id: string, field: string) => plan.entries.find((e) => e.recordId === id && e.field === field)?.category;
    const PE = "Project.expectedTotalInitialDays", PA = "Project.actualTotalDays", AE = "ProjectActivity.expectedDays", AA = "ProjectActivity.actualDays";
    const expect: [string, string, string][] = [
      ["P_ok", PE, "ELIGIBLE"], ["P_ok", PA, "ELIGIBLE"], ["P_pre", PE, "UNCERTAIN_PRE_INDICATOR"], ["P_pre", PA, "ELIGIBLE"],
      ["P_manual", PE, "PROTECTED_MANUAL"], ["P_manual", PA, "PROTECTED_MANUAL"], ["P_hist", PE, "PROTECTED_HISTORICAL_IMPORT"], ["P_hist", PA, "PROTECTED_HISTORICAL_IMPORT"],
      ["P_incons", PE, "UNCERTAIN_INCONSISTENT"], ["P_holiday", PE, "ELIGIBLE"], ["P_current", PE, "ALREADY_CURRENT"], ["P_null", PE, "NO_VALUE"],
      ["A_ok", AE, "ELIGIBLE"], ["A_pre", AE, "UNCERTAIN_PRE_INDICATOR"], ["A_manual", AE, "PROTECTED_MANUAL"], ["A_done", AA, "MANAGED_BY_DATE_CONTRACT"],
      ["A_edited", AA, "UNCERTAIN_CHANGED_AFTER_COMPLETION"], ["A_ref", AA, "UNCERTAIN_REFERENCE_RULE"], ["A_req", AA, "MANAGED_BY_DATE_CONTRACT"], ["A_req", AE, "PROTECTED_MANUAL"], ["A_noref", AA, "UNCERTAIN_MISSING_INPUTS"],
    ];
    // Activity Total Actual Days has been owned by the date-based contract since
    // migration 20261227090000: what v2 would once have converted (A_done,
    // A_req) is reported MANAGED_BY_DATE_CONTRACT and never written.
    for (const [id, field, c] of expect) check(`${id} ${field.split(".")[1]} → ${c}`, cat(id, field) === c, String(cat(id, field)));
    check("Eligible = exactly the 5 fields with positive automatic evidence (no Activity Actual Days)", plan.writes.length === 5 && dry.fieldsToWrite === 5 && plan.writes.every((w) => w.field !== AA), String(plan.writes.length));
    check("Dry-run financials: Activity estimated 1680 -> 1780 (only A_ok 400 -> 500); actual unchanged 1190 -> 1190", dry.financial.estimatedCostBeforeEUR === "1680.00" && dry.financial.estimatedCostAfterEUR === "1780.00" && dry.financial.actualCostBeforeEUR === "1190.00" && dry.financial.actualCostAfterEUR === "1190.00", JSON.stringify(dry.financial));

    console.log("\n=== G. Apply gates ===\n");
    check("apply without confirmation refused", /requires --confirm/.test(cliFail("apply", "--approved-plan-fingerprint", dry.planFingerprint)));
    check("apply without a valid fingerprint refused", /requires --approved-plan-fingerprint/.test(cliFail("apply", "--confirm", "APPLY WORKING DAYS V2 BACKFILL")));
    check("apply with a wrong fingerprint refused as STALE", /STALE PLAN/.test(cliFail(...APPLY("0".repeat(64)))));
    await q(`UPDATE "Project" SET "updatedAt" = '2026-06-02 00:00:00' WHERE id = 'P_ok'`);
    check("A record to be converted changed after the dry run -> STALE, nothing written", /STALE PLAN/.test(cliFail(...APPLY(dry.planFingerprint))));
    const fp2 = cli().planFingerprint;
    await q(`UPDATE "WorkingCalendarHoliday" SET "isActive" = false, "updatedAt" = now() WHERE date = '2026-10-28'`);
    check("A holiday deactivated after the dry run -> STALE", /STALE PLAN/.test(cliFail(...APPLY(fp2))));
    await q(`UPDATE "WorkingCalendarHoliday" SET "isActive" = true, "updatedAt" = now() WHERE date = '2026-10-28'`);
    const fp3 = cli().planFingerprint;
    await q(`INSERT INTO "WorkingCalendarHoliday"(id,"calendarId",date,name,"updatedAt") SELECT 'h2031', id, '2031-03-04', 'Test', now() FROM "WorkingCalendar" WHERE "isDefault"`);
    check("A holiday added after the dry run (any year) -> STALE", /STALE PLAN/.test(cliFail(...APPLY(fp3))));
    await q(`DELETE FROM "WorkingCalendarHoliday" WHERE id = 'h2031'`);
    await q(`UPDATE "WorkingCalendar" SET "isDefault" = false`);
    check("No default calendar -> dry run fails closed (never weekends-only)", /not configured/.test(cliFail()));
    await q(`UPDATE "WorkingCalendar" SET "isDefault" = true WHERE code = 'GR'`);
    check("...and no run was ever recorded by the refused applies", (await db.durationBackfillRun.count()) === 0);
    const beforeApply = await snapshot(db);
    check("Refused applies changed nothing but the test's own edits", JSON.stringify(beforeApply.activities) === JSON.stringify(before.activities));

    console.log("\n=== A. Apply ===\n");
    const dry4 = cli();
    const out = cli(...APPLY(dry4.planFingerprint), "--out", OUT_DIR);
    check("apply with the approved current fingerprint → run recorded, 5 written", typeof out.runId === "string" && out.written === 5, JSON.stringify(out));
    const after = await snapshot(db);
    const pr = (id: string) => after.projects.find((r) => r.id === id);
    const ac = (id: string) => after.activities.find((r) => r.id === id);
    check("P_ok Estimated 4 → 5, Actual 5 → 6, both stay automatic", pr("P_ok").expectedTotalInitialDays === 5 && pr("P_ok").actualTotalDays === 6 && !pr("P_ok").expectedTotalInitialDaysOverridden && !pr("P_ok").actualTotalDaysOverridden);
    check("P_holiday 5 → 4 (Ohi Day excluded); P_pre Actual 5 → 6, Estimated untouched (4)", pr("P_holiday").expectedTotalInitialDays === 4 && pr("P_pre").actualTotalDays === 6 && pr("P_pre").expectedTotalInitialDays === 4);
    check("A_ok Expected 4 → 5; A_done and A_req Actual Days untouched (5, Total Actual Days contract)", ac("A_ok").expectedDays === 5 && ac("A_done").actualDays === 5 && ac("A_req").actualDays === 5);
    const untouched = (rowsA: any[], rowsB: any[], ids: string[]) => ids.every((id) => JSON.stringify(rowsA.find((r) => r.id === id)) === JSON.stringify(rowsB.find((r) => r.id === id)));
    check("Manual, historical, uncertain, already-current and empty records completely untouched", untouched(beforeApply.projects, after.projects, ["P_manual", "P_hist", "P_incons", "P_current", "P_null", "P_ro"]) && untouched(beforeApply.activities, after.activities, ["A_pre", "A_manual", "A_edited", "A_ref", "A_noref"]));
    const protectedCols = (s: Awaited<ReturnType<typeof snapshot>>) => JSON.stringify([s.projects.map((r) => [r.id, r.expectedStartDate, r.expectedFinishDate, r.startDate, r.endDate, r.status, r.updatedAt]), s.activities.map((r) => [r.id, r.expectedStartDate, r.expectedFinishDate, r.startDate, r.completedAt, r.status, r.updatedAt, r.taskSubTypeCost, r.expectedDaysOverridden])]);
    check("updatedAt, dates, statuses, completion and the taskSubTypeCost snapshot unchanged everywhere", protectedCols(after) === protectedCols(beforeApply));
    const run = await db.durationBackfillRun.findUniqueOrThrow({ where: { id: out.runId }, include: { changes: true } });
    check("Run: kind working-days-v2, approved plan + calendar fingerprints recorded", run.kind === "working-days-v2" && run.planFingerprint === dry4.planFingerprint && run.calendarFingerprint === dry4.calendarFingerprint);
    const ch = (id: string, field: string) => run.changes.find((c) => c.recordId === id && c.field === field)!;
    check("Ledger: one row per written field with original/recalculated days", run.changes.length === 5 && !run.changes.some((c) => c.entity === "ProjectActivity" && c.field === "actualDays") && ch("P_ok", "expectedTotalInitialDays").oldValue === 4 && ch("P_ok", "expectedTotalInitialDays").newValue === 5);
    check("Ledger: financial audit — A_ok snapshot 100.00, cost 400.00 → 500.00", ch("A_ok", "expectedDays").unitCost?.toFixed(2) === "100.00" && ch("A_ok", "expectedDays").oldCost?.toFixed(2) === "400.00" && ch("A_ok", "expectedDays").newCost?.toFixed(2) === "500.00");
    check("Ledger: evidence and the record's updatedAt captured", run.changes.every((c) => !!c.evidence && !!c.recordUpdatedAt));
    const gA = ch("A_ok", "expectedDays").recordGuard as Record<string, string | null>, gP = ch("P_ok", "actualTotalDays").recordGuard as Record<string, string | null>;
    check("Ledger: rollback guard recorded per change (A_ok completedAt null, cost 100.00, flag false; P_ok dates + both flags)", "completedAt" in gA && gA?.completedAt === null && gA?.taskSubTypeCost === "100.00" && gA?.expectedDaysOverridden === "false" && !!gA?.updatedAt && gP?.endDate === "2026-10-12 00:00:00" && gP?.expectedTotalInitialDaysOverridden === "false" && gP?.actualTotalDaysOverridden === "false" && !("actualTotalDays" in gP), JSON.stringify([gA, gP]));
    const applyFiles = JSON.parse(await fs.readFile(path.join(OUT_DIR, `working-days-v2-run-${out.runId}.json`), "utf8"));
    check("apply --out writes the run's audit files (JSON + CSV, 5 ledger rows with costs and guards)", out.outputs.length === 2 && applyFiles.command === "apply" && applyFiles.run.changes.length === 5 && applyFiles.run.changes.every((c: any) => c.recordGuard && c.evidence));
    const { computeProjectFinancials } = await import("@/lib/services/project-financials-service");
    const acts = await db.projectActivity.findMany({ select: { taskSubTypeCost: true, expectedDays: true, actualDays: true, status: true } });
    const fin = computeProjectFinancials(acts);
    check("Derived costs now equal the run's predicted 'after' totals", fin.estimatedCost.toFixed(2) === dry4.financial.estimatedCostAfterEUR && fin.actualCost.toFixed(2) === dry4.financial.actualCostAfterEUR);

    console.log("\n=== I. Idempotency ===\n");
    const again = cli(...APPLY(dry4.planFingerprint));
    check("Same approved fingerprint again → no-op (alreadyApplied, same run)", again.alreadyApplied === true && again.runId === out.runId && again.written === 0);
    check("A new dry run plans 0 writes", cli().fieldsToWrite === 0);
    check("Still exactly one run", (await db.durationBackfillRun.count()) === 1);

    console.log("\n=== R. Rollback ===\n");
    const runState = async (id: string) => {
      const r = await db.durationBackfillRun.findUniqueOrThrow({ where: { id }, include: { changes: true } });
      return { status: r.status, restored: r.changes.filter((c) => c.restoredAt).length };
    };
    const v1Fail = (...args: string[]): string => { try { exec(["tsx", "scripts/working-days-backfill/cli.ts", ...args]); return "UNEXPECTED SUCCESS"; } catch (e: any) { return String(e.stderr ?? e.message); } };
    // Cross-version: v1 tool on a REAL v2 run.
    const v1Rb = v1Fail("rollback", "--run", out.runId, "--confirm", "ROLLBACK WORKING DAYS BACKFILL");
    const v1RbSkip = v1Fail("rollback", "--run", out.runId, "--confirm", "ROLLBACK WORKING DAYS BACKFILL", "--skip-conflicts");
    check("v1 rollback of this real v2 run → refused (also with --skip-conflicts), names the v2 tool", /Refused: run \S+ is a "working-days-v2" run/.test(v1Rb) && /working-days-v2-backfill/.test(v1Rb) && /Refused/.test(v1RbSkip), v1Rb.slice(0, 300));
    check("...nothing restored: data unchanged, run still APPLIED, no change marked restored", JSON.stringify(await snapshot(db)) === JSON.stringify(after) && JSON.stringify(await runState(out.runId)) === JSON.stringify({ status: "APPLIED", restored: 0 }));
    // Cross-version: v2 tool on a v1 run.
    const v1 = await db.durationBackfillRun.create({ data: { kind: "working-days-v1", summary: {} } });
    check("Rollback of a non-v2 run refused (v1 runs stay with the frozen v1 tool)", /only rolls back working-days-v2/.test(cliFail(...ROLLBACK(v1.id))));
    await db.durationBackfillRun.delete({ where: { id: v1.id } });
    check("Rollback without confirmation refused", /requires --confirm/.test(cliFail("rollback", "--run", out.runId)));
    const rb = cli(...ROLLBACK(out.runId, "--out", OUT_DIR));
    check("Rollback restores 5 fields", rb.restored === 5 && rb.conflicts.length === 0);
    check("...the data is EXACTLY the pre-apply state (values, flags, updatedAt)", JSON.stringify(await snapshot(db)) === JSON.stringify(beforeApply));
    check("Rollback again → no-op", cli(...ROLLBACK(out.runId)).alreadyRolledBack === true);
    const rbAudit = JSON.parse(await fs.readFile(path.join(OUT_DIR, `working-days-v2-run-${out.runId}.json`), "utf8"));
    check("rollback --out refreshes the run's audit files (status ROLLED_BACK, every change restored)", rbAudit.command === "rollback" && rbAudit.run.status === "ROLLED_BACK" && rbAudit.run.changes.every((c: any) => c.restoredAt));

    console.log("\n=== T. Transactional consistency (injected failures) ===\n");
    const dry5 = cli();
    check("After rollback the same plan is pending again (re-apply allowed, deterministic fingerprint)", dry5.planFingerprint === dry4.planFingerprint);
    const fail = async (table: string, id: string, fn: () => Promise<void>) => {
      await q(`CREATE FUNCTION wd2_fail() RETURNS trigger AS $$ BEGIN IF NEW.id = '${id}' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
      await q(`CREATE TRIGGER wd2_fail BEFORE UPDATE ON "${table}" FOR EACH ROW EXECUTE FUNCTION wd2_fail()`);
      try { await fn(); } finally { await q(`DROP TRIGGER wd2_fail ON "${table}"`); await q(`DROP FUNCTION wd2_fail()`); }
    };
    const preT = await snapshot(db);
    const runsT = await db.durationBackfillRun.count();
    await fail("ProjectActivity", "A_ok", async () => {
      check("Apply failing part-way (on A_ok) → error", /injected failure/.test(cliFail(...APPLY(dry5.planFingerprint))));
    });
    check("...whole apply rolled back: no value changed, no run or ledger row", JSON.stringify(await snapshot(db)) === JSON.stringify(preT) && (await db.durationBackfillRun.count()) === runsT && (await db.durationBackfillChange.count({ where: { run: { status: "APPLIED" } } })) === 0);
    const out2 = cli(...APPLY(dry5.planFingerprint));
    const postApply2 = await snapshot(db);
    check("Apply after the failure succeeds with the same approved fingerprint (5 written)", out2.written === 5 && out2.runId !== out.runId);
    await fail("Project", "P_holiday", async () => {
      check("Rollback failing part-way → error", /injected failure/.test(cliFail(...ROLLBACK(out2.runId))));
    });
    check("...whole rollback rolled back: nothing restored, run still APPLIED, no change marked restored", JSON.stringify(await snapshot(db)) === JSON.stringify(postApply2) && JSON.stringify(await runState(out2.runId)) === JSON.stringify({ status: "APPLIED", restored: 0 }));

    console.log("\n=== S. Rollback never overwrites later changes ===\n");
    // Each edit is made with raw SQL that does NOT move updatedAt — so the
    // conflict must come from the recorded guard columns themselves — except
    // the last case, a normal application edit (updatedAt only).
    const BK = "wd2_guard_backup";
    const scenario = async (label: string, table: string, id: string, cols: string[], edit: () => Promise<unknown>, expectCol: RegExp) => {
      await q(`CREATE TABLE ${BK} AS SELECT * FROM "${table}" WHERE id = '${id}'`);
      try {
        await edit();
        const edited = await snapshot(db);
        const msg = cliFail(...ROLLBACK(out2.runId));
        check(`${label} → rollback aborted (conflict names ${expectCol.source})`, /Rollback aborted — \d+ conflict/.test(msg) && expectCol.test(msg), msg.slice(0, 400));
        check(`...${label}: nothing restored, the later change kept, run still APPLIED`, JSON.stringify(await snapshot(db)) === JSON.stringify(edited) && JSON.stringify(await runState(out2.runId)) === JSON.stringify({ status: "APPLIED", restored: 0 }));
      } finally {
        await q(`UPDATE "${table}" t SET ${cols.map((c) => `"${c}" = b."${c}"`).join(", ")} FROM ${BK} b WHERE t.id = b.id`);
        await q(`DROP TABLE ${BK}`);
      }
      check(`...${label}: test edit reverted exactly`, JSON.stringify(await snapshot(db)) === JSON.stringify(postApply2));
    };
    await scenario("Duration value edited (A_ok Expected Days 5 → 9)", "ProjectActivity", "A_ok", ["expectedDays"], () => q(`UPDATE "ProjectActivity" SET "expectedDays" = 9 WHERE id = 'A_ok'`), /value changed since the run/);
    await scenario("Manual override set on a Project (P_ok Estimated, value unchanged)", "Project", "P_ok", ["expectedTotalInitialDaysOverridden"], () => q(`UPDATE "Project" SET "expectedTotalInitialDaysOverridden" = true WHERE id = 'P_ok'`), /expectedTotalInitialDaysOverridden/);
    await scenario("Manual override set on an Activity (A_ok, value unchanged)", "ProjectActivity", "A_ok", ["expectedDaysOverridden"], () => q(`UPDATE "ProjectActivity" SET "expectedDaysOverridden" = true WHERE id = 'A_ok'`), /expectedDaysOverridden/);
    await scenario("Start date edited (P_holiday Expected Start)", "Project", "P_holiday", ["expectedStartDate"], () => q(`UPDATE "Project" SET "expectedStartDate" = '2026-10-19' WHERE id = 'P_holiday'`), /expectedStartDate/);
    await scenario("Finish date edited (P_pre Actual End)", "Project", "P_pre", ["endDate"], () => q(`UPDATE "Project" SET "endDate" = '2026-10-16' WHERE id = 'P_pre'`), /endDate/);
    await scenario("Activity finish date edited (A_ok Expected Finish)", "ProjectActivity", "A_ok", ["expectedFinishDate"], () => q(`UPDATE "ProjectActivity" SET "expectedFinishDate" = '2026-10-16' WHERE id = 'A_ok'`), /expectedFinishDate/);
    await scenario("Completion date set (A_ok completedAt)", "ProjectActivity", "A_ok", ["completedAt"], () => q(`UPDATE "ProjectActivity" SET "completedAt" = '2026-10-13 10:00:00' WHERE id = 'A_ok'`), /completedAt/);
    await scenario("Cost snapshot edited (A_ok taskSubTypeCost 100.00 → 105.00)", "ProjectActivity", "A_ok", ["taskSubTypeCost"], () => q(`UPDATE "ProjectActivity" SET "taskSubTypeCost" = 105.00 WHERE id = 'A_ok'`), /taskSubTypeCost/);
    await scenario("Normal application edit (A_ok title via Prisma; updatedAt moves)", "ProjectActivity", "A_ok", ["title", "updatedAt"], () => db.projectActivity.update({ where: { id: "A_ok" }, data: { title: "edited by a user" } }), /updatedAt/);

    // Two later user changes kept, everything else restored with --skip-conflicts.
    await q(`UPDATE "ProjectActivity" SET "expectedDays" = 9, "expectedDaysOverridden" = true, "updatedAt" = now() WHERE id = 'A_ok'`); // user override after the run
    await q(`UPDATE "Project" SET "expectedStartDate" = '2026-10-19' WHERE id = 'P_holiday'`); // Project date changed after the run
    const conflict = cliFail(...ROLLBACK(out2.runId));
    check("Two later changes → rollback aborted (2 conflicts), nothing restored", /Rollback aborted — 2 conflict/.test(conflict) && (await db.project.findUniqueOrThrow({ where: { id: "P_ok" } })).expectedTotalInitialDays === 5 && (await runState(out2.runId)).restored === 0);
    const rb2 = cli(...ROLLBACK(out2.runId, "--skip-conflicts"));
    const s2 = await snapshot(db);
    const sa = (id: string) => s2.activities.find((r) => r.id === id);
    const ba = (id: string) => beforeApply.activities.find((r) => r.id === id);
    const sp = (id: string) => s2.projects.find((r) => r.id === id);
    const bp = (id: string) => beforeApply.projects.find((r) => r.id === id);
    check("--skip-conflicts restores the other 3 fields and reports the 2 conflicts", rb2.restored === 3 && rb2.conflicts.length === 2);
    check("...the user's later changes are kept (A_ok 9 manual, P_holiday Expected Start 2026-10-19 with its converted 4)", sa("A_ok").expectedDays === 9 && sa("A_ok").expectedDaysOverridden === true && sp("P_holiday").expectedStartDate?.startsWith("2026-10-19") && sp("P_holiday").expectedTotalInitialDays === 4);
    check("...every other record is exactly its pre-apply state", s2.projects.filter((r) => r.id !== "P_holiday").every((r) => JSON.stringify(r) === JSON.stringify(bp(r.id))) && s2.activities.filter((r) => r.id !== "A_ok").every((r) => JSON.stringify(r) === JSON.stringify(ba(r.id))));
    check("...run ROLLED_BACK; the 2 conflicting changes stay un-restored in the ledger", JSON.stringify(await runState(out2.runId)) === JSON.stringify({ status: "ROLLED_BACK", restored: 3 }));
    check("Rollback again → no-op (the kept changes are never revisited)", cli(...ROLLBACK(out2.runId)).alreadyRolledBack === true && JSON.stringify(await snapshot(db)) === JSON.stringify(s2));

    console.log("\n=== O. Report files retained outside the container ===\n");
    const audit = cli("audit", "--run", out2.runId, "--out", path.join(OUT_DIR, "audit"));
    const csvRows = (await fs.readFile(path.join(OUT_DIR, "audit", `working-days-v2-run-${out2.runId}.csv`), "utf8")).trim().split("\n");
    check("audit (read-only) exports the run's ledger: JSON + CSV, header + 5 rows", audit.mode === "audit (read-only)" && audit.outputs.length === 2 && csvRows.length === 6 && /record_guard/.test(csvRows[0]));
    const v1Audit = await db.durationBackfillRun.create({ data: { kind: "working-days-v1", summary: {} } });
    check("audit of a non-v2 run refused", /only audits working-days-v2/.test(cliFail("audit", "--run", v1Audit.id, "--out", OUT_DIR)));
    await db.durationBackfillRun.delete({ where: { id: v1Audit.id } });
    const { resolveOut } = await import("./working-days-v2-backfill/cli");
    const fakeOut = await fs.mkdtemp(path.join(os.tmpdir(), "kh-wd2-out-"));
    let refusedRel = "";
    try { await resolveOut("ops-output/wd-v2", fakeOut); } catch (e: any) { refusedRel = e.message; }
    check("In the ops container (/out mounted) a path outside /out is refused before anything runs", /inside the temporary container/.test(refusedRel));
    check("...a path under /out is accepted", (await resolveOut(path.join(fakeOut, "wd-v2"), fakeOut)) === path.join(fakeOut, "wd-v2"));
    check("Outside the container (no /out) any path is accepted", (await resolveOut("x/y", path.join(fakeOut, "missing"))) === path.resolve("x/y"));
    await fs.rm(fakeOut, { recursive: true, force: true });

    console.log("\n=== M. Activity Total Actual Days never restored by this tool ===\n");
    // A v2 run written before migration 20261227090000 could contain Activity
    // actualDays conversions; rollback must refuse them (date-based contract).
    const histRun = await db.durationBackfillRun.create({ data: { kind: "working-days-v2", status: "APPLIED", summary: {}, planFingerprint: "c".repeat(64), calendarFingerprint: "d".repeat(64), changes: { create: [{ entity: "ProjectActivity", recordId: "A_done", field: "actualDays", category: "ELIGIBLE", oldValue: 4, newValue: 5, recordUpdatedAt: new Date("2026-10-12T10:00:02Z"), evidence: "historical", recordGuard: {} }] } } });
    const preM = await snapshot(db);
    const mAbort = cliFail(...ROLLBACK(histRun.id));
    check("Rollback of a historical v2 Activity actualDays change → aborted, conflict names the Total Actual Days contract", /Rollback aborted — 1 conflict/.test(mAbort) && /Total Actual Days contract/.test(mAbort), mAbort.slice(0, 300));
    const mSkip = cli(...ROLLBACK(histRun.id, "--skip-conflicts"));
    check("...--skip-conflicts restores nothing; A_done keeps 5; nothing else changed", mSkip.restored === 0 && mSkip.conflicts.length === 1 && JSON.stringify(await snapshot(db)) === JSON.stringify(preM));

    console.log("\n=== V1. Frozen v1 tool unaffected ===\n");
    const v1Report = JSON.parse(exec(["tsx", "scripts/working-days-backfill/cli.ts", "report"]));
    check("v1 report still runs read-only on the same database (frozen rule)", typeof v1Report.fieldsToWrite === "number");
  } finally {
    await db.$disconnect();
    await fs.rm(OUT_DIR, { recursive: true, force: true });
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`).catch((e) => console.error(`drop failed`, e instanceof Error ? e.message : e));
    await admin.$disconnect();
  }
  check("The real local database (Projects, Activities, ledger, calendar) was NOT modified", (await realSnapshot()) === realBefore);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Verification crashed:", err instanceof Error ? err.message.replace(/postgres(ql)?:\/\/\S+/g, "<db-url>") : err);
  process.exit(1);
});
