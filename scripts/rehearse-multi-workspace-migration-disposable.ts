/**
 * Rehearses prisma/migrations/20261209090000_multi_workspace on FRESH,
 * DISPOSABLE PostgreSQL databases (never the active development database,
 * never production). One pre-migration template database is built from all
 * earlier migrations; every scenario clones it, seeds its own data, applies
 * the REAL migration with `prisma migrate deploy`, verifies, and is dropped.
 *
 * Scenarios
 *  A. Production-like: no NULL departments, no mismatches, NO Department with
 *     slug "it" → succeeds; one association per record; nothing reconciled.
 *  B. Legacy NULL departments WITH a valid legacy default ("it") → resolved.
 *  C. Legacy NULL departments WITHOUT a legacy default → atomic failure.
 *  D. Mismatches, inactive historical Departments, business/implementation
 *     Sub-departments, progress snapshot, financial/duration/cost snapshots,
 *     audit retention, no duplicate/orphan associations.
 *  E. Re-running the migration SQL on a migrated database changes nothing.
 *  F. Induced mid-migration failure (a trigger rejects the NULL resolution
 *     update) → everything rolled back.
 *  G. Induced INTEGRITY-CHECK failure (a trigger silently drops one Project's
 *     backfill row) → step 7 aborts, everything rolled back.
 *
 * No production counts are hardcoded — every expectation is derived from
 * the scenario's own seeded data.
 *
 * Usage: npx tsx scripts/rehearse-multi-workspace-migration-disposable.ts
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { PrismaClient, ActivityStatus, ProjectStatus } from "@prisma/client";

const MIGRATION = "20261209090000_multi_workspace";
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
const client = (db: string) => new PrismaClient({ datasourceUrl: urlFor(db) });
const regclass = async (db: string, t: string) => (await sql(db, `SELECT to_regclass($1) AS r`, [`"${t}"`])).rows[0].r !== null;

/** Common seed (pre-migration schema): departments, a user, and progress mappings. */
async function seedBase(p: PrismaClient, opts: { withIt: boolean }) {
  const d1 = await p.department.create({ data: { name: `Reh D1 ${RUN}`, slug: `reh-d1-${RUN}` } });
  const d2 = await p.department.create({ data: { name: `Reh D2 ${RUN}`, slug: `reh-d2-${RUN}` } });
  const it = opts.withIt ? await p.department.create({ data: { name: `Reh Legacy IT ${RUN}`, slug: "it" } }) : null;
  const owner = await p.user.create({ data: { email: `reh-${RUN}-${Math.random().toString(36).slice(2)}@example.com`, name: "Reh Owner" } });
  return { d1, d2, it, owner };
}

