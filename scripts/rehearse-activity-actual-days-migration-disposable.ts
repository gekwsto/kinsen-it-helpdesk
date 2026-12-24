/**
 * Rehearses prisma/migrations/20261227090000_activity_actual_days_override on
 * FRESH, DISPOSABLE PostgreSQL databases (never the active development
 * database, never production). A pre-migration template is built from every
 * earlier migration; each scenario clones it, seeds its own rows with raw SQL
 * (the pre-migration schema), applies the REAL migration with
 * `prisma migrate deploy`, verifies, and is dropped.
 *
 *  A. Historical safety + backfill:
 *     - existing non-null actualDays (Completed AND non-completed) keep their
 *       value and become manual overrides;
 *     - Completed Activities with no actualDays stay NULL (no new cost);
 *     - non-completed Activities with valid Start/Due get exactly the
 *       application's calculateWorkingDays value (inclusive, Mon–Fri, minus
 *       ACTIVE holidays of the default calendar; inactive holidays ignored);
 *     - missing / reversed dates stay NULL;
 *     - every other column of every Activity (dates, status, completedAt,
 *       expectedDays + its override flag, taskSubTypeCost, updatedAt, …) and
 *       every Project row are byte-identical;
 *     - Completed Actual Cost total unchanged.
 *  B. No default Working Days Calendar → nothing is calculated (fail closed),
 *     historical values are still flagged manual.
 *
 * Usage: node --env-file=.env --import tsx scripts/rehearse-activity-actual-days-migration-disposable.ts
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { buildWorkingCalendar, calculateWorkingDays } from "@/lib/date-only";

const MIGRATION = "20261227090000_activity_actual_days_override";
const RUN = Date.now();
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const baseUrl = new URL(process.env.DATABASE_URL!);
const urlFor = (db: string) => { const u = new URL(baseUrl.toString()); u.pathname = `/${db}`; return u.toString(); };
const admin = () => { const u = new URL(baseUrl.toString()); u.pathname = "/postgres"; return new Client({ connectionString: u.toString() }); };
const created: string[] = [];

async function sql(db: string | null, text: string, params: unknown[] = []) {
  const c = db ? new Client({ connectionString: urlFor(db) }) : admin();
  await c.connect();
  try { return await c.query(text, params); } finally { await c.end(); }
}
async function createDb(name: string, template?: string) {
  await sql(null, `CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ""}`);
  created.push(name);
}
function deploy(db: string, schemaPath: string): { ok: boolean; output: string } {
  try {
    const out = execFileSync("npx", ["prisma", "migrate", "deploy", "--schema", schemaPath], { env: { ...process.env, DATABASE_URL: urlFor(db) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, output: out };
  } catch (e: any) {
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

// Mon 2026-10-05 … ; Wed 2026-10-28 is an active GR holiday in the seeded calendar.
type Seed = { id: string; status: string; s?: string; d?: string; ad?: number | null; ed?: number | null; eo?: boolean; rate?: string | null; completedAt?: string | null };
const SEEDS: Seed[] = [
  // Historical Completed with a stored value (old completion rule) → kept, manual.
  { id: "C_days", status: "COMPLETED", s: "2026-10-05", d: "2026-10-09", ad: 7, ed: 5, eo: true, rate: "100.00", completedAt: "2026-10-20 10:00:00" },
  { id: "C_days2", status: "COMPLETED", s: "2026-09-01", d: "2026-09-30", ad: 3, ed: 4, rate: "50.00", completedAt: "2026-09-04 10:00:00" },
  // Historical Completed WITHOUT a value → must stay NULL (no new Actual Cost).
  { id: "C_null", status: "COMPLETED", s: "2026-10-05", d: "2026-10-09", ad: null, rate: "100.00", completedAt: "2026-10-12 10:00:00" },
  // Non-completed with an existing value (e.g. reopened under the old rule) → kept, manual.
  { id: "O_days", status: "IN_PROGRESS", s: "2026-10-05", d: "2026-10-09", ad: 2, rate: "80.00" },
  // Non-completed, no value, valid range → automatic backfill.
  { id: "O_week", status: "TODO", s: "2026-10-05", d: "2026-10-09" }, // 5
  { id: "O_hol", status: "IN_PROGRESS", s: "2026-10-26", d: "2026-10-30", ed: 9, eo: true }, // Wed 28 active holiday → 4
  { id: "O_inact", status: "BLOCKED", s: "2026-11-09", d: "2026-11-13" }, // Wed 11 INACTIVE holiday → 5
  { id: "O_same", status: "TODO", s: "2026-10-06", d: "2026-10-06" }, // same working day → 1
  { id: "O_wkend", status: "TODO", s: "2026-10-10", d: "2026-10-10" }, // Saturday → 0
  { id: "O_holday", status: "TODO", s: "2026-10-28", d: "2026-10-28" }, // holiday → 0
  { id: "O_span", status: "IN_PROGRESS", s: "2026-12-21", d: "2027-01-08" }, // spans Christmas/New Year (seeded GR holidays)
  // Missing / reversed → NULL.
  { id: "O_nodue", status: "TODO", s: "2026-10-05" },
  { id: "O_nostart", status: "TODO", d: "2026-10-09" },
  { id: "O_rev", status: "TODO", s: "2026-10-09", d: "2026-10-05" },
];

async function seed(dbName: string, opts: { calendar: boolean }) {
  // One transaction: the deferred integrity triggers require each Project /
  // Activity to have its implementation Workspace row by COMMIT.
  const c = new Client({ connectionString: urlFor(dbName) });
  await c.connect();
  const sql = (_db: string, text: string, params: unknown[] = []) => c.query(text, params);
  const db = dbName;
  await c.query("BEGIN");
  try {
  await sql(db, `INSERT INTO "Department"(id,name,slug,"updatedAt") VALUES('d1','Reh AD ${RUN}','reh-ad-${RUN}',now())`);
  await sql(db, `INSERT INTO "User"(id,email,name,"updatedAt") VALUES('u1','reh-ad-${RUN}@example.com','Reh','2026-01-01')`);
  await sql(db, `INSERT INTO "Project"(id,title,"ownerId","departmentId","updatedAt","startDate","endDate","actualTotalDays") VALUES('P1','Reh P1','u1','d1','2026-11-01 08:00:00','2026-10-01','2026-10-31',22)`);
  await sql(db, `INSERT INTO "ProjectImplementationWorkspace"("projectId","departmentId") VALUES('P1','d1')`);
  if (opts.calendar) {
    const cal = (await sql(db, `SELECT id FROM "WorkingCalendar" WHERE "isDefault" = true`)).rows[0]?.id;
    if (!cal) throw new Error("template has no default calendar");
    await sql(db, `INSERT INTO "WorkingCalendarHoliday"(id,"calendarId",date,name,"isActive","updatedAt") VALUES('h_ohi',$1,'2026-10-28','Ohi (reh)',true,now()) ON CONFLICT ("calendarId",date) DO UPDATE SET "isActive" = true`, [cal]);
    await sql(db, `INSERT INTO "WorkingCalendarHoliday"(id,"calendarId",date,name,"isActive","updatedAt") VALUES('h_inact',$1,'2026-11-11','Inactive (reh)',false,now()) ON CONFLICT ("calendarId",date) DO UPDATE SET "isActive" = false`, [cal]);
  } else {
    await sql(db, `UPDATE "WorkingCalendar" SET "isDefault" = false`);
  }
  for (const a of SEEDS) {
    await sql(db,
      `INSERT INTO "ProjectActivity"(id,title,"projectId","departmentId","updatedAt","startDate","dueDate","actualDays","expectedDays","expectedDaysOverridden","taskSubTypeCost",status,"isCompleted","completedAt")
       VALUES($1,$1,'P1','d1','2026-11-02 09:30:00',$2::timestamp,$3::timestamp,$4,$5,$6,$7::numeric,$8::"ActivityStatus",$9,$10::timestamp)`,
      [a.id, a.s ?? null, a.d ?? null, a.ad ?? null, a.ed ?? null, a.eo ?? false, a.rate ?? null, a.status, a.status === "COMPLETED", a.completedAt ?? null]);
    await sql(db, `INSERT INTO "ActivityImplementationWorkspace"("activityId","departmentId") VALUES($1,'d1')`, [a.id]);
  }
  await c.query("COMMIT");
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { await c.end(); }
}

/** Every ProjectActivity column except the two the migration owns, as text. */
async function activitySnapshot(db: string) {
  const rows = (await sql(db, `SELECT id, (to_jsonb(a) - 'actualDays' - 'actualDaysOverridden')::text AS rest, "actualDays" AS days FROM "ProjectActivity" a ORDER BY id`)).rows;
  return new Map(rows.map((r: any) => [r.id, r] as const));
}
const tableHash = async (db: string, t: string) => (await sql(db, `SELECT md5(coalesce(string_agg(to_jsonb(x)::text, '|' ORDER BY x.id), '')) h, count(*)::int n FROM "${t}" x`)).rows[0];
const completedCost = async (db: string) => (await sql(db, `SELECT coalesce(sum("taskSubTypeCost" * "actualDays"), 0)::numeric(14,2)::text c FROM "ProjectActivity" WHERE status = 'COMPLETED' AND "actualDays" IS NOT NULL AND "taskSubTypeCost" IS NOT NULL`)).rows[0].c;

