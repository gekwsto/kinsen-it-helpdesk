/**
 * Migration preservation test — 20261207090000_membership_access_grants.
 *
 * Builds throwaway databases at the PREVIOUS migration, inserts every
 * DepartmentMembership shape the old model could produce, applies the new
 * migration, and proves:
 *   A. every DepartmentMembership row and every User.departmentId is
 *      byte-identical afterwards (active access, roles, custom roles,
 *      primaries, locks, inactive rows untouched — nothing reactivated);
 *   B. the backfill is exactly 1:1 (placements, MANUAL grants,
 *      LEGACY_UNVERIFIED grants, MIGRATED audit events);
 *   C. the writer guard rejects legacy writers and allows the v2 writer and
 *      foreign-key actions; the audit table is append-only;
 *   D. unpreservable states ABORT the whole migration (two active primaries,
 *      a lock on a non-primary row) and leave the database untouched.
 *
 * Usage: npx tsx scripts/test-membership-v2-migration.ts
 */
import { Client } from "pg";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, cpSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "dotenv";

config();
const BASE = process.env.DATABASE_URL!;
const NEW_MIGRATION = "20261207090000_membership_access_grants";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const urlFor = (db: string) => { const u = new URL(BASE); u.pathname = `/${db}`; return u.toString(); };

