# Working-days v2 backfill — runbook

The inclusive working-day rule (both dates count, Working Days Calendar holidays excluded) applies to every duration calculated from now on. Durations that are already stored are **not** changed by the release. The v2 backfill converts stored values only after owner approval. It converts only values with **positive automatic provenance**.

The v1 tool (`scripts/working-days-backfill/`, run kind `working-days-v1`) keeps its frozen finish-exclusive rule and its own rollback. Both tools take the same advisory lock, so they never run at the same time.

## What is deployed

| Item | Notes |
|---|---|
| Migration `20261217090000_working_days_calendar` | Adds the Working Days Calendar tables and seeds the Greece calendar with its 2026/2027 holidays (idempotent). |
| Migration `20261218090000_duration_backfill_v2_audit` | Adds nullable columns to the backfill ledger: plan and calendar fingerprints, the record's `updatedAt`, provenance evidence, cost snapshot, and cost before/after. |
| Migration `20261219090000_duration_backfill_v2_rollback_guard` | Adds one nullable column, `DurationBackfillChange.recordGuard`, used by the v2 rollback (see below). |
| `dist/ops/working-days-v2-backfill.cjs` | Built by `npm run ops:build` (also run by the ops image build) next to the v1 bundle. Needs only `node` and `@prisma/client`. |

All three migrations are additive (nullable columns or new tables, no data change). They apply in the order above, after every earlier migration. `prisma migrate deploy` applies them in filename order. Existing v1 ledger rows keep NULL in every new column.

## Provenance rules

A stored value that matches the old rule is **never** enough on its own.

| Field | Converted only when | Always protected | Uncertain (excluded) |
|---|---|---|---|
| Project Estimated Days | Override indicator false **and** the Project was created after migration `20261125120000` finished in this database | Manual override; historical import | Created before the indicator existed (its "automatic" state was inferred by a migration); value matches neither rule |
| Project Actual Days | Override indicator false (the column was created from the Project's own dates and has been maintained by the duration resolver ever since) | Manual override (including the v1 backfill's protections); historical import | Value matches neither rule |
| Activity Expected Days | Override indicator false **and** the Activity was created after migration `20261213090000` finished | Manual override (including every pre-indicator request-origin Activity) | Created before the indicator existed |
| Activity Actual Days | Written only by the server at completion, **and** the row has not changed since (updatedAt within 60 s of completedAt), **and** the start reference is unambiguous | — | Row changed after completion; non-request Activity whose Expected Start differs from its Actual Start (that reference rule changed); missing inputs |

A value with reliable automatic evidence is then checked for consistency:
- Equal to the old v1 rule of its current inputs → **ELIGIBLE** (converted).
- Equal to the current rule → **ALREADY_CURRENT** (nothing to do).
- Anything else → **UNCERTAIN_INCONSISTENT** (excluded).

## Costs

Activity Estimated Cost is `taskSubTypeCost × Expected Days`; Actual Cost is `taskSubTypeCost × Actual Days`. Both are derived when read. The `taskSubTypeCost` snapshot is never modified, so a converted day count changes only the derived cost. The ledger stores the snapshot and the cost before and after for every converted Activity field. Projects have no day-based cost of their own; the dry run lists every Project whose Activity cost total would change.

## Safety guarantees

- **Stale plans are refused.** Apply requires the exact plan fingerprint the owner approved. That fingerprint covers:
  - every value to be written, with the record's inputs, `updatedAt`, completion time and cost snapshot;
  - every Working Days Calendar holiday row.

  Inside the apply transaction, holiday edits are blocked and the target records are locked, then the plan is computed again. If anything changed, the apply stops (`STALE PLAN`) and writes nothing.
- **All or nothing.** Apply and rollback each run in one transaction. A failure at any point leaves no changed value, no run, no ledger row and no partial restore.
- **Idempotent.**
  - Applying the same approved fingerprint again does nothing.
  - After apply, a new dry run plans 0 writes.
  - Rolling back an already rolled-back run does nothing.
- **Rollback never overwrites later changes.** For every converted field, apply records the record's *guard columns* as they were at that moment:

  | Record | Guard columns |
  |---|---|
  | Project | `expectedStartDate`, `expectedFinishDate`, `startDate`, `endDate`, `expectedTotalInitialDaysOverridden`, `actualTotalDaysOverridden`, `updatedAt` |
  | Activity | `expectedStartDate`, `expectedFinishDate`, `startDate`, `completedAt`, `isCompleted`, `expectedDaysOverridden`, `taskSubTypeCost`, `taskSubTypeId`, `updatedAt` |

  Rollback restores a value only if the record still exists, every guard column is identical, and the value is still exactly what the run wrote. The guard columns are compared one by one, so a change is detected even if it did not move `updatedAt`.

  Anything else is a **conflict** that names the changed columns. Conflicts abort the whole rollback unless you pass `--skip-conflicts`. With that option, conflicting records keep their later values and everything else is restored.
