#!/bin/sh
# Tests for scan-forbidden.sh with SYNTHETIC files only (no real data, nothing from any image). Run: sh scripts/security/test-scan-forbidden.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
SCAN="$HERE/scan-forbidden.sh"
T="$(mktemp -d)"
trap 'chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"' EXIT INT TERM
FAILS=0
ok()   { echo "ok   - $1"; }
bad()  { echo "FAIL - $1"; FAILS=$((FAILS + 1)); }
mk()   { mkdir -p "$(dirname "$1")"; printf 'synthetic\n' > "$1"; }

# --- 1. a clean tree passes ---------------------------------------------------------------------------------------------------
C="$T/clean"
mk "$C/app/page.tsx"; mk "$C/lib/x.ts"; mk "$C/public/logo.webp"; mk "$C/public/uploads/.gitkeep"; mk "$C/storage/uploads/.gitkeep"
mk "$C/prisma/schema.prisma"; mk "$C/prisma/migrations/20260101000000_init/migration.sql"; mk "$C/prisma/migrations/x/backfill.sql"
mk "$C/.env.example"; mk "$C/node_modules/pkg/test/fixture.pem"; mk "$C/node_modules/pkg/.env"; mk "$C/node_modules/pkg/a.tgz"
mk "$C/.next/cache/webpack/0.pack.gz"
OUT="$(sh "$SCAN" --root "$C")"; RC=$?
[ "$RC" -eq 0 ] && ok "clean tree exits 0" || bad "clean tree exits 0 (got $RC)"
echo "$OUT" | grep -q 'RESULT	status=PASS' && ok "clean tree RESULT PASS" || bad "clean tree RESULT PASS"
echo "$OUT" | grep -q '^FORBIDDEN' && bad "clean tree has no FORBIDDEN lines" || ok "clean tree has no FORBIDDEN lines"

# --- 2. every rule fires, and no base name is ever printed -----------------------------------------------------------------------
D="$T/dirty"
mk "$D/app/page.tsx"
mk "$D/synthetic_before_fix_20990101.sql"                       # file:sql-outside-migrations
mk "$D/synthetic_before_reset_20990101.dump"                    # file:db-dump-or-backup
mk "$D/scripts/old.bak"                                         # file:db-dump-or-backup
mk "$D/backups/cutover-x/synthetic-db.dump"                     # data-dir:backups (dir rule wins over file rule)
mk "$D/legacy-migration-final/123/Synthetic Person Lease List.xlsx"   # data-dir:legacy-migration
mk "$D/legacy-migration/9/Synthetic Person Mail.msg"
mk "$D/storage/uploads/abc/Synthetic Person CV.pdf"            # data-dir:uploads
mk "$D/ops-output/pre.dump"                                     # data-dir:ops-output
mk "$D/recovery-artifacts/r/x.txt"                              # data-dir:recovery-artifacts
mk "$D/.env"; mk "$D/.env.production"                           # file:env (x2)
mk "$D/certs/synthetic.key"; mk "$D/id_ed25519"                 # file:key-material
mk "$D/data/synthetic.sqlite"                                   # file:database
mk "$D/exports/Synthetic Person Export.csv"                     # file:office-or-mail-doc
mk "$D/ctx.tar.gz"                                              # file:archive
mk "$D/npm-debug.log"                                           # file:log
mk "$D/reports/migration-report-1.json"                         # dir:reports-at-root
mk "$D/node_modules/pkg/sql/schema.sql"                         # file:sql-outside-migrations (data rules apply in node_modules)
mk "$D/a/b/c/d/deep-secret.pem"                                 # file:key-material, where truncated
OUT="$(sh "$SCAN" --root "$D")"; RC=$?
[ "$RC" -eq 1 ] && ok "dirty tree exits 1" || bad "dirty tree exits 1 (got $RC)"
for r in data-dir:legacy-migration data-dir:backups data-dir:uploads data-dir:ops-output data-dir:recovery-artifacts \
         file:sql-outside-migrations file:db-dump-or-backup file:env file:key-material file:database file:office-or-mail-doc \
         file:archive file:log dir:reports-at-root; do
  echo "$OUT" | grep -q "rule=$r	" && ok "rule $r fires" || bad "rule $r fires"
