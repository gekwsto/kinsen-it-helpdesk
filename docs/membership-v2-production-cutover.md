# Membership v2 — production cutover runbook

Migration: `prisma/migrations/20261207090000_membership_access_grants`
Verification tool: `scripts/membership-v2-preflight.cjs` (strictly read-only)

## What the migration does

The migration is a single atomic statement (one `DO` block = one transaction):

1. Waits at most **10 s** (`lock_timeout`), then locks `DepartmentMembership` and `User`
   `IN SHARE ROW EXCLUSIVE MODE` — reads continue, every membership / `User` write waits.
   Lock order matches the legacy writers (memberships first, then `User`).
2. Prechecks under the lock (aborts on two active primaries for a user, or a lock on a
   non-primary row).
3. Captures both fingerprints and the expected backfill counts under the lock.
4. Creates the v2 tables and backfills 1:1 from **active** rows only (inactive rows are
   never reactivated).
5. Verifies every row, every count and both fingerprints, then writes the verification
   record (`MembershipAuditEvent` id `mv2_preflight_fingerprint`).
6. Installs the writer-guard triggers **before** the locks are released. Legacy writers
   queued behind the lock are rejected when they proceed; old deployments/workers can no
   longer write memberships or `User.departmentId`.

Any failure (precheck, lock timeout, deadlock, verification) rolls back everything and
reports its own reason. Nothing partial is ever left behind.

## Prerequisites

| Item | Notes |
|---|---|
| `PROD_DIRECT_URL` | **Direct** (non-pooled) PostgreSQL connection with DDL rights — not a transaction-mode pooler (e.g. pgbouncer). Used only for `prisma migrate deploy`. |
| `PROD_READONLY_URL` | A SELECT-only role, used by the preflight / post-migration tool. |
| Tools | Node + this repo (`npm ci`), Vercel CLI, `pg_dump` / `pg_restore` matching the server major version. |
| New build | The release commit built and ready, **not** yet promoted. |

## 1. Backup verification (before the window)

1. In the database provider console: confirm automated backups / point-in-time recovery
   are enabled and note the latest restorable timestamp.
2. Take and verify a manual logical backup:

   ```bash
   STAMP=$(date +%Y%m%d-%H%M)
   pg_dump --format=custom --no-owner --no-privileges "$PROD_DIRECT_URL" -f kinsen-pre-mv2-$STAMP.dump
   pg_restore --list kinsen-pre-mv2-$STAMP.dump | grep -c 'TABLE DATA'    # > 0
   pg_restore --list kinsen-pre-mv2-$STAMP.dump | grep -E 'TABLE DATA public "(DepartmentMembership|User)"'
   ```

3. Record the dump file name, size and the PITR timestamp in the change ticket.

## 2. Preflight (read-only)

```bash
PREFLIGHT_DATABASE_URL="$PROD_READONLY_URL" node scripts/membership-v2-preflight.cjs > mv2-preflight.json
echo $?   # must be 0
```

Exit `0` = blocking checks 1–5 empty. Exit `2` = see `blockingFailures`; resolve explicitly
(the migration never picks a primary for you) and rerun. Keep `mv2-preflight.json`
(expected counts, `User.departmentId` discrepancies, fingerprints) with the ticket.

## 3. Build the new deployment without promoting it

```bash
vercel deploy --prod --skip-domain      # note the deployment URL
```

## 4. Pause membership writers (SQLGeneral, directory sync)

1. Vercel → Project → Settings → **Cron Jobs → Disable** (pauses the SQLGeneral user-sync
   worker and the other scheduled jobs immediately, no redeploy).
2. Ask admins not to run **Synchronize Users** / **Sync organization** or edit memberships
   during the window.
3. Microsoft logins cannot be paused; they are fenced by the migration's lock + guard.

## 5. Migrate (direct connection)

```bash
DATABASE_URL="$PROD_DIRECT_URL" npx prisma migrate deploy
```

* Lock timeout (`canceling statement due to lock timeout`): a long writer was active.
  Nothing was applied. Run `prisma migrate resolve --rolled-back` (below) and retry.
* Precheck / verification failure: nothing was applied. Fix the reported data explicitly,
  then resolve and retry:

  ```bash
  DATABASE_URL="$PROD_DIRECT_URL" npx prisma migrate resolve --rolled-back 20261207090000_membership_access_grants
  ```

## 6. Post-migration verification — BEFORE promoting

```bash
PREFLIGHT_DATABASE_URL="$PROD_READONLY_URL" node scripts/membership-v2-preflight.cjs --post-migration > mv2-post.json
echo $?   # must be 0
```

Checks: the verification record exists and is `verified`; the live `DepartmentMembership`
and `User.departmentId` fingerprints equal the ones captured under the migration's lock;
placement / manual / legacy counts equal the expectation; `MIGRATED` events =
placements + grants + 1; all 8 guard triggers exist; no membership mutation has happened
since. Also compare `mv2-post.json → verificationRecord.before` with the fingerprints in
`mv2-preflight.json` (they differ only if memberships changed between preflight and the
migration — the record captured under the lock is authoritative).

**If this fails, do not promote.** Old instances are fenced (they cannot write
memberships). Investigate immediately; the documented last resort is restoring the
pre-migration backup / PITR timestamp from step 1 together with the old deployment.
Never drop the guard triggers to "unfence" old code.

## 7. Promote and resume

```bash
vercel promote <deployment-url>
```

Then Vercel → Settings → **Cron Jobs → Enable**.

## 8. Smoke tests (with test accounts)

1. **Microsoft login** of a test user: sign-in succeeds; Admin → Users → Edit User shows
   the placement ("Primary · …") and grants; `membership history` shows a `MICROSOFT_LOGIN`
   entry only if something changed.
2. **SQLGeneral**: wait for (or trigger) one worker run; the user-sync status updates; for a
   placed user, history shows `SQLGENERAL_WORKER` events only on real changes.
3. **Admin**: on a test user, Add Membership → Remove manual access → Block → Unblock;
   each persists immediately and appears in history with your name.
4. **Access**: a department member opens their workspace and a department page; an admin
   with a stale dialog gets the "memberships changed" warning instead of overwriting.
5. Rerun `--post-migration` is no longer expected to pass after smoke changes — that is
   correct; its job ended at step 6.

## 9. After the cutover

Restore the affected memberships manually in Edit User (each restore becomes a MANUAL
grant that no sync can remove or overwrite). Review any `Legacy — unverified` rows
(Confirm or Remove) at leisure.

## Window impact

From step 5 until old instances drain after step 7 (seconds to a few minutes): membership
and `User.departmentId` writes from old instances are rejected (no corruption). A Microsoft
sign-in that lands on an old instance fails and succeeds on retry; reads are unaffected.
