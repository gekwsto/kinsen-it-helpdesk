#!/usr/bin/env bash
# Historical import — PRODUCTION IMPORT wrapper, Ubuntu server side.
#
#   bash production-import-server.sh <expected db name>                   # PLAN (default, read-only)
#   bash production-import-server.sh <expected db name> plan              # same
#   bash production-import-server.sh <expected db name> execute <plan fp> # EXECUTE (writes)
#
# Optional: IMPORTED_BY_EMAIL=<active ADMIN email> (audit actor), DOCKER="sudo docker".
#
# Runs the bundled importer in a throwaway container created from the image of
# the RUNNING app container (local image only — never pulled, built or
# installed into), on the existing internal Compose network. Never deploys,
# never migrates, never imports unless EXECUTE is requested explicitly with
# the fingerprint of a PLAN produced by THIS package.
#
# Fail-closed sequence:
#   1 package integrity      6 credentials (from the app container; never printed)
#   2 host tools + host lock 7 PLAN (read-only; prints the plan fingerprint)
#   3 containers/image/net   --- EXECUTE only ---
#   4 runtime in the image   8 fingerprint = reviewed plan.json = fresh plan
#   5 Prisma client schema   9 verified database backup (pg_dump -Fc + pg_restore --list)
#                           10 import (importer re-validates, per-row atomic, verifies)
#                           11 post-run checks (containers untouched, no credentials in outputs)
# Credentials file removed on success, failure and interruption.
set -euo pipefail
umask 077

usage() { echo "usage: production-import-server.sh <expected db name> [plan | execute <approved plan fingerprint>]" >&2; exit 1; }
EXPECTED_DB_NAME="${1:-}"; [ -n "$EXPECTED_DB_NAME" ] || usage
MODE="${2:-plan}"
APPROVED_FP="${3:-}"
case "$MODE" in
  plan) [ -z "$APPROVED_FP" ] || usage ;;
  execute) [[ "$APPROVED_FP" =~ ^[0-9a-f]{64}$ ]] || { echo "ABORT: execute requires the 64-hex plan fingerprint printed by the reviewed PLAN run" >&2; exit 1; } ;;
  *) usage ;;
esac

APP_CONTAINER="kinsen-helpdesk"
DB_CONTAINER="kinsen-helpdesk-db"
EXPECTED_DB_HOST="kinsen-helpdesk-db"
RUN_NAME="kinsen-hi-import"
W="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SECRETS="$W/secrets"
OUT="$W/out"
BACKUP_DIR="$W/backup"
DOCKER="${DOCKER:-docker}"
LOCK_FILE="${HI_LOCK_FILE:-$HOME/.kinsen-hi-import.lock}"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
PHASE="checks" # checks | backup | import | verify

