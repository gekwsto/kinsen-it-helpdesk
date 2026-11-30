/**
 * Membership v2 migration under concurrent writers — deterministic, real
 * PostgreSQL sessions against the real migration (`prisma migrate deploy`).
 *
 *  E1. A writer IN FLIGHT when the migration starts finishes first and is
 *      captured (fingerprints + backfill include it). Writers that arrive
 *      while the migration waits/holds its locks QUEUE behind it and, when
 *      they proceed, are rejected by the writer guard (installed before the
 *      locks are released) — no update lands between verification and guard
 *      activation. Unrelated writes proceed normally afterwards.
 *  E2. A writer holding a lock longer than lock_timeout (10s) makes the
 *      migration fail within the bound, with nothing applied; the writer
 *      then commits normally.
 *  E3. A forced lock-order deadlock (writer holds User, then wants
 *      DepartmentMembership) is resolved by PostgreSQL: exactly one side
 *      fails, and the outcome is all-or-nothing and consistent.
 *  E4. A failure in the middle of the DDL (after types and four tables were
 *      created) rolls back everything — complete rollback.
 *
 * Usage: npx tsx scripts/test-membership-v2-migration-concurrency.ts
 */
import { Client } from "pg";
import { execSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, cpSync, readdirSync } from "node:fs";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function admin(sql: string) {
  const c = new Client({ connectionString: urlFor("postgres") });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}
async function client(db: string) {
  const c = new Client({ connectionString: urlFor(db), application_name: "mv2-concurrency-writer" });
  await c.connect();
  return c;
}
function prismaDir(includeNew: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "mv2con-"));
  mkdirSync(join(dir, "migrations"));
  cpSync("prisma/schema.prisma", join(dir, "schema.prisma"));
  cpSync("prisma/migrations/migration_lock.toml", join(dir, "migrations", "migration_lock.toml"));
  for (const m of readdirSync("prisma/migrations")) {
    if (m === "migration_lock.toml" || (!includeNew && m === NEW_MIGRATION)) continue;
    cpSync(join("prisma/migrations", m), join(dir, "migrations", m), { recursive: true });
  }
  return dir;
}
function migrateSync(db: string, dir: string) {
  execSync(`npx prisma migrate deploy --schema ${join(dir, "schema.prisma")}`, { env: { ...process.env, DATABASE_URL: urlFor(db) }, stdio: "pipe" });
}
function migrateAsync(db: string, dir: string): Promise<{ ok: boolean; out: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn("npx", ["prisma", "migrate", "deploy", "--schema", join(dir, "schema.prisma")], { env: { ...process.env, DATABASE_URL: urlFor(db) } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ ok: code === 0, out, ms: Date.now() - started }));
  });
}
async function freshDb(db: string, before: string) {
  await admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin(`CREATE DATABASE ${db}`);
  migrateSync(db, before);
  const c = await client(db);
  try {
    for (const d of ["d1", "d2"]) await c.query(`INSERT INTO "Department" (id, name, slug, "isActive", "updatedAt") VALUES ($1, $1, $1, true, now())`, [d]);
    for (const u of ["u1", "u2"]) await c.query(`INSERT INTO "User" (id, email, name, role, "authProvider", "isActive", "updatedAt") VALUES ($1, $1 || '@mv2c.test', $1, 'USER', 'CREDENTIALS', true, now())`, [u]);
    const m = (id: string, u: string, d: string, role: string, source: string, primary: boolean) =>
      c.query(`INSERT INTO "DepartmentMembership" (id, "userId", "departmentId", role, source, "isPrimary", "isActive", "updatedAt") VALUES ($1,$2,$3,$4::"DepartmentRole",$5::"MembershipSource",$6,true,now())`, [id, u, d, role, source, primary]);
    await m("m1", "u1", "d1", "REQUESTER", "MICROSOFT_DEPARTMENT", true);
    await m("m2", "u1", "d2", "AGENT_ASSIGNEE", "MANUAL", false);
    await m("m3", "u2", "d1", "VIEWER", "MICROSOFT_GROUP", false);
    await c.query(`UPDATE "User" SET "departmentId" = 'd1' WHERE id = 'u1'`);
  } finally {
    await c.end();
  }
}
const FP = `SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.id)) AS h FROM (SELECT id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive", "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt" FROM "DepartmentMembership") t`;
async function waitForLockWait(db: string, relname: string, mode: string, excludePids: number[] = [], timeoutMs = 30000): Promise<number | null> {
  const c = await client(db);
  try {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const r = await c.query(
        `SELECT l.pid FROM pg_locks l JOIN pg_class cl ON cl.oid = l.relation WHERE cl.relname = $1 AND l.mode = $2 AND NOT l.granted`,
        [relname, mode]
      );
      const pid = r.rows.map((x) => Number(x.pid)).find((p) => !excludePids.includes(p));
      if (pid) return pid;
      await sleep(50);
    }
    return null;
  } finally {
    await c.end();
  }
}
async function tableCount(db: string) {
  const c = await client(db);
  try {
    return Number((await c.query(`SELECT count(*) AS n FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('UserDepartmentPlacement','DepartmentAccessGrant','DepartmentAccessSuppression','MembershipSyncWatermark','MembershipAuditEvent')`)).rows[0].n);
  } finally {
    await c.end();
  }
}

