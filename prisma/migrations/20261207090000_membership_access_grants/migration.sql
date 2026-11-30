-- Membership v2: Organizational Placement separated from source-owned
-- Department Access Grants. DepartmentMembership keeps its exact shape and
-- becomes the EFFECTIVE membership, written only by
-- lib/services/membership/membership-service.ts.
--
-- The whole migration is ONE statement (a single DO block), which PostgreSQL
-- executes atomically as one transaction: any failure — a precheck, a lock
-- timeout, a deadlock, a verification mismatch — rolls back everything and
-- is reported with its own reason. (No explicit BEGIN/COMMIT on purpose: an
-- error inside an explicit transaction block would leave the session aborted
-- and hide the reason behind "current transaction is aborted".)
--
-- Order (all inside the transaction, nothing released before COMMIT):
--   (0) bounded lock wait (lock_timeout 10s), then LOCK "DepartmentMembership"
--       and "User" IN SHARE ROW EXCLUSIVE MODE — reads continue, every
--       membership / User write waits (or the migration times out). Lock
--       order matches the legacy writers (membership rows first, then User).
--   (1) prechecks — ABORT on any state that cannot be preserved exactly;
--   (2) fingerprints + expected backfill counts, under the lock;
--   (3) additive DDL; (4) 1:1 backfill from ACTIVE rows (inactive rows are
--       never reactivated); (5) MIGRATED audit events;
--   (6) verification — every row equals the derived model, counts equal the
--       expectation, both fingerprints unchanged — then the verification
--       record (MIGRATED, id 'mv2_preflight_fingerprint');
--   (7) writer-guard triggers, installed BEFORE the locks are released at
--       the end of the statement: legacy writers that were queued behind the lock are rejected
--       the moment they proceed. No write can land between verification and
--       guard activation.

DO $mv2$
DECLARE
  n bigint;
  fp_membership_before text;
  rows_membership_before bigint;
  fp_user_before text;
  rows_user_before bigint;
  fp_membership_after text;
  rows_membership_after bigint;
  fp_user_after text;
  rows_user_after bigint;
  exp_placements bigint;
  exp_manual bigint;
  exp_legacy bigint;
  exp_inactive bigint;
  got_placements bigint;
  got_manual bigint;
  got_legacy bigint;
  got_migrated bigint;