die() { echo "ABORT: $*" >&2; exit 1; }
# A backup that failed creation or verification is deleted — it must never be
# mistaken for a restorable backup.
bad_backup() { [ -n "${BACKUP_FILE:-}" ] && rm -f "$BACKUP_FILE"; BACKUP_FILE=""; die "$*"; }
step() { echo; echo "== $*"; }
redact() {
  REDACT_PW="${DB_PW:-}" perl -pe '
    BEGIN { $| = 1; $p = $ENV{REDACT_PW} // ""; ($d = $p) =~ s/%([0-9A-Fa-f]{2})/chr(hex($1))/ge; }
    s/\Q$p\E/[REDACTED]/g if length($p) >= 3;
    s/\Q$d\E/[REDACTED]/g if length($d) >= 3;
    s#postgres(?:ql)?://[^\s"\x27`]+#postgresql://[REDACTED]#gi;'
}
recovery_help() {
  cat >&2 <<EOF

──── RECOVERY ────────────────────────────────────────────────────────────
Rows imported before the failure are committed, each one complete (one
atomic transaction per row); the failing row left nothing behind. Nothing is
rolled back automatically. See $OUT/execute-$TS.log / .json for the exact row.

Continue (preferred):
  1. Fix the cause shown above.
  2. bash ./production-import-server.sh $EXPECTED_DB_NAME plan
     -> the PLAN FINGERPRINT must still be $APPROVED_FP and the totals must
        show ALREADY_IMPORTED + READY = the approved batch.
  3. bash ./production-import-server.sh $EXPECTED_DB_NAME execute $APPROVED_FP
     -> takes a NEW verified backup, then creates only the remaining rows.

Abandon instead: restore the backup taken before this run
  ${BACKUP_FILE:-<no backup taken>}
following the runbook (application stopped first).
───────────────────────────────────────────────────────────────────────────
EOF
}

cleanup() {
  local rc=$?
  unset DB_PW
  if [ -d "$SECRETS" ]; then
    find "$SECRETS" -type f -exec sh -c 'shred -u "$1" 2>/dev/null || rm -f "$1"' _ {} \;
    rmdir "$SECRETS" 2>/dev/null || true
  fi
  # Only a container THIS run may have started (the name was verified free in
  # step 2) — never one belonging to another run.
  if [ "${OWN_RUN_NAME:-0}" = 1 ] && [ -n "$($DOCKER ps -q --filter "name=^/${RUN_NAME}$" 2>/dev/null || true)" ]; then
    $DOCKER stop -t 30 "$RUN_NAME" >/dev/null 2>&1 || true
  fi
  if [ "$rc" -ne 0 ]; then
    case "$PHASE" in
      checks|backup) echo "FAILED during $PHASE (exit $rc) — NOTHING was imported. Credentials file removed." >&2 ;;
      import|verify) recovery_help; echo "FAILED during $PHASE (exit $rc). Credentials file removed." >&2 ;;
    esac
  else
    echo "Credentials file removed."
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

step "1. Package integrity"
cd "$W"
[ -f SHA256SUMS ] || die "SHA256SUMS missing"
sha256sum --quiet -c SHA256SUMS || die "checksum mismatch — package altered"
for f in tool/project-list-import.cjs in/ProjectList.xlsx in/manifest.json in/batch.env in/manifest-origin.txt in/source-commit.txt in/bundle-sources.txt; do [ -s "$f" ] || die "missing $f"; done
grep -qE '^[0-9a-f]{40}$' in/source-commit.txt || die "in/source-commit.txt is malformed"
for f in in/source-commit.txt in/bundle-sources.txt; do grep -q " $f\$" SHA256SUMS || die "$f is not covered by SHA256SUMS"; done
SKIP_EXISTING="$(sed -n 's/^SKIP_EXISTING_ROWS=\([0-9,]*\)$/\1/p' in/batch.env)"
SKIP_NO_OWNER="$(sed -n 's/^SKIP_NO_OWNER_ROWS=\([0-9,]*\)$/\1/p' in/batch.env)"
EXPECTED_COUNT="$(sed -n 's/^EXPECTED_COUNT=\([1-9][0-9]*\)$/\1/p' in/batch.env)"
[ -n "$EXPECTED_COUNT" ] && [ "$(grep -c . in/batch.env)" -eq 3 ] || die "in/batch.env is malformed"
if [ -n "${IMPORTED_BY_EMAIL:-}" ]; then [[ "$IMPORTED_BY_EMAIL" =~ ^[^[:space:]@\"\']+@[^[:space:]@\"\']+$ ]] || die "IMPORTED_BY_EMAIL is not an e-mail address"; fi
echo "OK: package verified. Manifest: $(cat in/manifest-origin.txt). Importer source commit: $(cat in/source-commit.txt)"
echo "Approved batch: $EXPECTED_COUNT rows; SKIPPED_EXISTING [$SKIP_EXISTING]; SKIPPED_NO_OWNER [$SKIP_NO_OWNER]; mode: $MODE"
case "$(cat in/manifest-origin.txt)" in committed*) ;; *) [ "$MODE" = plan ] || [ "${HI_ALLOW_TEST_PACKAGE:-}" = 1 ] || die "this package does not contain the committed manifest — EXECUTE refused" ;; esac
mkdir -p -m 700 "$OUT"

step "2. Host tools, host lock and Docker"
for t in perl sed find shred sha256sum flock df awk head; do command -v "$t" >/dev/null || die "required host tool missing: $t"; done
exec 9>>"$LOCK_FILE"
flock -n 9 || die "another import wrapper is running on this host (lock $LOCK_FILE)"
$DOCKER version --format '{{.Server.Version}}' >/dev/null || die "docker not usable (try DOCKER=\"sudo docker\")"
RUN_HELP="$($DOCKER run --help 2>&1 || true)"
case "$RUN_HELP" in *--pull*) ;; *) die "docker run lacks --pull (Docker >= 20.10 required)" ;; esac
[ -z "$($DOCKER ps -aq --filter "name=^/${RUN_NAME}$")" ] || die "a container named $RUN_NAME already exists — another import may be running"
OWN_RUN_NAME=1
echo "OK"

