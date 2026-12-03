# Historical import 2026-12 — execution plan

Source: `ProjectList_ 03-12-2026 (11 01).xlsx`, 97 rows, sha256
`e86afd51bc9f9979dfbf11ca4de23906558c37110ade980055c2006c1fcd9253`.

## Approved batch: 90 Projects, each with one Historical Project Request

| Classification | Rows | Effect |
|---|---|---|
| READY | 90 rows | One Project and one Historical Project Request each |
| SKIPPED_EXISTING | 15, 89 | An existing Project / Request has the same title. Existing records are left unchanged. |
| SKIPPED_NO_OWNER | 48, 74, 75, 79, 85 | Project Owner is blank (the owner is mandatory) |

Skipped rows get no external id, no manifest entry and no records. The
importer validates both lists against the data: a listed row that doesn't
qualify, or a qualifying row that isn't listed, stops the run before
anything is written.

**Profile of the 90 rows** (from the production read-only dry run):

| Attribute | Count |
|---|---|
| Status: Delivered / In Progress / Not Started / On Hold | 45 / 38 / 4 / 3 |
| Without Implementation Workspace | **76** (Team "Erp" 41, "Infrastructure" 35); 14 with "Security" |
| Without Department Belongs to | **27** (Finance Directory 11, blank 6, IT 4, Logistics 3, HONDA MOTO 1, Technology & Business Transformation 1, Human Resources ambiguous 1) |
| Missing both | 26 (13 rows have both assigned) |
| Total Days blank → manual Expected Total Initial Days null | 1 (row 40) |
| Actual Total Days calculated (both actual dates present) | 42 |
| No Audience Department matched | 71 |
| No Responsible Person matched | 60 |

All 90 owners resolve to exactly one active user.

**Visibility.** Projects without a Workspace appear only in "All Workspaces"
views. Projects without Department Belongs to are visible only to:
- global users;
- their owners and audiences;
- members of their Workspace.

The legacy-department fallback never applies to them.

## Tools (each production phase needs explicit approval)

**Mac**
- `production-dry-run-package.sh` / `production-dry-run-server.sh`: read-only dry run (approved earlier).
- `generate-manifest.ts --approve-new --exclude-rows=…`: assigns the 90 ids in the manifest file.
- `check-manifest.ts`: offline check that the manifest covers exactly the approved batch.
- `production-import-package.sh`: builds the import package (runs `check-manifest.ts`; requires the committed manifest).

**Ubuntu**
- `production-import-server.sh`: PLAN (default, read-only) or EXECUTE (requires the fingerprint).
- Inside the package, the importer bundle (`project-list-import.cjs`): gates, per-row atomic import, verification.

**Importer exit codes**

| Code | Meaning |
|---|---|
| 0 | OK |
| 2 | Checks failed; nothing written |
| 3 | Verification problems |
| 4 | A row failed; earlier rows are committed (recovery below) |
| 5 | Another import holds the lock |

## Phase 1: release (normal deployment, maintenance window)

1. Review and commit the code. Deploy the application as usual.
2. Apply the migration with the existing ops procedure:
   ```bash
   cd /opt/docker/apps/kinsen-helpdesk
   docker compose --profile ops run --rm kinsen-helpdesk-ops npx prisma migrate deploy
   ```
   `20261211090000_historical_import_optional_assignments` is additive,
   changes no data and can be re-run safely:
   - `ProjectRequest.departmentId` drops NOT NULL; `CHECK (source = 'HISTORICAL_IMPORT' OR "departmentId" IS NOT NULL)` is added;
   - the deferred workspace trigger allows zero Workspaces only for Projects of a HISTORICAL_IMPORT request.

   Every existing row satisfies the CHECK. Until the import runs, rollback is
   possible: restore the previous trigger function, drop the CHECK, then
   `SET NOT NULL`.
3. Optionally, re-run the read-only dry run
   (`docs/historical-import-production-dry-run.md`).

## Phase 2: manifest (Mac, repository)

```bash
cd /Users/pavloschatzisavvas/Documents/pythonProjects/kinsen-it-helpdesk
node --import tsx scripts/historical-import/generate-manifest.ts \
  --source="$HOME/Downloads/ProjectList_ 03-12-2026 (11 01).xlsx" \
  --manifest=scripts/historical-import/manifests/project-list-2026-11-23.json \
  --approve-new --exclude-rows=15,48,74,75,79,85,89
node --import tsx scripts/historical-import/check-manifest.ts \
  --source="$HOME/Downloads/ProjectList_ 03-12-2026 (11 01).xlsx" \
  --manifest=scripts/historical-import/manifests/project-list-2026-11-23.json \
  --skip-existing-rows=15,89 --skip-no-owner-rows=48,74,75,79,85 --expected-count=90
git diff --stat scripts/historical-import/manifests/   # only 90 appended entries
```

Expected (rehearsed on a copy):
- `90 newly assigned, 0 require explicit review`;
- `MANIFEST CHECK PASSED: 90 batch rows …`.

