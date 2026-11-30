#!/usr/bin/env node
/**
 * Membership v2 — production preflight / post-migration verification (STRICTLY READ-ONLY).
 *
 * Runbook: docs/membership-v2-production-cutover.md
 *
 * Preflight (before `prisma migrate deploy`):
 *   PREFLIGHT_DATABASE_URL='postgresql://<readonly-role>:<pw>@<host>:5432/<db>?sslmode=require' \
 *     node scripts/membership-v2-preflight.cjs > mv2-preflight.json
 *   exit 0 = all five blocking checks empty, 2 = a blocking check returned rows, 1 = error.
 *
 * Post-migration (after `prisma migrate deploy`, BEFORE promoting the new deployment):
 *   PREFLIGHT_DATABASE_URL='...' node scripts/membership-v2-preflight.cjs --post-migration > mv2-post.json
 *   exit 0 = live fingerprints equal the verification record captured under the
 *   migration's lock, counts match, all 8 writer-guard triggers present; 2 = mismatch.
 *
 * Safety: the session sets default_transaction_read_only = on, every query runs
 * in one READ ONLY / REPEATABLE READ transaction (one consistent snapshot),
 * read-only status is verified, and the transaction is always rolled back.
 * PostgreSQL itself rejects any write. A role with SELECT-only grants is
 * recommended. Needs only the `pg` package (installed with the app).
 */
const { Client } = require("pg");

const url = process.env.PREFLIGHT_DATABASE_URL;
const POST = process.argv.includes("--post-migration");
if (!url) {
  console.error("Set PREFLIGHT_DATABASE_URL (a read-only role is strongly recommended).");
  process.exit(1);
}

const MEMBERSHIP_FP = `
  SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.id)) AS membership_fingerprint, count(*) AS n
    FROM (SELECT id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive",
                 "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt" FROM "DepartmentMembership") t`;
const USER_FP = `SELECT md5(string_agg(id || ':' || coalesce("departmentId", '-'), '|' ORDER BY id)) AS user_department_fingerprint, count(*) AS n FROM "User"`;

const PREFLIGHT = [
  ["1_blocking_multiple_active_primaries", true, `
    SELECT m."userId", u.email, count(*) AS active_primaries,
           string_agg(d.name || ' [' || m.source::text || ']', ', ' ORDER BY m."createdAt") AS departments
      FROM "DepartmentMembership" m JOIN "User" u ON u.id = m."userId" JOIN "Department" d ON d.id = m."departmentId"
     WHERE m."isPrimary" AND m."isActive" GROUP BY m."userId", u.email HAVING count(*) > 1`],
  ["2_blocking_lock_on_non_active_primary", true, `
    SELECT m.id, u.email, d.name, m."isPrimary", m."isActive", m."primaryLockedById", m."primaryLockedAt"
      FROM "DepartmentMembership" m JOIN "User" u ON u.id = m."userId" JOIN "Department" d ON d.id = m."departmentId"
     WHERE (m."primaryLockedById" IS NOT NULL OR m."primaryLockedAt" IS NOT NULL) AND NOT (m."isPrimary" AND m."isActive")`],
  ["3_blocking_migration_history", true, `
    SELECT migration_name, started_at, finished_at, rolled_back_at FROM "_prisma_migrations"
     WHERE (finished_at IS NULL AND rolled_back_at IS NULL) OR migration_name = '20261207090000_membership_access_grants'`],
  ["4_blocking_name_collisions", true, `
    SELECT 'table' AS kind, table_name AS name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN ('UserDepartmentPlacement','DepartmentAccessGrant','DepartmentAccessSuppression','MembershipSyncWatermark','MembershipAuditEvent')
    UNION ALL SELECT 'type', typname FROM pg_type WHERE typname IN ('AccessGrantSource','PlacementSource','MembershipSyncSource','MembershipAuditAction','MembershipActorType')
    UNION ALL SELECT 'function', proname FROM pg_proc WHERE proname IN ('membership_v2_writer_guard','membership_audit_append_only')`],
  ["5_blocking_guard_bypass_defaults", true, `
    SELECT r.rolname, d.datname, c AS setting FROM pg_db_role_setting s
      LEFT JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase, unnest(s.setconfig) c
     WHERE c LIKE 'app.membership_writer%'`],
  ["6_info_expected_backfill", false, `
    SELECT (SELECT count(*) FROM "DepartmentMembership" WHERE "isPrimary" AND "isActive") AS placements_expected,
           (SELECT count(*) FROM "DepartmentMembership" WHERE "isActive" AND source = 'MANUAL') AS manual_grants_expected,
           (SELECT count(*) FROM "DepartmentMembership" WHERE "isActive" AND source <> 'MANUAL' AND NOT "isPrimary") AS legacy_unverified_expected,
           (SELECT count(*) FROM "DepartmentMembership" WHERE NOT "isActive") AS inactive_rows_left_untouched,
           (SELECT count(*) FROM "DepartmentMembership") AS total_rows`],
  ["7_info_user_department_discrepancies", false, `
    SELECT u.id, u.email, u."departmentId" AS user_department_id, m."departmentId" AS active_primary_department_id
      FROM "User" u LEFT JOIN "DepartmentMembership" m ON m."userId" = u.id AND m."isPrimary" AND m."isActive"
     WHERE u."departmentId" IS DISTINCT FROM m."departmentId"`],
  ["8a_info_membership_fingerprint", false, MEMBERSHIP_FP],
  ["8b_info_user_department_fingerprint", false, USER_FP],
];