async function main() {
  const repo = process.cwd();
  // ── Pre-migration template: every migration EXCEPT the one under test ──
  const tmp = mkdtempSync(path.join(tmpdir(), "mw-reh-"));
  const preDir = path.join(tmp, "pre");
  mkdirSync(path.join(preDir, "migrations"), { recursive: true });
  copyFileSync(path.join(repo, "prisma/schema.prisma"), path.join(preDir, "schema.prisma"));
  for (const entry of readdirSync(path.join(repo, "prisma/migrations"))) {
    if (entry >= MIGRATION && entry !== "migration_lock.toml") continue; // the migration under test and everything after it (integrity triggers)
    cpSync(path.join(repo, "prisma/migrations", entry), path.join(preDir, "migrations", entry), { recursive: true });
  }
  const fullSchema = path.join(repo, "prisma/schema.prisma");
  const template = `mwreh_tmpl_${RUN}`;
  await createDb(template);
  const pre = deploy(template, path.join(preDir, "schema.prisma"));
  check("Template: all earlier migrations applied to a fresh disposable database", pre.ok, pre.output.slice(-400));
  if (!pre.ok) return;
  check("Template: the multi-workspace tables do NOT exist yet", !(await regclass(template, "ProjectImplementationWorkspace")) && !(await regclass(template, "GlobalActivityStatusConfig")));
  const migrationSql = readFileSync(path.join(repo, "prisma/migrations", MIGRATION, "migration.sql"), "utf8");

  const scenario = async (name: string, fn: (db: string) => Promise<void>) => {
    console.log(`\n=== ${name} ===\n`);
    const db = `mwreh_${name.charAt(0).toLowerCase()}_${RUN}`;
    await createDb(db, template);
    try { await fn(db); } catch (e) { check(`${name}: scenario ran without unexpected errors`, false, String(e)); }
  };

  // ── A ──
  await scenario("A production-like", async (db) => {
    const p = client(db);
    try {
      const { d1, d2, owner } = await seedBase(p, { withIt: false });
      const projects = await Promise.all([d1, d2, d1].map((d, i) => p.project.create({ data: { title: `A P${i}`, departmentId: d.id, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS } })));
      for (const pr of projects) await p.projectActivity.create({ data: { title: `A act ${pr.title}`, projectId: pr.id, departmentId: pr.departmentId, status: ActivityStatus.TODO } });
      await p.projectActivity.create({ data: { title: "A standalone", departmentId: d2.id, status: ActivityStatus.TODO } });
      const [nP, nA] = [await p.project.count(), await p.projectActivity.count()];
      const r = deploy(db, fullSchema);
      check("A: migration succeeds with no Department slug 'it' and no NULLs", r.ok, r.output.slice(-600));
      check("A: exactly one Project association per Project (no duplicates)", (await p.projectImplementationWorkspace.count()) === nP && (await p.$queryRawUnsafe<any[]>(`SELECT 1 FROM "ProjectImplementationWorkspace" w JOIN "Project" p ON p.id = w."projectId" WHERE w."departmentId" <> p."departmentId"`)).length === 0);
      check("A: exactly one Activity association per Activity = its own Department", (await p.activityImplementationWorkspace.count()) === nA && (await p.$queryRawUnsafe<any[]>(`SELECT 1 FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" WHERE w."departmentId" <> a."departmentId"`)).length === 0);
      check("A: nothing reconciled (no mismatches)", (await p.workspaceAssignmentAuditEvent.count()) === 0);
      check("A: global configuration seeded (6 statuses, 4 priorities, 5 project statuses)", (await p.globalActivityStatusConfig.count()) === 6 && (await p.globalActivityPriorityConfig.count()) === 4 && (await p.globalProjectStatusConfig.count()) === Object.values(ProjectStatus).length);
      check("A: confirmed values (IN_PROGRESS 50%, COMPLETED terminal 100%, CANCELLED terminal 0%)",
        (await p.globalActivityStatusConfig.findUniqueOrThrow({ where: { status: "IN_PROGRESS" } })).progressPercent === 50 &&
        (await p.globalActivityStatusConfig.findUniqueOrThrow({ where: { status: "COMPLETED" } })).isTerminal &&
        (await p.globalActivityStatusConfig.findUniqueOrThrow({ where: { status: "CANCELLED" } })).progressPercent === 0);
      check("A: no Department was created", (await p.department.count({ where: { slug: "it" } })) === 0);
      check("A: integrity migration applied — 4 deferred constraint triggers installed", (await sql(db, `SELECT count(*)::int n FROM pg_trigger WHERE tgname LIKE 'mw_%' AND tgdeferrable AND tginitdeferred`)).rows[0].n === 4);
      let rejected = false;
      try { await p.project.create({ data: { title: "A old writer", departmentId: d1.id, ownerId: owner.id } }); } catch { rejected = true; }
      check("A: after migration, a Project written without a Workspace cannot commit", rejected && (await p.project.count({ where: { title: "A old writer" } })) === 0);
    } finally { await p.$disconnect(); }
  });

  // ── B ──
  await scenario("B nulls with legacy default", async (db) => {
    const p = client(db);
    try {
      const { d1, it, owner } = await seedBase(p, { withIt: true });
      const np = await p.project.create({ data: { title: "B null project", ownerId: owner.id, status: ProjectStatus.PLANNING } });
      const na = await p.projectActivity.create({ data: { title: "B null activity", projectId: np.id, status: ActivityStatus.TODO } });
      await p.project.create({ data: { title: "B normal", departmentId: d1.id, ownerId: owner.id } });
      const deptCount = await p.department.count();
      const r = deploy(db, fullSchema);
      check("B: migration succeeds", r.ok, r.output.slice(-600));
      check("B: NULL Project/Activity resolved to the legacy default Department", (await p.project.findUniqueOrThrow({ where: { id: np.id } })).departmentId === it!.id && (await p.projectActivity.findUniqueOrThrow({ where: { id: na.id } })).departmentId === it!.id);
      check("B: their Workspace = the legacy default Department", (await p.projectImplementationWorkspace.count({ where: { projectId: np.id, departmentId: it!.id } })) === 1 && (await p.activityImplementationWorkspace.count({ where: { activityId: na.id, departmentId: it!.id } })) === 1);
      check("B: no Department created", (await p.department.count()) === deptCount);
    } finally { await p.$disconnect(); }
  });

  // ── C ──
  await scenario("C nulls without legacy default", async (db) => {
    const p = client(db);
    try {
      const { owner } = await seedBase(p, { withIt: false });
      const np = await p.project.create({ data: { title: "C null project", ownerId: owner.id } });
      const a = await p.projectActivity.create({ data: { title: "C act", projectId: np.id, status: ActivityStatus.IN_PROGRESS, progress: 7 } });
      const r = deploy(db, fullSchema);
      check("C: migration FAILS with the diagnostic", !r.ok && r.output.includes("legacy default Department"), r.output.slice(-500));
      check("C: atomic — no new table exists", !(await regclass(db, "ProjectImplementationWorkspace")) && !(await regclass(db, "GlobalActivityStatusConfig")) && !(await regclass(db, "WorkspaceAssignmentAuditEvent")));
      check("C: data untouched (NULL kept, progress kept, no Department created)", (await sql(db, `SELECT "departmentId" FROM "Project" WHERE id=$1`, [np.id])).rows[0].departmentId === null && (await sql(db, `SELECT progress FROM "ProjectActivity" WHERE id=$1`, [a.id])).rows[0].progress === 7 && (await sql(db, `SELECT count(*)::int n FROM "Department" WHERE slug='it'`)).rows[0].n === 0);
    } finally { await p.$disconnect(); }
  });

  // ── D ──
  await scenario("D mismatches inactive subdepartments snapshots audit", async (db) => {
    const p = client(db);
    try {
      const { d1, d2, owner } = await seedBase(p, { withIt: false });
      const inactive = await p.department.create({ data: { name: `Reh Inactive ${RUN}`, slug: `reh-inactive-${RUN}`, isActive: false } });
      const s1 = await p.subDepartment.create({ data: { name: "S1", departmentId: d1.id } });
      const s2 = await p.subDepartment.create({ data: { name: "S2", departmentId: d2.id } });
      await p.activityProgressConfig.create({ data: { departmentId: d1.id, status: ActivityStatus.IN_PROGRESS, progressPercent: 45, sortOrder: 1 } });
      const pr = await p.project.create({ data: { title: "D mismatch project", departmentId: d1.id, subDepartmentId: s1.id, ownerId: owner.id, expectedTotalInitialDays: 9, actualTotalDays: 11 } });
      const mis = await p.projectActivity.create({ data: { title: "D act in D2", projectId: pr.id, departmentId: d2.id, subDepartmentId: s1.id, status: ActivityStatus.TODO, taskSubTypeCost: "123.45", expectedDays: 6, actualDays: 8 } });
      const snap = await p.projectActivity.create({ data: { title: "D snapshot", projectId: pr.id, departmentId: d1.id, subDepartmentId: s1.id, status: ActivityStatus.IN_PROGRESS, progress: 10 } });
      const gap = await p.projectActivity.create({ data: { title: "D no mapping", departmentId: d2.id, subDepartmentId: s2.id, status: ActivityStatus.BLOCKED, progress: 33 } });
      const old = await p.project.create({ data: { title: "D inactive dept project", departmentId: inactive.id, ownerId: owner.id, status: ProjectStatus.COMPLETED } });
      const pre = await sql(db, `SELECT count(*)::int n FROM "ProjectRequestAuditEvent"`).catch(() => ({ rows: [{ n: -1 }] }));
      const r = deploy(db, fullSchema);
      check("D: migration succeeds", r.ok, r.output.slice(-600));
      const pws = (await p.projectImplementationWorkspace.findMany({ where: { projectId: pr.id } })).map((w) => w.departmentId).sort();
      check("D: mismatch reconciled — the Activity's Department ADDED to its Project", JSON.stringify(pws) === JSON.stringify([d1.id, d2.id].sort()), pws);
      check("D: the mismatching Activity itself is unchanged (business Department D2)", (await p.projectActivity.findUniqueOrThrow({ where: { id: mis.id } })).departmentId === d2.id);
      const ev = await p.workspaceAssignmentAuditEvent.findMany({ where: { entityId: pr.id, action: "MIGRATION_RECONCILIATION" } });
      check("D: reconciliation audited once (Project, added Workspace, Activity ids)", ev.length === 1 && (ev[0].metadata as any)?.addedWorkspace === d2.id && (ev[0].metadata as any)?.activityIds?.includes(mis.id));
      check("D: inactive historical Department kept as the Workspace of its own Project", (await p.projectImplementationWorkspace.count({ where: { projectId: old.id, departmentId: inactive.id } })) === 1 && !(await p.department.findUniqueOrThrow({ where: { id: inactive.id } })).isActive);
      check("D: valid business Sub-department copied to the implementation association", (await p.projectImplementationWorkspace.findUniqueOrThrow({ where: { projectId_departmentId: { projectId: pr.id, departmentId: d1.id } } })).subDepartmentId === s1.id);
      check("D: a Sub-department of another Department is NOT copied (association sub-department null)…", (await p.activityImplementationWorkspace.findUniqueOrThrow({ where: { activityId_departmentId: { activityId: mis.id, departmentId: d2.id } } })).subDepartmentId === null);
      check("…and the business Sub-department value itself is preserved untouched", (await p.projectActivity.findUniqueOrThrow({ where: { id: mis.id } })).subDepartmentId === s1.id);
      check("D: historical progress snapshot = the previously displayed mapping (10 → 45)", (await p.projectActivity.findUniqueOrThrow({ where: { id: snap.id } })).progress === 45);
      check("D: an Activity without an enabled mapping keeps its stored progress (33)", (await p.projectActivity.findUniqueOrThrow({ where: { id: gap.id } })).progress === 33);
      const m = await p.projectActivity.findUniqueOrThrow({ where: { id: mis.id } });
      const pj = await p.project.findUniqueOrThrow({ where: { id: pr.id } });
      check("D: cost snapshot, Expected/Actual Days and Project durations preserved", String(m.taskSubTypeCost) === "123.45" && m.expectedDays === 6 && m.actualDays === 8 && pj.expectedTotalInitialDays === 9 && pj.actualTotalDays === 11);
      const orph = await p.$queryRawUnsafe<any[]>(`SELECT 1 FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" WHERE a."projectId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId")`);
      const missing = await p.$queryRawUnsafe<any[]>(`SELECT 1 FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id) UNION ALL SELECT 1 FROM "ProjectActivity" a WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id)`);
      check("D: no orphaned Activity Workspace, no record without a Workspace", orph.length === 0 && missing.length === 0);
      check("D: pre-existing audit tables untouched", (await sql(db, `SELECT count(*)::int n FROM "ProjectRequestAuditEvent"`).catch(() => ({ rows: [{ n: -1 }] }))).rows[0].n === pre.rows[0].n);
      await p.projectActivity.deleteMany({ where: { projectId: pr.id } });
      await p.project.delete({ where: { id: pr.id } });
      check("D: the reconciliation audit row SURVIVES deleting the Project (no FK / cascade)", (await p.workspaceAssignmentAuditEvent.count({ where: { entityId: pr.id } })) === 1);

      // ── E (on the same migrated database) ──
      console.log("\n=== E idempotent re-run ===\n");
      const before = await sql(db, `SELECT (SELECT count(*) FROM "ProjectImplementationWorkspace")::int pw, (SELECT count(*) FROM "ActivityImplementationWorkspace")::int aw, (SELECT count(*) FROM "WorkspaceAssignmentAuditEvent")::int ev, (SELECT string_agg(id||':'||progress, ',' ORDER BY id) FROM "ProjectActivity") prog, (SELECT string_agg(status||':'||"progressPercent", ',' ORDER BY status) FROM "GlobalActivityStatusConfig") g`);
      await sql(db, migrationSql);
      const after = await sql(db, `SELECT (SELECT count(*) FROM "ProjectImplementationWorkspace")::int pw, (SELECT count(*) FROM "ActivityImplementationWorkspace")::int aw, (SELECT count(*) FROM "WorkspaceAssignmentAuditEvent")::int ev, (SELECT string_agg(id||':'||progress, ',' ORDER BY id) FROM "ProjectActivity") prog, (SELECT string_agg(status||':'||"progressPercent", ',' ORDER BY status) FROM "GlobalActivityStatusConfig") g`);
      check("E: re-running the migration changes nothing (associations, audit, progress, global config)", JSON.stringify(before.rows[0]) === JSON.stringify(after.rows[0]), { before: before.rows[0], after: after.rows[0] });
    } finally { await p.$disconnect(); }
  });

  // ── F ──
  await scenario("F induced mid-migration failure", async (db) => {
    const p = client(db);
    try {
      const { it, owner } = await seedBase(p, { withIt: true });
      await p.activityProgressConfig.create({ data: { departmentId: it!.id, status: ActivityStatus.IN_PROGRESS, progressPercent: 45, sortOrder: 1 } });
      const np = await p.project.create({ data: { title: "F null", ownerId: owner.id } });
      const a = await p.projectActivity.create({ data: { title: "F act", projectId: np.id, departmentId: it!.id, status: ActivityStatus.IN_PROGRESS, progress: 10 } });
      await sql(db, `CREATE FUNCTION reh_block() RETURNS trigger AS $$ BEGIN IF OLD."departmentId" IS NULL THEN RAISE EXCEPTION 'rehearsal: induced failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
                     CREATE TRIGGER reh_block BEFORE UPDATE ON "Project" FOR EACH ROW EXECUTE FUNCTION reh_block();`);
      const r = deploy(db, fullSchema);
      check("F: migration fails at the induced point", !r.ok && r.output.includes("induced failure"), r.output.slice(-400));
      check("F: DDL from earlier in the block rolled back (no new tables / types)", !(await regclass(db, "ProjectImplementationWorkspace")) && !(await regclass(db, "GlobalActivityStatusConfig")) && (await sql(db, `SELECT count(*)::int n FROM pg_type WHERE typname='WorkspaceAuditAction'`)).rows[0].n === 0);
      check("F: progress snapshot rolled back (10 kept, not 45)", (await sql(db, `SELECT progress FROM "ProjectActivity" WHERE id=$1`, [a.id])).rows[0].progress === 10);
      check("F: NULL Department kept", (await sql(db, `SELECT "departmentId" FROM "Project" WHERE id=$1`, [np.id])).rows[0].departmentId === null);
    } finally { await p.$disconnect(); }
  });

  // ── G ──
  await scenario("G induced integrity-check failure", async (db) => {
    const p = client(db);
    try {
      const { d1, it, owner } = await seedBase(p, { withIt: true });
      await p.activityProgressConfig.create({ data: { departmentId: d1.id, status: ActivityStatus.IN_PROGRESS, progressPercent: 45, sortOrder: 1 } });
      const victim = await p.project.create({ data: { title: "G victim", departmentId: d1.id, ownerId: owner.id } });
      const np = await p.project.create({ data: { title: "G null", ownerId: owner.id } });
      const a = await p.projectActivity.create({ data: { title: "G act", projectId: victim.id, departmentId: d1.id, status: ActivityStatus.IN_PROGRESS, progress: 10 } });
      // Pre-create the association table exactly as the migration defines it
      // (CREATE TABLE IF NOT EXISTS then skips it) with a trigger that silently
      // drops the victim Project's backfill row.
      await sql(db, `CREATE TABLE "ProjectImplementationWorkspace" ("projectId" TEXT NOT NULL, "departmentId" TEXT NOT NULL, "subDepartmentId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdById" TEXT, CONSTRAINT "ProjectImplementationWorkspace_pkey" PRIMARY KEY ("projectId","departmentId"));
                     CREATE FUNCTION reh_drop() RETURNS trigger AS $$ BEGIN IF NEW."projectId" = '${victim.id}' THEN RETURN NULL; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
                     CREATE TRIGGER reh_drop BEFORE INSERT ON "ProjectImplementationWorkspace" FOR EACH ROW EXECUTE FUNCTION reh_drop();`);
      const r = deploy(db, fullSchema);
      check("G: integrity check aborts ('Project(s) without an implementation Workspace')", !r.ok && r.output.includes("without an implementation Workspace"), r.output.slice(-400));
      check("G: every write of the block rolled back — no association rows, no global tables", (await sql(db, `SELECT count(*)::int n FROM "ProjectImplementationWorkspace"`)).rows[0].n === 0 && !(await regclass(db, "ActivityImplementationWorkspace")) && !(await regclass(db, "GlobalActivityStatusConfig")));
      check("G: the integrity-trigger migration was NOT applied after the failure", (await sql(db, `SELECT count(*)::int n FROM pg_trigger WHERE tgname LIKE 'mw_%'`)).rows[0].n === 0);
      check("G: NULL resolution and progress snapshot rolled back", (await sql(db, `SELECT "departmentId" FROM "Project" WHERE id=$1`, [np.id])).rows[0].departmentId === null && (await sql(db, `SELECT progress FROM "ProjectActivity" WHERE id=$1`, [a.id])).rows[0].progress === 10);
      void it;
    } finally { await p.$disconnect(); }
  });

  rmSync(tmp, { recursive: true, force: true });
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(async () => {
    for (const db of created.reverse()) await sql(null, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch((e) => console.warn("drop failed", db, e.message));
    console.log(`\nDisposable databases dropped: ${created.length}`);
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  });