step "3. Running containers, image and network"
[ "$($DOCKER inspect --format '{{.State.Running}}' "$APP_CONTAINER")" = "true" ] || die "$APP_CONTAINER is not running"
[ "$($DOCKER inspect --format '{{.State.Running}}' "$DB_CONTAINER")" = "true" ] || die "$DB_CONTAINER is not running"
APP_IMAGE="$($DOCKER inspect --format '{{.Image}}' "$APP_CONTAINER")"
case "$APP_IMAGE" in sha256:*) ;; *) die "unexpected image reference: $APP_IMAGE" ;; esac
$DOCKER image inspect "$APP_IMAGE" >/dev/null || die "image $APP_IMAGE is not present locally"
NETS="$($DOCKER inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$DB_CONTAINER" | sed '/^$/d')"
[ "$(printf '%s\n' "$NETS" | wc -l)" -eq 1 ] || die "expected exactly one network on $DB_CONTAINER, found: $(printf '%s ' "$NETS")"
NET="$NETS"
APP_NETS="$($DOCKER inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$APP_CONTAINER")"
case "
$APP_NETS
" in *"
$NET
"*) ;; *) die "$APP_CONTAINER is not on network $NET" ;; esac
echo "OK: image $APP_IMAGE (local), network $NET"
$DOCKER inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$APP_CONTAINER" "$DB_CONTAINER" > "$OUT/containers-before-$TS.txt"

step "4. Runtime dependencies inside the image (no network, no install)"
$DOCKER run --rm --pull never --network none --entrypoint node "$APP_IMAGE" -e '
  const r = require;
  const v = { node: process.version, prismaClient: r("/app/node_modules/@prisma/client/package.json").version, exceljs: r("/app/node_modules/exceljs/package.json").version };
  console.log(JSON.stringify(v));
  const major = (s) => Number(String(s).replace(/^v/, "").split(".")[0]);
  if (major(v.node) !== 22 || major(v.prismaClient) !== 6 || major(v.exceljs) !== 4) { console.error("INCOMPATIBLE RUNTIME"); process.exit(1); }
  r("@prisma/client"); r("exceljs");
' || die "runtime dependency check failed"

step "5. Prisma client schema (the deployed release must contain the historical-import changes)"
$DOCKER run --rm --pull never --network none --entrypoint sh "$APP_IMAGE" -c '
  f=/app/node_modules/.prisma/client/schema.prisma
  [ -f "$f" ] || { echo "MISSING generated Prisma client"; exit 1; }
  rc=0
  for k in "model User " "model Department " "model Project " "model ProjectRequest " "model ProjectStatusDefinition " "model ProjectImplementationWorkspace " "model WorkspaceAssignmentAuditEvent " externalSourceId historicalImportFingerprint expectedTotalInitialDaysOverridden; do
    if grep -q "$k" "$f"; then echo "OK      $k"; else echo "MISSING $k"; rc=1; fi
  done
  if awk "/^model ProjectRequest /,/^}/" "$f" | grep -Eq "^[[:space:]]+departmentId[[:space:]]+String\?"; then echo "OK      ProjectRequest.departmentId optional"; else echo "MISSING ProjectRequest.departmentId optional (release not deployed?)"; rc=1; fi
  exit $rc' || die "the deployed Prisma client does not contain the historical-import release"