- **Version protection, both ways.**
  - The v2 rollback refuses runs that are not `working-days-v2` runs.
  - The v1 rollback refuses `working-days-v2` runs, and any run carrying v2 audit data, even with `--skip-conflicts`.
  - The v1 rollback still accepts every legitimate v1 run, including runs recorded before these migrations.

## Commands

```sh
OPS="docker compose --profile ops run --rm kinsen-helpdesk-ops"
BF2="node dist/ops/working-days-v2-backfill.cjs"
mkdir -p ops-output
```

**Report files.** The ops container is removed after every command (`--rm`). Only `/out` inside it is kept: it is the host's `./ops-output`. Always pass `--out /out/...`. Inside the container, any other `--out` path is refused before the command does anything, so a report can never be silently lost.

Locally, use `npx tsx scripts/working-days-v2-backfill/cli.ts` in place of `$BF2`, with any local `--out` directory. `DATABASE_URL` selects the database; it is never printed.

1. **Dry run.** This is the default mode. It runs in a read-only transaction and writes nothing.
   ```sh
   $OPS $BF2 dry-run --out /out/wd-v2/dry-run > ops-output/wd-v2-dry-run-stdout.json
   ```
   On the host it writes:
   - `ops-output/wd-v2/dry-run/working-days-v2-dry-run.md`: the review report.
   - `ops-output/wd-v2/dry-run/working-days-v2-dry-run.csv`: one row per record and field, with category and evidence.
   - `ops-output/wd-v2/dry-run/working-days-v2-dry-run.json`: summary, fingerprints and financial impact.

   The **plan fingerprint** is in the JSON and on stdout.
2. **Owner review and approval** of the report and of that exact fingerprint.
3. **Back up the database** (`pg_dump`, as in `docs/working-days-deployment.md`).
4. **Apply.** One transaction:
   ```sh
   $OPS $BF2 apply --approved-plan-fingerprint <fingerprint> --confirm "APPLY WORKING DAYS V2 BACKFILL" --out /out/wd-v2/apply > ops-output/wd-v2-apply-stdout.json
   ```
   This writes `ops-output/wd-v2/apply/working-days-v2-run-<runId>.json` and `.csv`. They hold the run, its fingerprints, and every ledger row: original and recalculated days and costs, cost snapshot, evidence and guard. Record the `runId`.

   If anything in the approved plan changed, the apply is refused with `STALE PLAN` and writes nothing. Run a new dry run and get it approved again.
5. **Status and audit** (read-only):
   ```sh
   $OPS $BF2 status
   $OPS $BF2 audit --run <runId> --out /out/wd-v2/audit
   ```
6. **Rollback** (if needed). One transaction:
   ```sh
   $OPS $BF2 rollback --run <runId> --confirm "ROLLBACK WORKING DAYS V2 BACKFILL" --out /out/wd-v2/rollback > ops-output/wd-v2-rollback-stdout.json
   # only after reviewing the reported conflicts:
   $OPS $BF2 rollback --run <runId> --confirm "ROLLBACK WORKING DAYS V2 BACKFILL" --skip-conflicts --out /out/wd-v2/rollback
   ```
   The audit files written here show which changes were restored (`restored_at`) and which were kept as conflicts.

   Never use the v1 CLI (`dist/ops/working-days-backfill.cjs`) on a v2 run; it refuses.

Keep the whole `ops-output/` directory (dumps, reports, run audits) with the change record.

## Verification

- `node --env-file=.env --import tsx scripts/verify-working-days-v2-backfill.ts`. Runs end to end against a temporary database it creates and drops, and proves the real database is unchanged. It covers:
  - provenance, dry run, apply gates and stale plans;
  - apply and the ledger;
  - idempotency;
  - rollback version protection in both directions;
  - injected failures in apply and rollback;
  - one conflict case per guard column, with and without `--skip-conflicts`;
  - report files and the `/out` rule.
- `node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/verify-working-days-backfill.ts`. The frozen v1 verifier, also against temporary databases. Its S4 section covers v1 rollback version protection, including a legacy v1 run recorded before the v2 columns.
