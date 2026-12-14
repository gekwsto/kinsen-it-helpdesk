/**
 * Rehearses prisma/migrations/20261223090000_project_management_visibility_grants
 * on a DISPOSABLE COPY of the populated local development database (cloned
 * with CREATE DATABASE … TEMPLATE; never the active database itself, never
 * production). The copy is dropped afterwards.
 *
 *  1. Fingerprint (row count + md5 over every row) of the business, membership
 *     and authorization tables before the migration.
 *  2. `prisma migrate deploy` (the REAL migration files) on the copy.
 *  3. Every fingerprint identical afterwards, except Permission (+ exactly the
 *     4 new keys) and RolePermission (+ exactly the 4 cosmetic ADMIN rows);
 *     all pre-existing rows of those two tables unchanged.
 *  4. New tables exist and are EMPTY (no grant created for any user); the
 *     CHECK rejects an all-false grant; the unique (userId, departmentId)
 *     holds; user deletion cascades.
 *  5. Re-running `migrate deploy` is a no-op.
 *
 * The database URL is never printed.
 *
 * Usage: npx tsx --env-file=.env scripts/rehearse-pm-visibility-migration-disposable.ts
 * Requires: no other open connection to the development database (TEMPLATE clone).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const MIGRATION = "20261223090000_project_management_visibility_grants";
const NEW_KEYS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
const TABLES = [
  "User", "Company", "BusinessUnit", "Department", "SubDepartment", "DepartmentMembership", "DepartmentAccessGrant", "DepartmentAccessSuppression",
  "CustomRole", "Project", "ProjectImplementationWorkspace", "ProjectActivity", "ActivityImplementationWorkspace", "ProjectRequest",
  "Ticket", "TicketStatus", "MicrosoftDepartmentMapping", "SqlGeneralDepartmentMapping", "Notification",
];
const RUN = Date.now();
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const baseUrl = new URL(process.env.DATABASE_URL!);
const devDb = decodeURIComponent(baseUrl.pathname.replace(/^\//, ""));
const urlFor = (db: string) => { const u = new URL(baseUrl.toString()); u.pathname = `/${db}`; return u.toString(); };
const scrub = (s: string) => s.split(baseUrl.toString()).join("<url>").split(baseUrl.password || "\u0000").join("<redacted>");

async function sql(db: string, text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: urlFor(db) });
  await c.connect();
  try { return await c.query(text, params); } finally { await c.end(); }
}
function deploy(db: string): { ok: boolean; output: string } {
  try {
    return { ok: true, output: execFileSync("npx", ["prisma", "migrate", "deploy"], { env: { ...process.env, DATABASE_URL: urlFor(db) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e: any) {
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}
const fingerprint = async (db: string, table: string, where = "TRUE") =>
  (await sql(db, `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS h FROM "${table}" t WHERE ${where}`)).rows[0] as { n: number; h: string };
const tableExists = async (db: string, table: string) => (await sql(db, `SELECT 1 FROM information_schema.tables WHERE table_name=$1`, [table])).rowCount === 1;

async function main() {
  const copy = `pmvis_reh_${RUN}`;
  let createdCopy = false;
  try {
    check("the development database has NOT applied the migration yet (rehearsal precedes it)", ((await sql(devDb, `SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE migration_name=$1 AND finished_at IS NOT NULL`, [MIGRATION])).rows[0].n) === 0);
    console.log("Cloning the populated development database into a disposable copy…");
    await sql("postgres", `CREATE DATABASE "${copy}" TEMPLATE "${devDb}"`);
    createdCopy = true;

    const before: Record<string, { n: number; h: string }> = {};
    for (const t of TABLES) before[t] = await fingerprint(copy, t);
    const permBefore = await fingerprint(copy, "Permission");
    const rpBefore = await fingerprint(copy, "RolePermission");
    check("copy is populated (Users, Departments, Projects, Tickets present)", before.User.n > 0 && before.Department.n > 0 && before.Project.n > 0 && before.Ticket.n > 0, { users: before.User.n, depts: before.Department.n, projects: before.Project.n, tickets: before.Ticket.n });
    check("copy: new keys absent before", ((await sql(copy, `SELECT count(*)::int AS n FROM "Permission" WHERE key = ANY($1)`, [NEW_KEYS])).rows[0].n) === 0);

    console.log("\nApplying the real migrations (prisma migrate deploy) to the copy…");
    const r = deploy(copy);
    check("migrate deploy succeeds", r.ok, r.ok ? undefined : scrub(r.output).slice(-1500));

    for (const t of TABLES) {
      const after = await fingerprint(copy, t);
      check(`${t}: unchanged (${before[t].n} rows)`, after.n === before[t].n && after.h === before[t].h, { before: before[t].n, after: after.n });
    }
    const permOld = await fingerprint(copy, "Permission", `key <> ALL(ARRAY['${NEW_KEYS.join("','")}'])`);
    check("Permission: every pre-existing row unchanged", permOld.n === permBefore.n && permOld.h === permBefore.h);
    const newPerms = (await sql(copy, `SELECT key, module, description FROM "Permission" WHERE key = ANY($1) ORDER BY key`, [NEW_KEYS])).rows;
    check("Permission: exactly the 4 new keys added, with display names", newPerms.length === 4 && newPerms.every((p) => /^View (Projects|Activities) by (Owning|Implementing) Department$/.test(p.description)), newPerms);
    const rpOld = await fingerprint(copy, "RolePermission", `"permissionId" NOT IN (SELECT id FROM "Permission" WHERE key = ANY(ARRAY['${NEW_KEYS.join("','")}']))`);
    check("RolePermission: every pre-existing row unchanged", rpOld.n === rpBefore.n && rpOld.h === rpBefore.h);
    const newRp = (await sql(copy, `SELECT rp."roleKey" FROM "RolePermission" rp JOIN "Permission" p ON p.id = rp."permissionId" WHERE p.key = ANY($1)`, [NEW_KEYS])).rows.map((x) => x.roleKey);
    check("RolePermission: the new keys are on the ADMIN role row only (no other built-in or custom role)", newRp.length === 4 && newRp.every((k) => k === "ADMIN"), newRp);

    check("new tables exist", (await tableExists(copy, "ProjectManagementDepartmentGrant")) && (await tableExists(copy, "ProjectManagementGrantAuditEvent")));
    check("no grant created for any existing user", ((await sql(copy, `SELECT count(*)::int AS n FROM "ProjectManagementDepartmentGrant"`)).rows[0].n) === 0);
    check("no audit rows created", ((await sql(copy, `SELECT count(*)::int AS n FROM "ProjectManagementGrantAuditEvent"`)).rows[0].n) === 0);

    // Constraints, on throwaway rows inside the copy only.
    const uid = randomUUID();
    await sql(copy, `INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1,$2,'Reh PMV',now())`, [uid, `pmvis-reh-${RUN}@example.com`]);
    const dept = (await sql(copy, `SELECT id FROM "Department" LIMIT 1`)).rows[0].id as string;
    let rejected = false;
    try { await sql(copy, `INSERT INTO "ProjectManagementDepartmentGrant" (id, "userId", "departmentId", "updatedAt") VALUES ($1,$2,$3,now())`, [randomUUID(), uid, dept]); } catch { rejected = true; }
    check("CHECK rejects an all-false grant", rejected);
    await sql(copy, `INSERT INTO "ProjectManagementDepartmentGrant" (id, "userId", "departmentId", "viewProjectsBelongsTo", "updatedAt") VALUES ($1,$2,$3,true,now())`, [randomUUID(), uid, dept]);
    let dup = false;
    try { await sql(copy, `INSERT INTO "ProjectManagementDepartmentGrant" (id, "userId", "departmentId", "viewActivitiesBelongsTo", "updatedAt") VALUES ($1,$2,$3,true,now())`, [randomUUID(), uid, dept]); } catch { dup = true; }
    check("unique (userId, departmentId) rejects a duplicate grant", dup);
    await sql(copy, `DELETE FROM "User" WHERE id=$1`, [uid]);
    check("deleting the user cascades to the grant", ((await sql(copy, `SELECT count(*)::int AS n FROM "ProjectManagementDepartmentGrant" WHERE "userId"=$1`, [uid])).rows[0].n) === 0);

    const again = deploy(copy);
    check("re-running migrate deploy is a no-op", again.ok && /No pending migrations to apply/i.test(again.output), scrub(again.output).slice(-400));
    check("the development database itself is still un-migrated (untouched by the rehearsal)", ((await sql(devDb, `SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE migration_name=$1`, [MIGRATION])).rows[0].n) === 0);
  } catch (e) {
    check("rehearsal completed without an unexpected error", false, scrub(String(e)).slice(0, 800));
  } finally {
    if (createdCopy) {
      try { await sql("postgres", `DROP DATABASE IF EXISTS "${copy}"`); console.log("\nDisposable copy dropped."); } catch (e) { console.error("Could not drop the disposable copy:", scrub(String(e)).slice(0, 300)); failed++; }
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
