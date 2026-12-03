#!/usr/bin/env bash
# Historical import — production READ-ONLY dry run, Ubuntu server side.
#
# Runs the bundled dry-run tool in a throwaway container created from the
# image of the RUNNING app container (local image only: never pulled, built
# or installed into), attached to the existing internal Compose network.
# Fails closed: every check aborts the run; the full dry run never starts
# after a failed preflight; the temporary credentials file is removed on
# success, failure and interruption; DATABASE_URL is never printed.
#
# Usage (from the unpacked package directory):
#   bash production-dry-run-server.sh <expected database name>
# Example:
#   bash production-dry-run-server.sh kinsen_helpdesk
set -euo pipefail
umask 077

EXPECTED_DB_NAME="${1:?usage: production-dry-run-server.sh <expected database name>}"
APP_CONTAINER="kinsen-helpdesk"
DB_CONTAINER="kinsen-helpdesk-db"
EXPECTED_DB_HOST="kinsen-helpdesk-db"
RUN_NAME="kinsen-hi-dryrun"
W="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SECRETS="$W/secrets"
OUT="$W/out"
DOCKER="${DOCKER:-docker}" # e.g. DOCKER="sudo docker"

die() { echo "ABORT: $*" >&2; exit 1; }
step() { echo; echo "== $*"; }
# Masks any connection string AND the literal database password (raw and
# URL-decoded) in tool output before it reaches the console or a log file.
# The password reaches perl only through its environment — never argv/output.
redact() {
  REDACT_PW="${DB_PW:-}" perl -pe '
    BEGIN { $p = $ENV{REDACT_PW} // ""; ($d = $p) =~ s/%([0-9A-Fa-f]{2})/chr(hex($1))/ge; }
    s/\Q$p\E/[REDACTED]/g if length($p) >= 3;
    s/\Q$d\E/[REDACTED]/g if length($d) >= 3;
    s#postgres(?:ql)?://[^\s"\x27`]+#postgresql://[REDACTED]#gi;'
}

cleanup() {
  local rc=$?
  unset DB_PW
  # Never leave the credentials file behind (success, failure, Ctrl-C, SIGTERM, hang-up).
  if [ -d "$SECRETS" ]; then
    find "$SECRETS" -type f -exec sh -c 'shred -u "$1" 2>/dev/null || rm -f "$1"' _ {} \;
    rmdir "$SECRETS" 2>/dev/null || true
  fi
  # A container that is still running after an interruption is stopped (it was started with --rm).
  # Only a container THIS run may have started (the name was verified free in
  # step 2) — never one belonging to another run.
  if [ "${OWN_RUN_NAME:-0}" = 1 ] && [ -n "$($DOCKER ps -q --filter "name=^/${RUN_NAME}$" 2>/dev/null || true)" ]; then
    $DOCKER stop -t 5 "$RUN_NAME" >/dev/null 2>&1 || true
  fi
  if [ "$rc" -ne 0 ]; then echo "Dry run FAILED (exit $rc). Credentials file removed." >&2; else echo "Credentials file removed."; fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

step "1. Package integrity"
cd "$W"
[ -f SHA256SUMS ] || die "SHA256SUMS missing"
sha256sum --quiet -c SHA256SUMS || die "checksum mismatch — package altered in transit"
for f in tool/project-list-dry-run.cjs in/ProjectList.xlsx in/manifest.json in/expected-migrations.txt; do [ -s "$f" ] || die "missing $f"; done
echo "OK: all package files verified"
mkdir -p -m 700 "$OUT"
[ -z "$(ls -A "$OUT")" ] || die "$OUT is not empty — move previous results away first"

step "2. Host tools and Docker capabilities"
for t in perl sed find shred sha256sum; do command -v "$t" >/dev/null || die "required host tool missing: $t"; done
$DOCKER version --format '{{.Server.Version}}' >/dev/null || die "docker not usable (try DOCKER=\"sudo docker\")"
RUN_HELP="$($DOCKER run --help 2>&1 || true)"
case "$RUN_HELP" in *--pull*) ;; *) die "docker run lacks --pull (Docker >= 20.10 required)" ;; esac
[ -z "$($DOCKER ps -aq --filter "name=^/${RUN_NAME}$")" ] || die "a container named $RUN_NAME already exists — remove it first"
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
$DOCKER inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$APP_CONTAINER" "$DB_CONTAINER" > "$OUT/containers-before.txt"