Review the diff, then commit the manifest. The package script refuses an
uncommitted manifest.

## Phase 3: package and transfer (Mac)

```bash
bash scripts/historical-import/production-import-package.sh \
  "$HOME/Downloads/ProjectList_ 03-12-2026 (11 01).xlsx" \
  e86afd51bc9f9979dfbf11ca4de23906558c37110ade980055c2006c1fcd9253 \
  "$HOME/kinsen-hi-import-20261203-v2" \
  --skip-existing-rows=15,89 --skip-no-owner-rows=48,74,75,79,85 --expected-count=90
scp -p "$HOME/kinsen-hi-import-20261203-v2.tgz" <user>@<server>:~/
```

Write down the printed `Archive sha256`.

**Source provenance (enforced by the package script):**
- The importer bundle is built from a `git archive` export of `HEAD`.
- Packaging is refused if any of these is modified, staged or untracked
  relative to `HEAD`:
  - any repository source esbuild bundles (the full transitive set, from its
    metafile);
  - the package and server scripts;
  - `check-manifest.ts`;
  - `tsconfig.json`, `package.json` or `package-lock.json`.
- The working-tree build must be byte-identical to the HEAD build.
- The package records the commit (`in/source-commit.txt`) and every bundled
  source's git blob (`in/bundle-sources.txt`), both covered by `SHA256SUMS`.
  The server prints the commit at step 1.
- The earlier package `kinsen-hi-import-20261203(.tgz)` is superseded
  (plan fingerprint `a3dd6973…`) and must not be used.

## Phase 4: verify and extract (Ubuntu)

```bash
bash -c 'set -euo pipefail; umask 077; cd ~
  echo "<ARCHIVE_SHA256>  kinsen-hi-import-20261203-v2.tgz" | sha256sum -c -
  [ ! -e kinsen-hi-import-20261203-v2 ] || { echo "ABORT: already extracted"; exit 1; }
  tar --no-same-owner --no-same-permissions -xzf kinsen-hi-import-20261203-v2.tgz
  [ "$(find kinsen-hi-import-20261203-v2 ! -user "$(id -u)" | wc -l)" -eq 0 ] || { echo "ABORT: ownership"; exit 1; }
  echo extracted'
```

## Phase 5: PLAN (Ubuntu, read-only, default mode)

```bash
cd ~/kinsen-hi-import-20261203-v2 && bash ./production-import-server.sh kinsen_helpdesk; echo "exit status: $?"
# sudo variant:
cd ~/kinsen-hi-import-20261203-v2 && DOCKER="sudo docker" bash ./production-import-server.sh kinsen_helpdesk; echo "exit status: $?"
```

The wrapper checks, in order, failing closed:
1. package integrity;
2. host tools and host lock;
3. running containers, local image only and network;
4. runtime inside the image;
5. that the deployed Prisma client contains this release;
6. database host and name.

The importer then checks:
- the migration, nullable column, CHECK constraint and trigger;
- that no non-historical Project lacks a department;
- the database advisory lock;
- the classification of every row.

Expected totals in `out/plan.json`:
- `READY 90`, `SKIPPED_EXISTING 2`, `SKIPPED_NO_OWNER 5`, `GATE_FAILURE 0`, `batch 90`;
- `withoutImplementationWorkspace 76`, `withoutDepartmentBelongsTo 27`, `expectedTotalInitialDaysBlank 1`.

It prints `PLAN FINGERPRINT: <64 hex>`. Retrieve the plan for review:

```bash
scp -p <user>@<server>:kinsen-hi-import-20261203-v2/out/plan.json "$HOME/kinsen-hi-dryrun-reports/plan-20261203.json"
```

**Approval = this fingerprint.** The plan fingerprint is the SHA-256 of:
- the workbook's SHA-256;
- the approved batch size and both skip lists;
- for every batch row, its Excel row number, external id and **payload
  fingerprint**.

The payload fingerprint is the existing service fingerprint
(`computeImportPayloadFingerprint`) of exactly what will be written:
- title;
- the resolved ids of the owner, Department Belongs to, Implementation
  Workspaces (or "explicitly none"), Audience Departments and Responsible
  People;
- the exact **status definition id AND the canonical status it maps to**;
- the four dates;
- the manual Expected Total Initial Days;
- metadata (null).

Actual Total Days is computed deterministically from the actual dates.

**What changes the fingerprint.** Any change that alters what would be
written:
- a different resolution of any name (rename, deactivation, a new homonym);
- a different status definition, or a remapped canonical status;
- a changed workbook, manifest id, skip list or batch size.

**What does not change it.** Changes that alter nothing written, such as:
- a user's e-mail;
- a status definition's colour or sort order;
- which rows are already imported.

A recovery run therefore uses the same fingerprint. Renaming a matched
department, user or status label is NOT such a change: the name no longer
resolves, and the plan fails its checks.

The same fingerprint therefore always means the same records will be
written.