step "6. Database connection settings (never printed)"
mkdir -p -m 700 "$SECRETS"
$DOCKER inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$APP_CONTAINER" | grep '^DATABASE_URL=' > "$SECRETS/db.env" || die "DATABASE_URL not found on $APP_CONTAINER"
chmod 600 "$SECRETS/db.env"
[ "$(wc -l < "$SECRETS/db.env")" -eq 1 ] || die "expected exactly one DATABASE_URL entry"
DB_PW="$(sed -nE 's#^DATABASE_URL=[A-Za-z]+://[^:/@]*:([^@]*)@.*#\1#p' "$SECRETS/db.env")" # never printed
DB_HOST="$(sed -E 's#^DATABASE_URL=[^@]*@([^:/?]+).*#\1#' "$SECRETS/db.env")"
DB_NAME="$(sed -E 's#^DATABASE_URL=.*/([^/?]+)(\?.*)?$#\1#' "$SECRETS/db.env")"
[ "$DB_HOST" = "$EXPECTED_DB_HOST" ] || die "database host is '$DB_HOST', expected '$EXPECTED_DB_HOST'"
[ "$DB_NAME" = "$EXPECTED_DB_NAME" ] || die "database name is '$DB_NAME', expected '$EXPECTED_DB_NAME'"
echo "OK: database $DB_NAME on $DB_HOST (credentials not shown)"

run_tool() {
  $DOCKER run --rm --pull never --name "$RUN_NAME" \
    --network "$NET" --read-only --tmpfs /tmp:rw,size=64m \
    --cap-drop ALL --security-opt no-new-privileges --memory 768m --cpus 1 \
    --user "$(id -u):$(id -g)" -e HOME=/tmp -e NODE_ENV=production -e TZ=UTC \
    --env-file "$SECRETS/db.env" \
    -v "$W/tool:/app/hi-tool:ro" -v "$W/in:/in:ro" -v "$OUT:/out" \
    --entrypoint node "$APP_IMAGE" /app/hi-tool/project-list-import.cjs \
    --confirm-database="$DB_NAME" --source=/in/ProjectList.xlsx --manifest=/in/manifest.json \
    --skip-existing-rows="$SKIP_EXISTING" --skip-no-owner-rows="$SKIP_NO_OWNER" --expected-count="$EXPECTED_COUNT" "$@"
}
fingerprint_in() { grep -oE '"planFingerprint": "[0-9a-f]{64}"' "$1" | head -1 | grep -oE '[0-9a-f]{64}' || true; }
no_credentials_in_outputs() {
  if grep -rqaiE 'postgres(ql)?://[^[:space:]:/@"'"'"']+:[^[:space:]@"'"'"']+@|DATABASE_URL=' "$OUT"; then die "a connection string was found in the output files"; fi
  if [ -n "${DB_PW:-}" ] && grep -rqF -- "$DB_PW" "$OUT"; then die "the database password was found in the output files"; fi
}
post_run_checks() {
  $DOCKER inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$APP_CONTAINER" "$DB_CONTAINER" > "$OUT/containers-after-$TS.txt"
  diff -q "$OUT/containers-before-$TS.txt" "$OUT/containers-after-$TS.txt" >/dev/null || die "running containers changed during the run"
  [ -z "$($DOCKER ps -aq --filter "name=^/${RUN_NAME}$")" ] || die "temporary container still present"
  no_credentials_in_outputs
}