async function postMigration(client, out) {
  const rec = (await client.query(`SELECT "before", "after", "createdAt" FROM "MembershipAuditEvent" WHERE id = 'mv2_preflight_fingerprint'`)).rows[0];
  const m = (await client.query(MEMBERSHIP_FP)).rows[0];
  const u = (await client.query(USER_FP)).rows[0];
  const counts = (await client.query(`
    SELECT (SELECT count(*) FROM "UserDepartmentPlacement")::int AS placements,
           (SELECT count(*) FROM "DepartmentAccessGrant" WHERE source = 'MANUAL')::int AS manual_grants,
           (SELECT count(*) FROM "DepartmentAccessGrant" WHERE source = 'LEGACY_UNVERIFIED')::int AS legacy_grants,
           (SELECT count(*) FROM "DepartmentAccessGrant" WHERE source NOT IN ('MANUAL','LEGACY_UNVERIFIED'))::int AS other_grants,
           (SELECT count(*) FROM "DepartmentAccessSuppression")::int AS suppressions,
           (SELECT count(*) FROM "MembershipAuditEvent" WHERE action = 'MIGRATED')::int AS migrated_events,
           (SELECT count(*) FROM "MembershipAuditEvent" WHERE action <> 'MIGRATED')::int AS post_migration_events,
           (SELECT count(*) FROM pg_trigger WHERE tgname LIKE '%v2_writer_guard' OR tgname = 'MembershipAuditEvent_append_only')::int AS guard_triggers`)).rows[0];
  out.verificationRecord = rec ?? null;
  out.live = { membershipFingerprint: m.membership_fingerprint, membershipRows: Number(m.n), userDepartmentFingerprint: u.user_department_fingerprint, userRows: Number(u.n) };
  out.counts = counts;
  const problems = [];
  if (!rec) problems.push("verification record mv2_preflight_fingerprint missing");
  else {
    if (rec.after.verified !== true) problems.push("verification record not marked verified");
    if (rec.after.membershipFingerprint !== out.live.membershipFingerprint) problems.push("membership fingerprint changed since the migration");
    if (rec.after.userDepartmentFingerprint !== out.live.userDepartmentFingerprint) problems.push("User.departmentId fingerprint changed since the migration");
    if (counts.placements !== Number(rec.before.expectedPlacements)) problems.push("placement count differs from expectation");
    if (counts.manual_grants !== Number(rec.before.expectedManualGrants)) problems.push("manual grant count differs from expectation");
    if (counts.legacy_grants !== Number(rec.before.expectedLegacyGrants)) problems.push("legacy grant count differs from expectation");
    const expectedMigrated = Number(rec.before.expectedPlacements) + Number(rec.before.expectedManualGrants) + Number(rec.before.expectedLegacyGrants) + 1;
    if (counts.migrated_events !== expectedMigrated) problems.push(`MIGRATED events ${counts.migrated_events} != ${expectedMigrated} (placements + grants + 1 verification record)`);
  }
  if (counts.guard_triggers !== 8) problems.push(`expected 8 guard triggers, found ${counts.guard_triggers}`);
  if (counts.post_migration_events !== 0 || counts.other_grants !== 0 || counts.suppressions !== 0) problems.push("membership mutations already happened after the migration (fingerprint comparison no longer pristine)");
  out.problems = problems;
  return problems.length === 0;
}

(async () => {
  const client = new Client({ connectionString: url, application_name: "mv2-preflight-readonly" });
  await client.connect();
  const out = { mode: POST ? "post-migration" : "preflight", capturedAt: new Date().toISOString(), server: null, readOnlyVerified: false };
  let ok = false;
  try {
    await client.query("SET SESSION default_transaction_read_only = on");
    await client.query("BEGIN TRANSACTION READ ONLY ISOLATION LEVEL REPEATABLE READ");
    out.readOnlyVerified = (await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only === "on";
    if (!out.readOnlyVerified) throw new Error("transaction is not read-only — aborting");
    out.server = (await client.query("SELECT current_database() AS db, version() AS version, now() AS server_time")).rows[0];
    if (POST) {
      ok = await postMigration(client, out);
    } else {
      out.checks = {};
      out.blockingFailures = [];
      for (const [name, blocking, sql] of PREFLIGHT) {
        const r = await client.query(sql);
        out.checks[name] = { blocking, rowCount: r.rowCount, rows: r.rows };
        if (blocking && r.rowCount > 0) out.blockingFailures.push(name);
      }
      ok = out.blockingFailures.length === 0;
    }
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(ok ? 0 : 2);
})().catch((e) => {
  console.error("membership-v2-preflight error:", e.message);
  process.exit(1);
});