async function main() {
  const before = prismaDir(false);
  const after = prismaDir(true);
  const db = "kinsen_mv2_concurrency";

  console.log("\n=== E1. In-flight writer captured; queued writers rejected by the guard ===\n");
  {
    await freshDb(db, before);
    const w = await client(db);
    await w.query("BEGIN");
    await w.query(`UPDATE "DepartmentMembership" SET role = 'VIEWER', "updatedAt" = now() WHERE id = 'm2'`); // in flight, uncommitted
    const v = await client(db);
    await v.query("BEGIN");
    await v.query(`UPDATE "User" SET name = 'v-in-flight' WHERE id = 'u1'`); // in-flight User writer (unrelated column)
    const migration = migrateAsync(db, after);
    const migPid = await waitForLockWait(db, "DepartmentMembership", "ShareRowExclusiveLock");
    check("E1a. the migration is waiting for its table lock BEFORE any precheck/fingerprint/backfill (in-flight writer holds the row)", migPid !== null && (await tableCount(db)) === 0);

    // Writers arriving now queue BEHIND the migration's pending lock.
    const x = await client(db);
    const queuedMembership = x.query(`UPDATE "DepartmentMembership" SET role = 'DEPARTMENT_MANAGER', "updatedAt" = now() WHERE id = 'm3'`).then(() => "written").catch((e) => String(e.message));
    const xPid = await waitForLockWait(db, "DepartmentMembership", "RowExclusiveLock", [migPid!]);
    check("E1b. a membership writer arriving now queues behind the migration (lock wait observed)", xPid !== null);

    await w.query("COMMIT"); // migration takes DepartmentMembership, then waits for User (held by v)
    const migUserPid = await waitForLockWait(db, "User", "ShareRowExclusiveLock");
    const y = await client(db);
    const queuedUserDept = y.query(`UPDATE "User" SET "departmentId" = 'd2' WHERE id = 'u2'`).then(() => "written").catch((e) => String(e.message));
    const yPid = await waitForLockWait(db, "User", "RowExclusiveLock", [migUserPid ?? -1]);
    check("E1b2. a User.departmentId writer arriving while the migration waits for User also queues behind it", migUserPid !== null && yPid !== null);
    await v.query("COMMIT"); // migration now holds both locks: prechecks, fingerprints, backfill, verify, guard, commit
    const res = await migration;
    const xr = await queuedMembership;
    const yr = await queuedUserDept;
    await Promise.all([w.end(), v.end(), x.end(), y.end()]);
    check("E1c. migration succeeds once the in-flight writer committed", res.ok, res.out.slice(-300));
    const c = await client(db);
    try {
      const vr = (await c.query(`SELECT "before", "after" FROM "MembershipAuditEvent" WHERE id = 'mv2_preflight_fingerprint'`)).rows[0];
      const grant = (await c.query(`SELECT role FROM "DepartmentAccessGrant" WHERE "userId" = 'u1' AND "departmentId" = 'd2' AND source = 'MANUAL'`)).rows[0];
      const m3 = (await c.query(`SELECT role FROM "DepartmentMembership" WHERE id = 'm3'`)).rows[0];
      const u2 = (await c.query(`SELECT "departmentId" FROM "User" WHERE id = 'u2'`)).rows[0];
      const live = (await c.query(FP)).rows[0].h;
      check("E1d. the in-flight write landed BEFORE the lock and is captured by the backfill (grant role VIEWER)", grant?.role === "VIEWER");
      check("E1e. queued membership write was REJECTED by the writer guard when it proceeded (never landed)", xr.includes("membership_v2_writer_guard") && m3.role === "VIEWER", xr);
      check("E1f. queued User.departmentId write was REJECTED by the writer guard", yr.includes("membership_v2_writer_guard") && u2.departmentId === null, yr);
      check("E1g. live fingerprint == fingerprint recorded under the lock == fingerprint at commit (nothing landed in between)", !!vr && vr.before.membershipFingerprint === live && vr.after.membershipFingerprint === live && vr.after.verified === true);
      const unrelated = await c.query(`UPDATE "User" SET name = 'after-cutover' WHERE id = 'u2'`).then(() => "ok").catch((e) => String(e.message));
      check("E1h. unrelated writes proceed normally after the cutover", unrelated === "ok");
    } finally {
      await c.end();
    }
  }

  console.log("\n=== E2. Bounded lock timeout: the migration fails within 10s, nothing applied ===\n");
  {
    await freshDb(db, before);
    const fp0 = await (async () => { const c = await client(db); try { return (await c.query(FP)).rows[0].h; } finally { await c.end(); } })();
    const w = await client(db);
    await w.query("BEGIN");
    await w.query(`UPDATE "DepartmentMembership" SET "updatedAt" = "updatedAt" WHERE id = 'm1'`); // holds the lock past lock_timeout
    const res = await migrateAsync(db, after);
    await w.query("COMMIT");
    await w.end();
    const fp1 = await (async () => { const c = await client(db); try { return (await c.query(FP)).rows[0].h; } finally { await c.end(); } })();
    check("E2a. migration fails with a lock-timeout error", !res.ok && /lock timeout/i.test(res.out), res.out.split("\n").filter((l) => /rror/.test(l)).slice(0, 2));
    check("E2b. ...within the bound (>= 10s, well under a minute incl. tooling)", res.ms >= 10000 && res.ms < 60000, res.ms);
    check("E2c. ...complete rollback: no v2 tables, memberships byte-identical, the writer committed normally", (await tableCount(db)) === 0 && fp0 === fp1);
  }

  console.log("\n=== E3. Lock-order deadlock: resolved, all-or-nothing ===\n");
  {
    await freshDb(db, before);
    const w = await client(db);
    await w.query("BEGIN");
    await w.query(`UPDATE "User" SET name = 'w-holds-user' WHERE id = 'u1'`); // holds User
    const migration = migrateAsync(db, after);
    const migPid = await waitForLockWait(db, "User", "ShareRowExclusiveLock");
    check("E3a. migration holds DepartmentMembership and waits for User (lock order: memberships, then User)", migPid !== null);
    const wDeadlock = w.query(`UPDATE "DepartmentMembership" SET "updatedAt" = now() WHERE id = 'm2'`).then(() => "ok").catch((e) => String(e.message)); // closes the cycle
    const wr = await wDeadlock;
    if (wr === "ok") await w.query("COMMIT").catch(() => {}); else await w.query("ROLLBACK").catch(() => {});
    const res = await migration;
    await w.end();
    const migDeadlock = !res.ok && /deadlock/i.test(res.out);
    const writerDeadlock = /deadlock/i.test(wr);
    check("E3b. PostgreSQL detected the deadlock and failed exactly one side", migDeadlock !== writerDeadlock, { wr, migOk: res.ok });
    const c = await client(db);
    try {
      const tables = await tableCount(db);
      const u1 = (await c.query(`SELECT name FROM "User" WHERE id = 'u1'`)).rows[0].name;
      if (res.ok) {
        const vr = (await c.query(`SELECT "after" FROM "MembershipAuditEvent" WHERE id = 'mv2_preflight_fingerprint'`)).rows[0];
        check("E3c. migration won: writer rolled back (no partial write), migration verified and complete", writerDeadlock && u1 === "u1" && tables === 5 && vr?.after.verified === true);
      } else {
        check("E3c. migration lost: nothing applied, the writer's transaction committed intact", tables === 0 && u1 === "w-holds-user");
      }
    } finally {
      await c.end();
    }
  }

  console.log("\n=== E4. Failure in the middle of the DDL rolls back everything ===\n");
  {
    await freshDb(db, before);
    const c = await client(db);
    await c.query(`CREATE TABLE "MembershipAuditEvent" (id text)`); // collides with the LAST table the migration creates
    const res = await migrateAsync(db, after);
    const leftovers = Number((await c.query(`
      SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('UserDepartmentPlacement','DepartmentAccessGrant','DepartmentAccessSuppression','MembershipSyncWatermark'))
           + (SELECT count(*) FROM pg_type WHERE typname IN ('AccessGrantSource','PlacementSource','MembershipSyncSource','MembershipAuditAction','MembershipActorType'))
           + (SELECT count(*) FROM pg_proc WHERE proname IN ('membership_v2_writer_guard','membership_audit_append_only')) AS n`)).rows[0].n);
    const lockStillHeld = Number((await c.query(`SELECT count(*) AS n FROM pg_locks l JOIN pg_class cl ON cl.oid = l.relation WHERE cl.relname IN ('DepartmentMembership','User') AND l.mode = 'ShareRowExclusiveLock'`)).rows[0].n);
    await c.end();
    check("E4a. migration fails on the collision (after creating 5 types and 4 tables)", !res.ok && /already exists/i.test(res.out), res.out.split("\n").filter((l) => /rror/.test(l)).slice(0, 2));
    check("E4b. complete rollback: none of the earlier-created types / tables / functions remain", leftovers === 0, leftovers);
    check("E4c. no lock left behind", lockStillHeld === 0);
  }

  await admin(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
