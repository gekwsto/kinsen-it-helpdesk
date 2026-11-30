-- Durable, resumable SQLGeneral "Synchronize Users" jobs (additive only).
-- * OrganizationSyncRun: job ownership token, heartbeat, and the stored plan
--   (all NULL for every existing / Entra run).
-- * OrganizationSyncLock.expiresAt: per-owner lease so an abandoned short
--   lock expires quickly instead of blocking Entra sync for 30 minutes.
--   NULL for the existing row -> legacy lockedAt + 30 min rule applies.
-- * At most ONE running SQLGENERAL_USER_SYNC job (database-enforced).

ALTER TABLE "OrganizationSyncRun" ADD COLUMN "claimToken" TEXT;
ALTER TABLE "OrganizationSyncRun" ADD COLUMN "heartbeatAt" TIMESTAMP(3);
ALTER TABLE "OrganizationSyncRun" ADD COLUMN "plan" JSONB;

ALTER TABLE "OrganizationSyncLock" ADD COLUMN "expiresAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "OrganizationSyncRun_one_running_sqlgeneral_user_sync"
  ON "OrganizationSyncRun" ("type")
  WHERE "type" = 'SQLGENERAL_USER_SYNC' AND "status" = 'RUNNING';