async function admin<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: urlFor("postgres") });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
async function withDb<T>(db: string, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: urlFor(db) });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/** A prisma dir holding all migrations up to (excluding) the new one, or including it. */
function prismaDir(includeNew: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "mv2mig-"));
  mkdirSync(join(dir, "migrations"));
  cpSync("prisma/schema.prisma", join(dir, "schema.prisma"));
  cpSync("prisma/migrations/migration_lock.toml", join(dir, "migrations", "migration_lock.toml"));
  for (const m of readdirSync("prisma/migrations")) {
    if (m === "migration_lock.toml") continue;
    if (!includeNew && m === NEW_MIGRATION) continue;
    cpSync(join("prisma/migrations", m), join(dir, "migrations", m), { recursive: true });
  }
  return dir;
}
function migrate(db: string, dir: string): { ok: boolean; out: string } {
  try {
    const out = execSync(`npx prisma migrate deploy --schema ${join(dir, "schema.prisma")}`, { env: { ...process.env, DATABASE_URL: urlFor(db) }, stdio: "pipe" }).toString();
    return { ok: true, out };
  } catch (e: any) {
    return { ok: false, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

function runner(db: string, post: boolean): { code: number; json: any } {
  try {
    const out = execSync(`node scripts/membership-v2-preflight.cjs${post ? " --post-migration" : ""}`, { env: { ...process.env, PREFLIGHT_DATABASE_URL: urlFor(db) }, stdio: "pipe" }).toString();
    return { code: 0, json: JSON.parse(out) };
  } catch (e: any) {
    let json: any = null;
    try { json = JSON.parse(String(e.stdout ?? "")); } catch {}
    return { code: e.status ?? 1, json };
  }
}

async function freshDbAtPrevious(db: string, before: string): Promise<void> {
  await admin(async (c) => { await c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`); await c.query(`CREATE DATABASE ${db}`); });
  const r = migrate(db, before);
  if (!r.ok) throw new Error(`could not build ${db}: ${r.out}`);
}

async function insertFixture(c: Client, opts: { extraPrimary?: boolean; strayLock?: boolean } = {}) {
  const q = (sql: string, params: unknown[] = []) => c.query(sql, params);
  for (const d of ["d1", "d2", "d3", "d4", "d5"]) {
    await q(`INSERT INTO "Department" (id, name, slug, "isActive", "updatedAt") VALUES ($1, $2, $3, true, now())`, [d, `MV2 ${d}`, `mv2-${d}`]);
  }
  await q(`INSERT INTO "CustomRole" (id, key, name, "isBuiltIn", scope, "isActive", "updatedAt") VALUES ('cr1', 'MV2_CR', 'MV2 custom', false, 'DEPARTMENT', true, now())`);
  const users = ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "adm"];
  for (const u of users) {
    await q(`INSERT INTO "User" (id, email, name, role, "authProvider", "isActive", "updatedAt") VALUES ($1, $2, $1, 'USER', 'CREDENTIALS', true, now())`, [u, `${u}@mv2.test`]);
  }
  const m = (id: string, user: string, dept: string, role: string, source: string, isPrimary: boolean, isActive: boolean, customRoleId: string | null = null, lockedBy: string | null = null) =>
    q(
      `INSERT INTO "DepartmentMembership" (id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive", "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt")
       VALUES ($1,$2,$3,$4::"DepartmentRole",$5,$6::"MembershipSource",$7,$8,$9,$10, now() - interval '30 days', now() - interval '1 day')`,
      [id, user, dept, role, customRoleId, source, isPrimary, isActive, lockedBy, lockedBy ? new Date("2026-11-01T10:00:00Z") : null]
    );
  // u1: MANUAL primary + MANUAL secondary + MANUAL inactive
  await m("m1", "u1", "d1", "DEPARTMENT_MANAGER", "MANUAL", true, true);
  await m("m2", "u1", "d2", "AGENT_ASSIGNEE", "MANUAL", false, true);
  await m("m3", "u1", "d3", "VIEWER", "MANUAL", false, false);
  // u2: SQLGeneral primary (LOCKED) + Microsoft-group secondary + SQLGeneral secondary + inactive Microsoft row
  await m("m4", "u2", "d1", "REQUESTER", "SQLGENERAL_DEPARTMENT", true, true, null, "adm");
  await m("m5", "u2", "d2", "AGENT_ASSIGNEE", "MICROSOFT_GROUP", false, true);
  await m("m6", "u2", "d3", "REQUESTER", "SQLGENERAL_DEPARTMENT", false, true);
  await m("m7", "u2", "d4", "VIEWER", "MICROSOFT_DEPARTMENT", false, false);
  // u3: Microsoft primary with a custom role
  await m("m8", "u3", "d2", "VIEWER", "MICROSOFT_DEPARTMENT", true, true, "cr1");
  // u4: legacy automatic primary (Microsoft job title)
  await m("m9", "u4", "d3", "REQUESTER", "MICROSOFT_JOB_TITLE", true, true);
  // u5: no primary, MANUAL custom-role secondary
  await m("m10", "u5", "d4", "VIEWER", "MANUAL", false, true, "cr1");
  // u6: only inactive rows, including an inactive primary row
  await m("m11", "u6", "d1", "REQUESTER", "MICROSOFT_DEPARTMENT", true, false);
  await m("m12", "u6", "d2", "VIEWER", "MANUAL", false, false);
  // u7: User.departmentId deliberately mismatched with its primary (must be preserved)
  await m("m13", "u7", "d5", "REQUESTER", "MANUAL", true, true);
  await q(`UPDATE "User" SET "departmentId" = 'd1' WHERE id IN ('u1','u2')`);
  await q(`UPDATE "User" SET "departmentId" = 'd2' WHERE id = 'u3'`);
  await q(`UPDATE "User" SET "departmentId" = 'd3' WHERE id = 'u4'`);
  await q(`UPDATE "User" SET "departmentId" = 'd4' WHERE id = 'u7'`);
  if (opts.extraPrimary) await m("mx", "u1", "d5", "VIEWER", "MANUAL", true, true);
  if (opts.strayLock) await q(`UPDATE "DepartmentMembership" SET "primaryLockedById" = 'adm', "primaryLockedAt" = now() WHERE id = 'm2'`);
}

const SNAPSHOT_SQL = `
  SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.id)) AS h, count(*) AS n FROM (
    SELECT id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive", "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt"
      FROM "DepartmentMembership") t`;
const USER_SNAPSHOT_SQL = `SELECT md5(string_agg(id || ':' || coalesce("departmentId", '-'), '|' ORDER BY id)) AS h FROM "User"`;

async function main() {
  const before = prismaDir(false);
  const after = prismaDir(true);

  console.log("\n=== A/B/C. Happy path: preservation, 1:1 backfill, writer guard ===\n");
  const db = "kinsen_mv2_mig_ok";
  await freshDbAtPrevious(db, before);
  await withDb(db, (c) => insertFixture(c));
  const snap1 = await withDb(db, async (c) => ({ m: (await c.query(SNAPSHOT_SQL)).rows[0], u: (await c.query(USER_SNAPSHOT_SQL)).rows[0] }));
  const pre = runner(db, false);
  check("F1. scripts/membership-v2-preflight.cjs (preflight): read-only verified, all blocking checks empty (exit 0), expected counts + fingerprint reported",
    pre.code === 0 && pre.json?.readOnlyVerified === true && pre.json.blockingFailures.length === 0 &&
      Number(pre.json.checks["6_info_expected_backfill"].rows[0].placements_expected) === 5 &&
      pre.json.checks["8a_info_membership_fingerprint"].rows[0].membership_fingerprint === snap1.m.h, pre.json?.blockingFailures);
  const r = migrate(db, after);
  check("migration applies on a database holding every legacy row shape", r.ok, r.out.slice(-400));
  await withDb(db, async (c) => {
    const snap2 = { m: (await c.query(SNAPSHOT_SQL)).rows[0], u: (await c.query(USER_SNAPSHOT_SQL)).rows[0] };
    check("A1. every DepartmentMembership row byte-identical (incl. updatedAt) — nothing rewritten, nothing reactivated", snap1.m.h === snap2.m.h && snap1.m.n === snap2.m.n, { snap1, snap2 });
    check("A2. every User.departmentId identical (the deliberate u7 mismatch preserved, not reconciled)", snap1.u.h === snap2.u.h);
    const placements = (await c.query(`SELECT "userId", "departmentId", source, "sourceDetail", role, "customRoleId", "lockedById" FROM "UserDepartmentPlacement" ORDER BY "userId"`)).rows;
    check("B1. one placement per active primary (u1 MANUAL, u2 SQLGENERAL+lock, u3 MICROSOFT+custom role, u4 LEGACY/MICROSOFT_JOB_TITLE, u7 MANUAL)",
      JSON.stringify(placements.map((p) => [p.userId, p.departmentId, p.source, p.sourceDetail, p.customRoleId, p.lockedById])) ===
        JSON.stringify([["u1", "d1", "MANUAL", null, null, null], ["u2", "d1", "SQLGENERAL", null, null, "adm"], ["u3", "d2", "MICROSOFT", null, "cr1", null], ["u4", "d3", "LEGACY", "MICROSOFT_JOB_TITLE", null, null], ["u7", "d5", "MANUAL", null, null, null]]),
      placements);
    const grants = (await c.query(`SELECT "userId", "departmentId", source, "sourceDetail", role, "customRoleId" FROM "DepartmentAccessGrant" ORDER BY "userId", "departmentId"`)).rows;
    check("B2. MANUAL grants for every active MANUAL row; LEGACY_UNVERIFIED for every active automatic non-primary row; none for inactive rows",
      JSON.stringify(grants.map((g) => [g.userId, g.departmentId, g.source, g.sourceDetail, g.role, g.customRoleId])) ===
        JSON.stringify([
          ["u1", "d1", "MANUAL", null, "DEPARTMENT_MANAGER", null],
          ["u1", "d2", "MANUAL", null, "AGENT_ASSIGNEE", null],
          ["u2", "d2", "LEGACY_UNVERIFIED", "MICROSOFT_GROUP", "AGENT_ASSIGNEE", null],
          ["u2", "d3", "LEGACY_UNVERIFIED", "SQLGENERAL_DEPARTMENT", "REQUESTER", null],
          ["u5", "d4", "MANUAL", null, "VIEWER", "cr1"],
          ["u7", "d5", "MANUAL", null, "REQUESTER", null],
        ]),
      grants);
    check("B3. no suppressions and no watermarks are invented", Number((await c.query(`SELECT (SELECT count(*) FROM "DepartmentAccessSuppression") + (SELECT count(*) FROM "MembershipSyncWatermark") AS n`)).rows[0].n) === 0);
    const audit = (await c.query(`SELECT action, "actorType", count(*)::int AS n FROM "MembershipAuditEvent" GROUP BY 1, 2`)).rows;
    check("B4. MIGRATED audit events = one per created placement / grant (5 + 6) + 1 verification record, actor MIGRATION", audit.length === 1 && audit[0].action === "MIGRATED" && audit[0].actorType === "MIGRATION" && audit[0].n === 12, audit);
    const vr = (await c.query(`SELECT "before", "after", reason FROM "MembershipAuditEvent" WHERE id = 'mv2_preflight_fingerprint'`)).rows[0];
    check("B5. verification record: fingerprints captured under the lock equal the pre-migration snapshot and are unchanged at commit; counts match",
      !!vr && vr.reason === "migration_fingerprint" && vr.before.membershipFingerprint === snap1.m.h && vr.after.membershipFingerprint === snap1.m.h &&
        vr.before.userDepartmentFingerprint === snap1.u.h && vr.after.userDepartmentFingerprint === snap1.u.h &&
        vr.before.expectedPlacements === 5 && vr.after.placements === 5 && vr.before.expectedManualGrants === 4 && vr.after.manualGrants === 4 &&
        vr.before.expectedLegacyGrants === 2 && vr.after.legacyGrants === 2 && vr.before.inactiveRowsUntouched === 4 && vr.after.migratedEventsIncludingThisRecord === 12 && vr.after.verified === true,
      vr);
    const postFp = (await c.query(SNAPSHOT_SQL)).rows[0].h;
    check("B6. operator check right after migration: live fingerprint == recorded fingerprint", postFp === vr?.after.membershipFingerprint);
    const post = runner(db, true);
    check("F2. runner --post-migration right after the migration: fingerprints match the record, counts match, 8 guard triggers (exit 0)", post.code === 0 && post.json?.problems.length === 0 && post.json.counts.guard_triggers === 8, post.json?.problems);
    const preAgain = runner(db, false);
    check("F3. runner preflight after the migration correctly BLOCKS (migration recorded, objects exist)", preAgain.code === 2 && preAgain.json.blockingFailures.includes("3_blocking_migration_history"));
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.membership_writer', 'v2', true)`);
    await c.query(`UPDATE "DepartmentMembership" SET role = 'VIEWER' WHERE id = 'm2'`);
    await c.query("COMMIT");
    const postAfterChange = runner(db, true);
    check("F4. runner --post-migration detects a membership change after the migration (exit 2)", postAfterChange.code === 2 && postAfterChange.json.problems.some((p: string) => p.includes("fingerprint changed")), postAfterChange.json?.problems);

    const fails = async (sql: string) => { try { await c.query(sql); return false; } catch { return true; } };
    check("C1. legacy writer rejected: direct UPDATE of a DepartmentMembership row", await fails(`UPDATE "DepartmentMembership" SET role = 'VIEWER' WHERE id = 'm2'`));
    check("C2. legacy writer rejected: direct INSERT of a DepartmentMembership row", await fails(`INSERT INTO "DepartmentMembership" (id, "userId", "departmentId", role, source, "updatedAt") VALUES ('mz', 'u5', 'd1', 'VIEWER', 'MANUAL', now())`));
    check("C3. legacy writer rejected: User.departmentId change", await fails(`UPDATE "User" SET "departmentId" = 'd2' WHERE id = 'u1'`));
    check("C4. legacy writer rejected: direct grant / placement writes", (await fails(`UPDATE "DepartmentAccessGrant" SET role = 'VIEWER'`)) && (await fails(`UPDATE "UserDepartmentPlacement" SET role = 'VIEWER'`)));
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.membership_writer', 'v2', true)`);
    const v2ok = !(await fails(`UPDATE "DepartmentMembership" SET role = role WHERE id = 'm2'`));
    await c.query("ROLLBACK");
    check("C5. the v2 writer (transaction-local app.membership_writer) is allowed", v2ok);
    check("C6. unrelated User columns still writable by anyone", !(await fails(`UPDATE "User" SET name = 'renamed' WHERE id = 'u1'`)));
    check("C7. audit trail is append-only (UPDATE and DELETE rejected)", (await fails(`UPDATE "MembershipAuditEvent" SET reason = 'x'`)) && (await fails(`DELETE FROM "MembershipAuditEvent"`)));
    let deleteError: string | null = null;
    try { await c.query(`DELETE FROM "Department" WHERE id = 'd4'`); } catch (e: any) { deleteError = e.message; }
    check("C8. FK actions are allowed: deleting a department clears User.departmentId and cascades its rows", deleteError === null && (await c.query(`SELECT "departmentId" FROM "User" WHERE id = 'u7'`)).rows[0].departmentId === null, deleteError);
  });
  await admin((c) => c.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`));

  console.log("\n=== D. Unpreservable states abort the whole migration ===\n");
  for (const [label, opts, expected] of [
    ["two active primaries for one user", { extraPrimary: true }, "more than one ACTIVE primary"],
    ["a primary lock on a non-primary row", { strayLock: true }, "cannot be preserved on a placement"],
  ] as const) {
    const dbx = "kinsen_mv2_mig_abort";
    await freshDbAtPrevious(dbx, before);
    await withDb(dbx, (c) => insertFixture(c, opts));
    const snapA = await withDb(dbx, async (c) => (await c.query(SNAPSHOT_SQL)).rows[0]);
    const rx = migrate(dbx, after);
    await withDb(dbx, async (c) => {
      const tables = (await c.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('UserDepartmentPlacement','DepartmentAccessGrant','MembershipAuditEvent')`)).rows[0].n;
      const snapB = (await c.query(SNAPSHOT_SQL)).rows[0];
      const reason = rx.out.split("\n").find((l) => l.includes("membership v2 migration aborted")) ?? rx.out.split("\n").filter((l) => /Error|ERROR|error/.test(l)).slice(0, 4).join(" | ");
      check(`D. ${label}: migration fails with an explicit reason`, !rx.ok && rx.out.includes(expected), reason);
      check(`D. ${label}: nothing applied (no new tables, memberships untouched)`, tables === 0 && snapA.h === snapB.h);
    });
    await admin((c) => c.query(`DROP DATABASE IF EXISTS ${dbx} WITH (FORCE)`));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