done
echo "$OUT" | grep -q "rule=data-dir:legacy-migration	where=$D/legacy-migration-final/	files=1	" && ok "legacy dir aggregated at the dir" || bad "legacy dir aggregated at the dir"
echo "$OUT" | grep -q "rule=file:key-material	where=$D/a/b/.../	files=1" && ok "deep path truncated at depth 2" || bad "deep path truncated at depth 2"
echo "$OUT" | grep -q "rule=file:env	where=$D/	files=2	" && ok ".env and .env.production counted, .env.example ignored" || bad "env count"
echo "$OUT" | grep -q "rule=data-dir:backups	where=$D/backups/	files=1	" && ok "dump inside backups/ reported once (dir rule)" || bad "dump inside backups/ reported once"
echo "$OUT" | grep -qE 'Synthetic|synthetic_before|deep-secret|Lease|migration-report-1|cutover-x' \
  && bad "output never contains a base name or a name below a data dir" || ok "output never contains a base name or a name below a data dir"
echo "$OUT" | grep -q "RESULT	status=FAIL	roots=1	scanned_files=21	forbidden_files=20	" && ok "RESULT counts (21 scanned, 20 forbidden)" || bad "RESULT counts: $(echo "$OUT" | grep RESULT)"
OUTQ="$(sh "$SCAN" --root "$D" --quiet)"
[ "$(echo "$OUTQ" | grep -c '^FORBIDDEN')" -eq 0 ] && echo "$OUTQ" | grep -q 'status=FAIL' && ok "--quiet prints only ROOT/RESULT" || bad "--quiet"

# --- 3. package-manager files of the base image are exempt from the non-data rules, but never from the data rules -------------
O="$T/os"
mk "$O/var/cache/apk/APKINDEX.0000.tar.gz"; mk "$O/var/log/apk.log"; mk "$O/root/.npm/_logs/debug-0.log"; mk "$O/etc/ssl/cert.pem"
mk "$O/usr/local/lib/node_modules/npm/x.zip"; mk "$O/app/server.js"
OUT="$(sh "$SCAN" --root "$O")"; RC=$?
[ "$RC" -eq 0 ] && ok "apk/npm/OS artefacts are not findings" || bad "apk/npm/OS artefacts are not findings (got $RC): $(echo "$OUT" | grep FORBIDDEN)"
mk "$O/var/log/app.log"; mk "$O/root/.npm/_logs/old.dump"; mk "$O/root/notes.csv"
OUT="$(sh "$SCAN" --root "$O")"; RC=$?
echo "$OUT" | grep -q "rule=file:log	where=$O/var/log/	files=1	" && echo "$OUT" | grep -q "rule=file:db-dump-or-backup" \
  && echo "$OUT" | grep -q "rule=file:office-or-mail-doc	where=$O/root/" && [ "$RC" -eq 1 ] \
  && ok "other logs, dumps in npm dirs and documents in /root are still findings" || bad "exemptions are narrow (got $RC)"

mk "$O/app/reports/run-report.json"
OUT="$(sh "$SCAN" --root "$O")"
echo "$OUT" | grep -q "rule=dir:reports-at-root	where=$O/app/reports/	files=1" && ok "reports/ under the image WORKDIR /app is found from root /" || bad "reports/ under app/"

# --- 4. multiple roots, error and incomplete states -------------------------------------------------------------------------------
OUT="$(sh "$SCAN" --root "$C" --root "$D" --quiet)"; RC=$?
[ "$RC" -eq 1 ] && echo "$OUT" | grep -q 'roots=2' && ok "two roots aggregated" || bad "two roots aggregated (rc $RC)"
mkdir -p "$T/empty"
sh "$SCAN" --root "$T/empty" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && ok "empty root is an ERROR (nothing scanned is never a PASS)" || bad "empty root ERROR (got $RC)"
sh "$SCAN" --root "$T/does-not-exist" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ] && ok "missing root is an ERROR" || bad "missing root ERROR (got $RC)"
if [ "$(id -u)" -ne 0 ]; then
  mk "$C/locked/x.txt"; chmod 000 "$C/locked"
  OUT="$(sh "$SCAN" --root "$C")"; RC=$?
  chmod 700 "$C/locked"
  [ "$RC" -eq 3 ] && echo "$OUT" | grep -q 'status=INCOMPLETE.*unreadable_dirs=1' && ok "unreadable dir gives INCOMPLETE (3)" || bad "INCOMPLETE (got $RC)"
fi
sh "$SCAN" --bogus >/dev/null 2>&1; [ $? -eq 2 ] && ok "unknown argument exits 2" || bad "unknown argument exits 2"

echo "---"
if [ "$FAILS" -eq 0 ]; then echo "all scanner tests passed"; exit 0; else echo "$FAILS scanner test(s) failed"; exit 1; fi
