# Integration gate

The official integration gate is the set of suites in [`manifest.json`](manifest.json), run by [`run-gate.ts`](run-gate.ts).

```bash
node --env-file=.env --import tsx scripts/integration-gate/run-gate.ts            # full gate
node --env-file=.env --import tsx scripts/integration-gate/run-gate.ts --list     # classification
node --env-file=.env --import tsx scripts/integration-gate/run-gate.ts --only test-a,test-b   # targeted (never the full gate)
```

Options: `--base-url` (live-http target, default `http://localhost:3000`), `--concurrency` (isolated suites in parallel, default 4), `--timeout` (seconds per suite, default 900), `--out` (logs + `summary.json`), `--skip-live-http` (the run is then reported INCOMPLETE).

Exit codes: `0` PASS · `1` FAIL · `2` configuration/manifest error · `3` INCOMPLETE. An empty `--only` selection is a configuration error, and a run that executed no suites is never reported PASS.

## Requirements

- A **local** PostgreSQL in `DATABASE_URL` (the runner refuses any non-loopback host). The URL is never printed.
- The database role must be allowed to `CREATE DATABASE` (isolated suites use throwaway databases via `scripts/run-in-disposable-db.ts`).
- For live-http suites: the app running against the **same** database at `--base-url`, built as configured by `NEXTAUTH_URL`/`AUTH_URL` (e.g. the local production build on port 3000, started with the SQLGeneral mock and sync disabled).

## Suite modes

| Mode | Where it runs | Used for |
|---|---|---|
| `standard` | the local development database, sequentially | fixture-only suites that create and remove their own records |
| `isolated` | a fresh migrated + seeded throwaway database per suite (`run-in-disposable-db.ts`), dropped afterwards | every suite whose safety on shared data is not established, and **all destructive suites** |
| `live-http` | in-process checks plus real HTTP against the running app | middleware / session / SSO behaviour that only exists in the real request pipeline |
| `excluded` | not run | only with a documented `reason` |

`destructive: true` marks suites that rewrite data beyond their own fixtures (migration rehearsals, backfills, the historical-import wrapper). The runner refuses to start if a destructive suite is not `isolated`.

## Safety

Every suite runs with:

- `block-outbound-network.cjs`, which allows only loopback and unix sockets. Microsoft Graph/Entra, SQLGeneral, SMTP and push endpoints cannot be reached.
- External credentials blanked, and SQLGeneral pointed at a `.invalid` host with sync disabled.
- The web-push private key blanked.
- In-process suites additionally get a fixed non-real Entra tenant id and a per-run `CRON_SECRET`, so that the corresponding checks run offline instead of skipping.
- `UPLOAD_DIR` set to a fresh temporary directory, so genuine uploads are never touched.

## Pass rule and verification

A suite passes only when it exits `0` **and** prints its own `N passed, 0 failed` (or `N checks passed, 0 checks failed`) summary with `N > 0`. A suite that exits early without running its checks fails.

Every `scripts/test-*.ts` (except the `test-support-*` helpers) must be listed in the manifest. An unlisted or missing suite is a configuration error, so new suites are never silently skipped.

After the run, the gate fails if any of the following is true:

- The owner authorization snapshot (`scripts/authz-snapshot.ts`: permissions, roles, role permissions, memberships, grants, mappings, users) differs from the snapshot taken before the run.
- A throwaway database is left behind.
- A user, Department, custom role, Project or Company created during the run still exists.
- Any file is left in the temporary upload directory.

## Exclusions

| Suite | Reason |
|---|---|
| `test-historical-import-safety-corrections` | Needs the genuine first-batch source workbook (`ProjectList_ 23-11-2026 (15 10).xlsx`, or `HISTORICAL_IMPORT_FIRST_BATCH_XLSX`), which is not available in this environment. A substitute workbook must not be manufactured. Re-include it once the genuine source is available. |

## Adding a suite

Add `scripts/test-<name>.ts` and a manifest entry. Prefer `isolated` unless the suite is verified to be fixture-only on a shared database. Mark it `destructive` if it touches data beyond its own fixtures.

## Browser test artifacts

Browser suites (`scripts/browser-*.ts`) are run separately against a running app (`BASE_URL`), not by this runner. Their screenshots go through `scripts/browser-artifacts.ts`:

| Setting | Effect |
|---|---|
| *(default)* | `reports/browser/screenshots/<suite>/` |
| `BROWSER_ARTIFACTS_DIR` | artifacts root; screenshots go to `<root>/screenshots/<suite>/` |
| `SCREENSHOT_DIR` | exact screenshot folder for this run (beats `BROWSER_ARTIFACTS_DIR`) |
| `SHOT_DIR` | the existing per-suite override still honoured by the suites that already used it (beats both) |

Opt-in suites keep their behaviour: they write screenshots only when given `SCREENSHOT_DIR` (the Implemented-by Edit and Collaboration suites) or an argv folder (membership-v2-edit-user, participation-visibility, project-gantt-layout-filters, project-request-admin-management, project-request-intermediate-quick-actions, resource-planning-eligible-toggle).

`/reports/browser/` is git-ignored. The rule is deliberately narrow: other files under `reports/` (including tracked reference screenshots in `reports/browser-verify-durations/`) are unaffected. `test-browser-artifact-paths` (standard mode) fails if a suite reintroduces a repository-root `tmp-screenshots-*` folder, a machine-specific or bare `/tmp` path, or an `os.tmpdir()` screenshot folder.