BEGIN
  -- ─── (0) Locks first ────────────────────────────────────────────────────
  PERFORM set_config('lock_timeout', '10s', true);
  LOCK TABLE "DepartmentMembership", "User" IN SHARE ROW EXCLUSIVE MODE;

  -- ─── (1) Prechecks (under the lock) ─────────────────────────────────────
  SELECT count(*) INTO n FROM (
    SELECT "userId" FROM "DepartmentMembership" WHERE "isPrimary" AND "isActive" GROUP BY "userId" HAVING count(*) > 1
  ) x;
  IF n > 0 THEN
    RAISE EXCEPTION 'membership v2 migration aborted: % user(s) have more than one ACTIVE primary DepartmentMembership. A single placement cannot preserve that; resolve it explicitly first (this migration never picks one).', n;
  END IF;

  SELECT count(*) INTO n FROM "DepartmentMembership"
   WHERE ("primaryLockedById" IS NOT NULL OR "primaryLockedAt" IS NOT NULL) AND NOT ("isPrimary" AND "isActive");
  IF n > 0 THEN
    RAISE EXCEPTION 'membership v2 migration aborted: % primary lock(s) sit on a row that is not the user''s active primary and cannot be preserved on a placement.', n;
  END IF;

  -- ─── (2) Fingerprints + expected counts (under the lock) ───────────────
  SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.id)), count(*)
    INTO fp_membership_before, rows_membership_before
    FROM (SELECT id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive",
                 "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt" FROM "DepartmentMembership") t;
  SELECT md5(string_agg(id || ':' || coalesce("departmentId", '-'), '|' ORDER BY id)), count(*)
    INTO fp_user_before, rows_user_before FROM "User";
  SELECT count(*) INTO exp_placements FROM "DepartmentMembership" WHERE "isPrimary" AND "isActive";
  SELECT count(*) INTO exp_manual FROM "DepartmentMembership" WHERE "isActive" AND "source" = 'MANUAL';
  SELECT count(*) INTO exp_legacy FROM "DepartmentMembership" WHERE "isActive" AND "source" <> 'MANUAL' AND NOT "isPrimary";
  SELECT count(*) INTO exp_inactive FROM "DepartmentMembership" WHERE NOT "isActive";

  -- ─── (3) DDL ────────────────────────────────────────────────────────────
  -- CreateEnum
  CREATE TYPE "AccessGrantSource" AS ENUM ('MANUAL', 'MICROSOFT_MAPPING', 'SQLGENERAL_HR', 'LEGACY_UNVERIFIED');

  -- CreateEnum
  CREATE TYPE "PlacementSource" AS ENUM ('MANUAL', 'SQLGENERAL', 'MICROSOFT', 'LEGACY');

  -- CreateEnum
  CREATE TYPE "MembershipSyncSource" AS ENUM ('MICROSOFT', 'SQLGENERAL');

  -- CreateEnum
  CREATE TYPE "MembershipAuditAction" AS ENUM ('GRANT_CREATED', 'GRANT_UPDATED', 'GRANT_REMOVED', 'PLACEMENT_SET', 'PLACEMENT_CLEARED', 'PLACEMENT_LOCKED', 'PLACEMENT_UNLOCKED', 'SUPPRESSION_CREATED', 'SUPPRESSION_REMOVED', 'EFFECTIVE_CHANGED', 'MIGRATED');

  -- CreateEnum
  CREATE TYPE "MembershipActorType" AS ENUM ('ADMIN', 'MICROSOFT_LOGIN', 'MICROSOFT_DIRECTORY_SYNC', 'SQLGENERAL_WORKER', 'MIGRATION', 'SYSTEM');

  -- CreateTable
  CREATE TABLE "UserDepartmentPlacement" (
      "userId" TEXT NOT NULL,
      "departmentId" TEXT NOT NULL,
      "source" "PlacementSource" NOT NULL,
      "sourceDetail" "MembershipSource",
      "role" "DepartmentRole" NOT NULL,
      "customRoleId" TEXT,
      "placedById" TEXT,
      "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lockedById" TEXT,
      "lockedAt" TIMESTAMP(3),
      "updatedAt" TIMESTAMP(3) NOT NULL,

      CONSTRAINT "UserDepartmentPlacement_pkey" PRIMARY KEY ("userId")
  );

  -- CreateTable
  CREATE TABLE "DepartmentAccessGrant" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "departmentId" TEXT NOT NULL,
      "source" "AccessGrantSource" NOT NULL,
      "role" "DepartmentRole" NOT NULL,
      "customRoleId" TEXT,
      "sourceDetail" "MembershipSource",
      "sourceRef" TEXT,
      "grantedById" TEXT,
      "reason" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,

      CONSTRAINT "DepartmentAccessGrant_pkey" PRIMARY KEY ("id")
  );

  -- CreateTable
  CREATE TABLE "DepartmentAccessSuppression" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "departmentId" TEXT NOT NULL,
      "createdById" TEXT NOT NULL,
      "reason" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT "DepartmentAccessSuppression_pkey" PRIMARY KEY ("id")
  );

  -- CreateTable
  CREATE TABLE "MembershipSyncWatermark" (
      "userId" TEXT NOT NULL,
      "source" "MembershipSyncSource" NOT NULL,
      "lastObservedAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL,

      CONSTRAINT "MembershipSyncWatermark_pkey" PRIMARY KEY ("userId","source")
  );

  -- CreateTable
  CREATE TABLE "MembershipAuditEvent" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "userEmail" TEXT NOT NULL,
      "departmentId" TEXT,
      "departmentName" TEXT,
      "action" "MembershipAuditAction" NOT NULL,
      "actorType" "MembershipActorType" NOT NULL,
      "actorUserId" TEXT,
      "source" TEXT,
      "correlationId" TEXT,
      "reason" TEXT NOT NULL,
      "before" JSONB,
      "after" JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT "MembershipAuditEvent_pkey" PRIMARY KEY ("id")
  );

  -- CreateIndex
  CREATE INDEX "UserDepartmentPlacement_departmentId_idx" ON "UserDepartmentPlacement"("departmentId");

  -- CreateIndex
  CREATE INDEX "UserDepartmentPlacement_customRoleId_idx" ON "UserDepartmentPlacement"("customRoleId");

  -- CreateIndex
  CREATE INDEX "DepartmentAccessGrant_departmentId_idx" ON "DepartmentAccessGrant"("departmentId");

  -- CreateIndex
  CREATE INDEX "DepartmentAccessGrant_customRoleId_idx" ON "DepartmentAccessGrant"("customRoleId");

  -- CreateIndex
  CREATE UNIQUE INDEX "DepartmentAccessGrant_userId_departmentId_source_key" ON "DepartmentAccessGrant"("userId", "departmentId", "source");

  -- CreateIndex
  CREATE INDEX "DepartmentAccessSuppression_departmentId_idx" ON "DepartmentAccessSuppression"("departmentId");

  -- CreateIndex
  CREATE UNIQUE INDEX "DepartmentAccessSuppression_userId_departmentId_key" ON "DepartmentAccessSuppression"("userId", "departmentId");

  -- CreateIndex
  CREATE INDEX "MembershipAuditEvent_userId_createdAt_idx" ON "MembershipAuditEvent"("userId", "createdAt");

  -- CreateIndex
  CREATE INDEX "MembershipAuditEvent_departmentId_createdAt_idx" ON "MembershipAuditEvent"("departmentId", "createdAt");

  -- CreateIndex
  CREATE INDEX "MembershipAuditEvent_correlationId_idx" ON "MembershipAuditEvent"("correlationId");

  -- AddForeignKey
  ALTER TABLE "UserDepartmentPlacement" ADD CONSTRAINT "UserDepartmentPlacement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "UserDepartmentPlacement" ADD CONSTRAINT "UserDepartmentPlacement_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "UserDepartmentPlacement" ADD CONSTRAINT "UserDepartmentPlacement_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "CustomRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "DepartmentAccessGrant" ADD CONSTRAINT "DepartmentAccessGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "DepartmentAccessGrant" ADD CONSTRAINT "DepartmentAccessGrant_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "DepartmentAccessGrant" ADD CONSTRAINT "DepartmentAccessGrant_customRoleId_fkey" FOREIGN KEY ("customRoleId") REFERENCES "CustomRole"("id") ON DELETE SET NULL ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "DepartmentAccessSuppression" ADD CONSTRAINT "DepartmentAccessSuppression_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "DepartmentAccessSuppression" ADD CONSTRAINT "DepartmentAccessSuppression_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- AddForeignKey
  ALTER TABLE "MembershipSyncWatermark" ADD CONSTRAINT "MembershipSyncWatermark_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

  -- ─── (4) Backfill (1:1, ACTIVE rows only, no inference) ─────────────────
  -- Active primary row -> the user's placement (role, custom role and lock copied).
  INSERT INTO "UserDepartmentPlacement" ("userId", "departmentId", "source", "sourceDetail", "role", "customRoleId", "placedById", "placedAt", "lockedById", "lockedAt", "updatedAt")
  SELECT m."userId", m."departmentId",
         (CASE m."source"::text
            WHEN 'MANUAL' THEN 'MANUAL'
            WHEN 'SQLGENERAL_DEPARTMENT' THEN 'SQLGENERAL'
            WHEN 'MICROSOFT_DEPARTMENT' THEN 'MICROSOFT'
            ELSE 'LEGACY' END)::"PlacementSource",
         CASE WHEN m."source"::text IN ('MANUAL', 'SQLGENERAL_DEPARTMENT', 'MICROSOFT_DEPARTMENT') THEN NULL ELSE m."source" END,
         m."role", m."customRoleId", NULL, m."createdAt", m."primaryLockedById", m."primaryLockedAt", CURRENT_TIMESTAMP
    FROM "DepartmentMembership" m
   WHERE m."isPrimary" AND m."isActive";

  -- Active MANUAL row (primary or not) -> MANUAL grant: the recorded MANUAL source is the provenance.
  INSERT INTO "DepartmentAccessGrant" ("id", "userId", "departmentId", "source", "role", "customRoleId", "sourceDetail", "reason", "createdAt", "updatedAt")
  SELECT 'mv2m_' || m."id", m."userId", m."departmentId", 'MANUAL', m."role", m."customRoleId", NULL, 'migration_backfill', m."createdAt", CURRENT_TIMESTAMP
    FROM "DepartmentMembership" m
   WHERE m."isActive" AND m."source" = 'MANUAL';

  -- Active automatic NON-primary row -> LEGACY_UNVERIFIED (provenance cannot be established: a mapping grant,
  -- an admin-kept former primary and a SQLGeneral HR grant are indistinguishable). Only an admin converts or removes it.
  INSERT INTO "DepartmentAccessGrant" ("id", "userId", "departmentId", "source", "role", "customRoleId", "sourceDetail", "reason", "createdAt", "updatedAt")
  SELECT 'mv2l_' || m."id", m."userId", m."departmentId", 'LEGACY_UNVERIFIED', m."role", m."customRoleId", m."source", 'migration_backfill', m."createdAt", CURRENT_TIMESTAMP
    FROM "DepartmentMembership" m
   WHERE m."isActive" AND m."source" <> 'MANUAL' AND NOT m."isPrimary";

  -- ─── (5) Audit: one MIGRATED event per created placement / grant ────────
  INSERT INTO "MembershipAuditEvent" ("id", "userId", "userEmail", "departmentId", "departmentName", "action", "actorType", "source", "correlationId", "reason", "after", "createdAt")
  SELECT 'mv2ap_' || p."userId", p."userId", u."email", p."departmentId", d."name", 'MIGRATED', 'MIGRATION', 'PLACEMENT:' || p."source"::text,
         '20261207090000_membership_access_grants', 'migration_backfill',
         jsonb_build_object('departmentId', p."departmentId", 'source', p."source", 'sourceDetail', p."sourceDetail", 'role', p."role", 'customRoleId', p."customRoleId", 'locked', p."lockedById" IS NOT NULL),
         CURRENT_TIMESTAMP
    FROM "UserDepartmentPlacement" p JOIN "User" u ON u."id" = p."userId" JOIN "Department" d ON d."id" = p."departmentId";

  INSERT INTO "MembershipAuditEvent" ("id", "userId", "userEmail", "departmentId", "departmentName", "action", "actorType", "source", "correlationId", "reason", "after", "createdAt")
  SELECT 'mv2ag_' || g."id", g."userId", u."email", g."departmentId", d."name", 'MIGRATED', 'MIGRATION', 'GRANT:' || g."source"::text,
         '20261207090000_membership_access_grants', 'migration_backfill',
         jsonb_build_object('source', g."source", 'sourceDetail', g."sourceDetail", 'role', g."role", 'customRoleId', g."customRoleId"),
         CURRENT_TIMESTAMP
    FROM "DepartmentAccessGrant" g JOIN "User" u ON u."id" = g."userId" JOIN "Department" d ON d."id" = g."departmentId";

  -- ─── (6) Verification (still under the lock) ────────────────────────────
  -- (No MICROSOFT_MAPPING / SQLGENERAL_HR grants exist yet, and a LEGACY grant
  -- never shares a department with the placement here, so the precedence
  -- reduces to MANUAL -> LEGACY -> placement, i.e. MANUAL, else whichever one
  -- exists.) Inactive rows: only "still inactive" is checked.
  SELECT count(*) INTO n
    FROM "DepartmentMembership" m
    LEFT JOIN "UserDepartmentPlacement" p ON p."userId" = m."userId" AND p."departmentId" = m."departmentId"
    LEFT JOIN "DepartmentAccessGrant" gm ON gm."userId" = m."userId" AND gm."departmentId" = m."departmentId" AND gm."source" = 'MANUAL'
    LEFT JOIN "DepartmentAccessGrant" gl ON gl."userId" = m."userId" AND gl."departmentId" = m."departmentId" AND gl."source" = 'LEGACY_UNVERIFIED'
   WHERE m."isActive" <> (gm."id" IS NOT NULL OR gl."id" IS NOT NULL OR p."userId" IS NOT NULL)
      OR (m."isActive" AND (
            m."role" IS DISTINCT FROM COALESCE(gm."role", gl."role", p."role")
         OR m."customRoleId" IS DISTINCT FROM (CASE WHEN gm."id" IS NOT NULL THEN gm."customRoleId" WHEN gl."id" IS NOT NULL THEN gl."customRoleId" ELSE p."customRoleId" END)
         OR m."isPrimary" IS DISTINCT FROM (p."userId" IS NOT NULL)
         OR m."source" IS DISTINCT FROM (CASE
              WHEN gm."id" IS NOT NULL THEN 'MANUAL'::"MembershipSource"
              WHEN gl."id" IS NOT NULL THEN gl."sourceDetail"
              ELSE (CASE p."source"::text
                   WHEN 'MANUAL' THEN 'MANUAL' WHEN 'SQLGENERAL' THEN 'SQLGENERAL_DEPARTMENT' WHEN 'MICROSOFT' THEN 'MICROSOFT_DEPARTMENT'
                   ELSE p."sourceDetail"::text END)::"MembershipSource" END)
         OR m."primaryLockedById" IS DISTINCT FROM p."lockedById"
         OR m."primaryLockedAt" IS DISTINCT FROM p."lockedAt"));
  IF n > 0 THEN
    RAISE EXCEPTION 'membership v2 migration aborted: % DepartmentMembership row(s) would not be preserved exactly by the derived model.', n;
  END IF;

  SELECT count(*) INTO got_placements FROM "UserDepartmentPlacement";
  SELECT count(*) INTO got_manual FROM "DepartmentAccessGrant" WHERE "source" = 'MANUAL';
  SELECT count(*) INTO got_legacy FROM "DepartmentAccessGrant" WHERE "source" = 'LEGACY_UNVERIFIED';
  SELECT count(*) INTO got_migrated FROM "MembershipAuditEvent" WHERE "action" = 'MIGRATED';
  IF got_placements <> exp_placements OR got_manual <> exp_manual OR got_legacy <> exp_legacy
     OR got_migrated <> exp_placements + exp_manual + exp_legacy THEN
    RAISE EXCEPTION 'membership v2 migration aborted: backfill counts differ from expectation (placements %/%, manual %/%, legacy %/%, audit %/%).',
      got_placements, exp_placements, got_manual, exp_manual, got_legacy, exp_legacy, got_migrated, exp_placements + exp_manual + exp_legacy;
  END IF;

  SELECT md5(string_agg(row_to_json(t)::text, '|' ORDER BY t.id)), count(*)
    INTO fp_membership_after, rows_membership_after
    FROM (SELECT id, "userId", "departmentId", role, "customRoleId", source, "isPrimary", "isActive",
                 "primaryLockedById", "primaryLockedAt", "createdAt", "updatedAt" FROM "DepartmentMembership") t;
  SELECT md5(string_agg(id || ':' || coalesce("departmentId", '-'), '|' ORDER BY id)), count(*)
    INTO fp_user_after, rows_user_after FROM "User";
  IF fp_membership_after IS DISTINCT FROM fp_membership_before OR fp_user_after IS DISTINCT FROM fp_user_before
     OR rows_membership_after <> rows_membership_before OR rows_user_after <> rows_user_before THEN
    RAISE EXCEPTION 'membership v2 migration aborted: DepartmentMembership / User.departmentId changed during the migration (fingerprint mismatch).';
  END IF;

  -- Verification record — the fingerprints the operator compares right after
  -- the migration (before promoting the new deployment).
  INSERT INTO "MembershipAuditEvent" ("id", "userId", "userEmail", "departmentId", "departmentName", "action", "actorType", "source", "correlationId", "reason", "before", "after", "createdAt")
  VALUES (
    'mv2_preflight_fingerprint', 'system', 'system', NULL, NULL, 'MIGRATED', 'MIGRATION', 'VERIFICATION',
    '20261207090000_membership_access_grants', 'migration_fingerprint',
    jsonb_build_object(
      'membershipFingerprint', fp_membership_before, 'membershipRows', rows_membership_before,
      'userDepartmentFingerprint', fp_user_before, 'userRows', rows_user_before,
      'expectedPlacements', exp_placements, 'expectedManualGrants', exp_manual,
      'expectedLegacyGrants', exp_legacy, 'inactiveRowsUntouched', exp_inactive),
    jsonb_build_object(
      'membershipFingerprint', fp_membership_after, 'membershipRows', rows_membership_after,
      'userDepartmentFingerprint', fp_user_after, 'userRows', rows_user_after,
      'placements', got_placements, 'manualGrants', got_manual, 'legacyGrants', got_legacy,
      'migratedEventsIncludingThisRecord', got_migrated + 1, 'verified', true),
    CURRENT_TIMESTAMP);

  -- ─── (7) Writer guard — installed while the locks are still held ────────
  -- Every INSERT/UPDATE of a membership row, a placement / grant / suppression
  -- / watermark row, or User."departmentId" must run inside the membership
  -- service's transaction (which sets app.membership_writer = 'v2' locally).
  -- Foreign-key actions (e.g. ON DELETE SET NULL) run nested inside RI
  -- triggers and are allowed. DELETEs are not guarded (only FK cascades
  -- delete these rows). The audit table is append-only.
  CREATE FUNCTION "membership_v2_writer_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('app.membership_writer', true), '') <> 'v2' THEN
    RAISE EXCEPTION 'membership_v2_writer_guard: % on % must go through the membership service', TG_OP, TG_TABLE_NAME
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;

  CREATE TRIGGER "DepartmentMembership_v2_writer_guard" BEFORE INSERT OR UPDATE ON "DepartmentMembership"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();
  CREATE TRIGGER "UserDepartmentPlacement_v2_writer_guard" BEFORE INSERT OR UPDATE ON "UserDepartmentPlacement"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();
  CREATE TRIGGER "DepartmentAccessGrant_v2_writer_guard" BEFORE INSERT OR UPDATE ON "DepartmentAccessGrant"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();
  CREATE TRIGGER "DepartmentAccessSuppression_v2_writer_guard" BEFORE INSERT OR UPDATE ON "DepartmentAccessSuppression"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();
  CREATE TRIGGER "MembershipSyncWatermark_v2_writer_guard" BEFORE INSERT OR UPDATE ON "MembershipSyncWatermark"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();
  CREATE TRIGGER "User_departmentId_v2_writer_guard" BEFORE UPDATE OF "departmentId" ON "User"
    FOR EACH ROW WHEN (OLD."departmentId" IS DISTINCT FROM NEW."departmentId") EXECUTE FUNCTION "membership_v2_writer_guard"();

  -- Audit trail: inserted only by the membership service (same transaction as
  -- the change it records), never updated or deleted.
  CREATE TRIGGER "MembershipAuditEvent_v2_writer_guard" BEFORE INSERT ON "MembershipAuditEvent"
    FOR EACH ROW EXECUTE FUNCTION "membership_v2_writer_guard"();

  CREATE FUNCTION "membership_audit_append_only"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'MembershipAuditEvent is append-only (% rejected)', TG_OP USING ERRCODE = 'P0001';
END $$;

  CREATE TRIGGER "MembershipAuditEvent_append_only" BEFORE UPDATE OR DELETE ON "MembershipAuditEvent"
    FOR EACH ROW EXECUTE FUNCTION "membership_audit_append_only"();
END
$mv2$;