PLAN_JSON="$OUT/plan.json"; PLAN_LOG="$OUT/plan.log"
[ "$MODE" = execute ] && { PLAN_JSON="$OUT/preexec-plan-$TS.json"; PLAN_LOG="$OUT/preexec-plan-$TS.log"; }
step "7. PLAN (read-only; gates, classification, plan fingerprint)"
set +e
run_tool --output="/out/$(basename "$PLAN_JSON")" 2>&1 | redact | tee "$PLAN_LOG"
PLAN_RC=${PIPESTATUS[0]}
set -e
[ "$PLAN_RC" -eq 0 ] || die "PLAN failed (exit $PLAN_RC) — see $PLAN_LOG. Nothing was imported."
CURRENT_FP="$(grep -oE 'PLAN FINGERPRINT: [0-9a-f]{64}' "$PLAN_LOG" | grep -oE '[0-9a-f]{64}' || true)"
[ -n "$CURRENT_FP" ] && [ "$(fingerprint_in "$PLAN_JSON")" = "$CURRENT_FP" ] || die "PLAN did not report a fingerprint"

if [ "$MODE" = plan ]; then
  post_run_checks
  echo
  echo "PLAN COMPLETE — nothing was written. Review $PLAN_JSON (classification, totals, every row)."
  echo "PLAN FINGERPRINT: $CURRENT_FP"
  echo "To execute exactly this plan (after approval):"
  echo "  bash ./production-import-server.sh $EXPECTED_DB_NAME execute $CURRENT_FP"
  exit 0
fi

step "8. Execution confirmation"
[ -f "$OUT/plan.json" ] || die "no reviewed PLAN from this package ($OUT/plan.json) — run PLAN first"
[ "$(fingerprint_in "$OUT/plan.json")" = "$APPROVED_FP" ] || die "the approved fingerprint does not match the reviewed plan ($OUT/plan.json)"
[ "$CURRENT_FP" = "$APPROVED_FP" ] || die "the plan changed since review (now $CURRENT_FP) — data, mapping or manifest differ. Nothing was imported; re-run PLAN and re-approve."
echo "OK: executing the approved plan $APPROVED_FP"

PHASE="backup"
step "9. Verified database backup"
mkdir -p -m 700 "$BACKUP_DIR"
BACKUP_FILE="$BACKUP_DIR/$DB_NAME-before-historical-import-$TS.dump"
DB_BYTES="$($DOCKER exec "$DB_CONTAINER" sh -c 'psql -U "$POSTGRES_USER" -d "$1" -Atc "SELECT pg_database_size(current_database())"' sh "$DB_NAME" 2>&1 | redact)"
[[ "$DB_BYTES" =~ ^[0-9]+$ ]] || die "could not read the database size: $DB_BYTES"
FREE_BYTES="$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4 * 1024}')"
[ "$FREE_BYTES" -gt $((DB_BYTES * 2)) ] || die "not enough free space for a backup ($FREE_BYTES bytes free, database $DB_BYTES bytes)"
set +e
$DOCKER exec "$DB_CONTAINER" sh -c 'pg_dump -Fc -U "$POSTGRES_USER" -d "$1"' sh "$DB_NAME" > "$BACKUP_FILE" 2> >(redact >&2)
DUMP_RC=$?
set -e
[ "$DUMP_RC" -eq 0 ] || bad_backup "pg_dump failed (exit $DUMP_RC) — incomplete backup file deleted"
chmod 600 "$BACKUP_FILE"
[ -s "$BACKUP_FILE" ] && [ "$(head -c 5 "$BACKUP_FILE")" = "PGDMP" ] || bad_backup "backup file is empty or not a pg_dump custom-format archive — deleted"
# (a) Table of contents. A pg_restore --list entry is
#       <dumpId>; <tableoid> <oid> TABLE DATA <schema> <table> <owner>
#     e.g. "4736; 0 16607 TABLE DATA public Project kinsen_user" (PostgreSQL 16:
#     names unquoted). Schema and table are compared as WHOLE fields (a quoted
#     form is tolerated), so "ProjectRequest" can never satisfy "Project".
TOC="$($DOCKER exec -i "$DB_CONTAINER" pg_restore --list < "$BACKUP_FILE" 2> >(redact >&2))" || bad_backup "pg_restore --list cannot read the backup — deleted"
toc_has_table_data() {
  printf '%s\n' "$TOC" | awk -v want_schema="$1" -v want_table="$2" '
    /^[[:space:]]*;/ { next }
    NF >= 8 && $1 ~ /^[0-9]+;$/ && $4 == "TABLE" && $5 == "DATA" {
      sc = $6; tb = $7; gsub(/^"|"$/, "", sc); gsub(/^"|"$/, "", tb)
      if (sc == want_schema && tb == want_table) found = 1
    }
    END { exit found ? 0 : 1 }'
}
for t in Project ProjectRequest ProjectImplementationWorkspace User Department; do
  toc_has_table_data public "$t" || bad_backup "backup does not contain table data for public.\"$t\" — deleted"