**Status changes during EXECUTE are blocked at three levels:**
1. The pre-write re-check recomputes the fingerprint. A change since approval
   stops the run with exit 2, nothing written.
2. The service rejects a row whose definition no longer maps to the planned
   status (`invalid_status_definition`).
3. The database trigger re-reads the definition under `FOR SHARE` at INSERT:
   - a remap in progress makes the INSERT wait, then fail
     (`project_status_mismatch`), and the whole row rolls back;
   - a remap attempted after the row is written waits for the commit, then
     is rejected (`project_status_in_use`).

Definitions already used by imported Projects cannot be remapped at all, so
a recovery run cannot mix statuses.

## Phase 6: EXECUTE (Ubuntu, only after approval of the fingerprint)

```bash
cd ~/kinsen-hi-import-20261203-v2 && IMPORTED_BY_EMAIL=<active ADMIN e-mail> bash ./production-import-server.sh kinsen_helpdesk execute <APPROVED_FINGERPRINT>; echo "exit status: $?"
```

EXECUTE does the following, in order. Any failure before step 4 writes nothing.
1. Repeats the checks and runs a fresh PLAN.
2. Requires `out/plan.json` (the reviewed plan) and the fresh plan to carry
   exactly the approved fingerprint.
3. Takes a **verified backup**:
   - checks free disk space;
   - `pg_dump -Fc` inside `kinsen-helpdesk-db`;
   - checks the `PGDMP` header;
   - `pg_restore --list` must contain a `TABLE DATA public <table>` entry for
     each of `Project`, `ProjectRequest`, `ProjectImplementationWorkspace`,
     `User` and `Department`. Schema and table name are matched as whole
     fields, as PostgreSQL 16 prints them (unquoted), so `ProjectRequest`
     never satisfies `Project`;
   - `pg_restore --file=/dev/null` must read the complete archive, table data
     included, without connecting to any database. A truncated archive passes
     `--list` but fails here;
   - records the sha256.

   A failed backup is deleted, and nothing is imported.
4. Runs the importer with `--execute`:
   - re-validates every gate and the fingerprint immediately before writing;
   - creates each row in its own atomic transaction;
   - stops at the first failure;
   - re-reads and verifies the whole batch: 90/90 present, exact fields, no
     notifications, no feedback obligations.
5. Checks the running containers are unchanged, the temporary container is
   gone, and no credentials appear in outputs. The credentials file is always
   removed.

Success ends with `IMPORT COMPLETE AND VERIFIED — plan <fingerprint>`.
The backup stays in `~/kinsen-hi-import-20261203-v2/backup/` until the import is
accepted.

## Partial failure and recovery

Exit code 4 (or an unexpected stop) means:
- rows before the failing one are committed, each complete;
- the failing row left nothing;
- nothing is rolled back automatically.

The wrapper prints these instructions.

**Continue (preferred):**
1. Fix the cause.
2. Run `bash ./production-import-server.sh kinsen_helpdesk`. The fingerprint
   must be unchanged, with `ALREADY_IMPORTED + READY = 90`.
3. Run `bash ./production-import-server.sh kinsen_helpdesk execute <same fingerprint>`.

   This takes a new backup and creates only the remaining rows. A
   previously imported row with a different payload (fingerprint conflict)
   stops the run (exit 2); it is never overwritten.

Verified locally:
- an importer killed mid-run, and a forced failure at the 7th row;
- each followed by a recovery run that created only the remainder;
- 10/10 verified, with no duplicates.

**Abandon:** restore the backup taken before the run. This loses every change
made after it.

```bash
cd /opt/docker/apps/kinsen-helpdesk && docker stop kinsen-helpdesk
docker exec -i kinsen-helpdesk-db sh -c 'pg_restore --clean --if-exists --single-transaction -U "$POSTGRES_USER" -d "$1"' sh kinsen_helpdesk \
  < ~/kinsen-hi-import-20261203-v2/backup/<file>.dump
docker start kinsen-helpdesk
```

## Phase 7: acceptance and cleanup

1. Spot-check in the UI (ADMIN, "All Workspaces"):
   - a Delivered import;
   - an import without Department or Workspace ("Not assigned");
   - row 40 (blank Total Days);
   - Gantt, Resource Planning, exports and Project Requests History.
2. Retrieve the reports (`out/`) to the Mac, outside the repository.
3. After acceptance, run on the server:
   ```bash
   bash -c 'set -euo pipefail; cd ~
     find kinsen-hi-import-20261203-v2 -type f -exec shred -u {} +
     shred -u kinsen-hi-import-20261203-v2.tgz; rm -rf kinsen-hi-import-20261203-v2; echo cleaned'
   ```
   On the Mac:
   ```bash
   rm -rf "$HOME/kinsen-hi-import-20261203-v2" "$HOME/kinsen-hi-import-20261203-v2.tgz"
   ```

Nothing in this plan deploys, migrates or imports automatically. Every phase
is started by a person.
