-- SQLGeneral "Synchronize Users" run history (additive only).
-- * New OrganizationSyncType value for the run row.
-- * Nullable OrganizationSyncRun.summary (per-category counts, the run's
--   user ids, skipped/conflict/failed details). Existing runs keep NULL;
--   no existing row or value changes.

ALTER TYPE "OrganizationSyncType" ADD VALUE IF NOT EXISTS 'SQLGENERAL_USER_SYNC';

ALTER TABLE "OrganizationSyncRun" ADD COLUMN "summary" JSONB;