done
# (b) Full archive readability: pg_restore reads EVERY entry, table data
#     included, and writes the SQL to /dev/null — no database connection, no
#     restore. A truncated or corrupt archive fails here.
$DOCKER exec -i "$DB_CONTAINER" pg_restore --file=/dev/null < "$BACKUP_FILE" > /dev/null 2> >(redact >&2) \
  || bad_backup "pg_restore cannot read the complete backup archive (truncated or corrupt) — deleted"
BACKUP_SHA="$(sha256sum "$BACKUP_FILE" | cut -d' ' -f1)"
echo "$BACKUP_SHA  $(basename "$BACKUP_FILE")" > "$OUT/backup-$TS.sha256"
echo "OK: backup $BACKUP_FILE ($(wc -c < "$BACKUP_FILE") bytes, sha256 $BACKUP_SHA) — table data for all 5 required tables present (pg_restore --list), complete archive readable (pg_restore --file=/dev/null)"

PHASE="import"
step "10. IMPORT (importer re-validates every gate and the fingerprint immediately before writing)"
EXTRA=()
[ -n "${IMPORTED_BY_EMAIL:-}" ] && EXTRA+=("--imported-by-email=$IMPORTED_BY_EMAIL")
set +e
run_tool --execute --approved-plan-fingerprint="$APPROVED_FP" --output="/out/execute-$TS.json" ${EXTRA[@]+"${EXTRA[@]}"} 2>&1 | redact | tee "$OUT/execute-$TS.log"
RUN_RC=${PIPESTATUS[0]}
set -e
case "$RUN_RC" in
  0) ;;
  2) PHASE="checks"; die "re-validation failed immediately before writing (exit 2) — NOTHING was imported" ;;
  5) PHASE="checks"; die "another import holds the database lock (exit 5) — NOTHING was imported by this run" ;;
  3) die "import finished but VERIFICATION reported problems (exit 3) — see $OUT/execute-$TS.json" ;;
  4) die "a row failed (exit 4) — partial import" ;;
  *) die "importer exited unexpectedly (exit $RUN_RC) — treat as a possible partial import" ;;
esac

PHASE="verify"
step "11. Post-run checks"
[ -s "$OUT/execute-$TS.json" ] || die "execution report missing"
grep -q "IMPORT COMPLETE AND VERIFIED" "$OUT/execute-$TS.log" || die "importer did not confirm a verified import"
post_run_checks
echo
echo "IMPORT COMPLETE AND VERIFIED — plan $APPROVED_FP."
echo "Reports: $OUT/execute-$TS.json $OUT/execute-$TS.log   Backup: $BACKUP_FILE (keep until the import is accepted)"