step "4. Runtime dependencies inside the image (no network, no install)"
$DOCKER run --rm --pull never --network none --entrypoint node "$APP_IMAGE" -e '
  const r = require;
  const v = { node: process.version, prismaClient: r("/app/node_modules/@prisma/client/package.json").version, exceljs: r("/app/node_modules/exceljs/package.json").version };
  console.log(JSON.stringify(v));
  const major = (s) => Number(String(s).replace(/^v/, "").split(".")[0]);
  if (major(v.node) !== 22 || major(v.prismaClient) !== 6 || major(v.exceljs) !== 4) { console.error("INCOMPATIBLE RUNTIME"); process.exit(1); }
  r("@prisma/client"); r("exceljs");
' || die "runtime dependency check failed"

step "5. Prisma client compatibility (generated client inside the image)"
$DOCKER run --rm --pull never --network none --entrypoint sh "$APP_IMAGE" -c '
  f=/app/node_modules/.prisma/client/schema.prisma
  [ -f "$f" ] || { echo "MISSING generated Prisma client"; exit 1; }
  rc=0
  for k in "model User " "model Department " "model Project " "model ProjectRequest " "model ProjectStatusDefinition " externalSourceId historicalImportFingerprint canonicalStatus; do
    if grep -q "$k" "$f"; then echo "OK      $k"; else echo "MISSING $k"; rc=1; fi
  done
  exit $rc' || die "the deployed Prisma client cannot serve this tool's queries"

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
  # --pull never + an image ID: the local image only, never pulled/built.
  $DOCKER run --rm --pull never --name "$RUN_NAME" \
    --network "$NET" --read-only --tmpfs /tmp:rw,size=64m \
    --cap-drop ALL --security-opt no-new-privileges --memory 768m --cpus 1 \
    --user "$(id -u):$(id -g)" -e HOME=/tmp -e NODE_ENV=production -e TZ=UTC \
    --env-file "$SECRETS/db.env" \
    -v "$W/tool:/app/hi-tool:ro" -v "$W/in:/in:ro" -v "$OUT:/out" \
    --entrypoint node "$APP_IMAGE" /app/hi-tool/project-list-dry-run.cjs \
    --confirm-database="$DB_NAME" --manifest=/in/manifest.json \
    --expected-migrations=/in/expected-migrations.txt "$@"
}

step "7. Preflight (read-only transaction; no data rows read)"
set +e
run_tool --preflight-only 2>&1 | redact | tee "$OUT/preflight.log"
PREFLIGHT_RC=${PIPESTATUS[0]}
set -e
[ "$PREFLIGHT_RC" -eq 0 ] || die "preflight failed (exit $PREFLIGHT_RC) — full dry run NOT started"
grep -q "PREFLIGHT PASSED" "$OUT/preflight.log" || die "preflight did not confirm success — full dry run NOT started"

step "8. Dry run (read-only transaction)"
set +e
run_tool --source=/in/ProjectList.xlsx --output=/out/dry-run.json --markdown=/out/dry-run.md 2>&1 | redact | tee "$OUT/run.log"
RUN_RC=${PIPESTATUS[0]}
set -e
[ "$RUN_RC" -eq 0 ] || die "dry run failed (exit $RUN_RC)"
[ -s "$OUT/dry-run.json" ] && [ -s "$OUT/dry-run.md" ] || die "dry-run reports were not written"

step "9. Post-run verification"
$DOCKER inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}} {{.RestartCount}}' "$APP_CONTAINER" "$DB_CONTAINER" > "$OUT/containers-after.txt"
diff -q "$OUT/containers-before.txt" "$OUT/containers-after.txt" >/dev/null || die "running containers changed during the run"
[ -z "$($DOCKER ps -aq --filter "name=^/${RUN_NAME}$")" ] || die "temporary container still present"
if grep -rqaiE 'postgres(ql)?://[^[:space:]:/@"'"'"']+:[^[:space:]@"'"'"']+@|DATABASE_URL=' "$OUT"; then die "a connection string was found in the output files"; fi
# The literal password must not appear anywhere in the outputs (checked, never printed).
if [ -n "${DB_PW:-}" ] && grep -rqF -- "$DB_PW" "$OUT"; then unset DB_PW; die "the database password was found in the output files"; fi
unset DB_PW
echo "OK: running containers untouched, temporary container gone, no credentials in outputs"
echo
echo "Reports: $OUT/dry-run.json  $OUT/dry-run.md  (logs: preflight.log, run.log)"