async function main() {
  const repo = process.cwd();
  const tmp = mkdtempSync(path.join(tmpdir(), "ad-reh-"));
  const preDir = path.join(tmp, "pre");
  mkdirSync(path.join(preDir, "migrations"), { recursive: true });
  copyFileSync(path.join(repo, "prisma/schema.prisma"), path.join(preDir, "schema.prisma"));
  for (const entry of readdirSync(path.join(repo, "prisma/migrations"))) {
    if (entry >= MIGRATION && entry !== "migration_lock.toml") continue;
    cpSync(path.join(repo, "prisma/migrations", entry), path.join(preDir, "migrations", entry), { recursive: true });
  }
  const fullSchema = path.join(repo, "prisma/schema.prisma");
  const template = `adreh_tmpl_${RUN}`;
  await createDb(template);
  const pre = deploy(template, path.join(preDir, "schema.prisma"));
  check("Template: all earlier migrations applied to a fresh disposable database", pre.ok, pre.output.slice(-400));
  if (!pre.ok) return;
  const colBefore = (await sql(template, `SELECT count(*)::int n FROM information_schema.columns WHERE table_name='ProjectActivity' AND column_name='actualDaysOverridden'`)).rows[0].n;
  check("Template: actualDaysOverridden does NOT exist yet", colBefore === 0);

  const scenario = async (name: string, fn: (db: string) => Promise<void>) => {
    console.log(`\n=== ${name} ===\n`);
    const db = `adreh_${name.charAt(0).toLowerCase()}_${RUN}`;
    await createDb(db, template);
    try { await fn(db); } catch (e) { check(`${name}: scenario ran without unexpected errors`, false, String(e)); }
  };

  await scenario("A historical safety and backfill", async (db) => {
    await seed(db, { calendar: true });
    const before = await activitySnapshot(db);
    const projBefore = await tableHash(db, "Project");
    const holBefore = await tableHash(db, "WorkingCalendarHoliday");
    const costBefore = await completedCost(db);
    const res = deploy(db, fullSchema);
    check("A: migration applies with prisma migrate deploy", res.ok, res.output.slice(-400));
    const after = (await sql(db, `SELECT id, "actualDays" days, "actualDaysOverridden" o FROM "ProjectActivity" ORDER BY id`)).rows as { id: string; days: number | null; o: boolean }[];
    const row = (id: string) => after.find((r) => r.id === id)!;
    const holidays = (await sql(db, `SELECT h.date::text d FROM "WorkingCalendarHoliday" h JOIN "WorkingCalendar" c ON c.id = h."calendarId" WHERE c."isDefault" AND h."isActive"`)).rows.map((r: any) => r.d);
    const cal = buildWorkingCalendar(holidays);

    check("A1: historical Completed values unchanged and flagged manual (7, 3)", row("C_days").days === 7 && row("C_days").o === true && row("C_days2").days === 3 && row("C_days2").o === true);
    check("A2: Completed without a value stays NULL and automatic (no new Actual Cost)", row("C_null").days === null && row("C_null").o === false);
    check("A3: non-completed existing value kept and flagged manual (2)", row("O_days").days === 2 && row("O_days").o === true);
    for (const s of SEEDS.filter((x) => x.status !== "COMPLETED" && x.ad == null)) {
      const expected = s.s && s.d && s.s <= s.d ? calculateWorkingDays(s.s, s.d, cal) : null;
      check(`A4: ${s.id} (${s.s ?? "—"} → ${s.d ?? "—"}) backfilled = application calculateWorkingDays (${expected}), automatic`, row(s.id).days === expected && row(s.id).o === false, row(s.id));
    }
    check("A5: concrete values — week 5, active holiday 4, inactive holiday ignored 5, same working day 1, Saturday 0, holiday 0", row("O_week").days === 5 && row("O_hol").days === 4 && row("O_inact").days === 5 && row("O_same").days === 1 && row("O_wkend").days === 0 && row("O_holday").days === 0);
    check("A6: missing Start, missing Due and reversed range stay NULL", row("O_nodue").days === null && row("O_nostart").days === null && row("O_rev").days === null);
    const snapAfter = await activitySnapshot(db);
    const changedOther = [...before.keys()].filter((id) => before.get(id)!.rest !== snapAfter.get(id)!.rest);
    check("A7: every other Activity column (dates, status, completedAt, expectedDays + flag, taskSubTypeCost, updatedAt…) byte-identical", changedOther.length === 0 && snapAfter.size === before.size, changedOther);
    check("A8: manual Expected Days preserved (C_days 5 manual, O_hol 9 manual)", JSON.parse(snapAfter.get("C_days")!.rest).expectedDays === 5 && JSON.parse(snapAfter.get("C_days")!.rest).expectedDaysOverridden === true && JSON.parse(snapAfter.get("O_hol")!.rest).expectedDays === 9);
    const projAfter = await tableHash(db, "Project");
    const holAfter = await tableHash(db, "WorkingCalendarHoliday");
    check("A9: Project and Working Calendar rows unchanged", projBefore.h === projAfter.h && projBefore.n === projAfter.n && holBefore.h === holAfter.h);
    const costAfter = await completedCost(db);
    check(`A10: Completed Actual Cost total unchanged (${costBefore})`, costBefore === costAfter && costBefore === "850.00", { costBefore, costAfter });
    const st = (await sql(db, `SELECT count(*)::int n FROM "_prisma_migrations" WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL`, [MIGRATION])).rows[0].n;
    check("A11: migration recorded as applied exactly once", st === 1);
  });

  await scenario("B no default calendar", async (db) => {
    await seed(db, { calendar: false });
    const res = deploy(db, fullSchema);
    check("B: migration applies", res.ok, res.output.slice(-400));
    const after = (await sql(db, `SELECT id, "actualDays" days, "actualDaysOverridden" o FROM "ProjectActivity" ORDER BY id`)).rows as { id: string; days: number | null; o: boolean }[];
    const auto = after.filter((r) => !r.o);
    check("B1: without a default calendar nothing is calculated (fail closed)", auto.every((r) => r.days === null), auto);
    check("B2: historical values still flagged manual", after.filter((r) => r.o).map((r) => r.id).sort().join(",") === "C_days,C_days2,O_days");
  });

  rmSync(tmp, { recursive: true, force: true });
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    for (const db of created.reverse()) await sql(null, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch((e) => console.warn("drop failed", db, e.message));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });
