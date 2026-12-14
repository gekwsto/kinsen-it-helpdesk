#!/bin/sh
# scan-forbidden.sh - find data/secret files that must never be inside an image or a build context.
#
# PRIVACY CONTRACT (do not weaken):
#   * prints ONLY aggregated locations (directory paths, truncated), file counts, byte totals and counts per file extension;
#   * never prints a file's base name (attachment and dump names can contain personal names);
#   * never opens, reads, hashes or copies a file's contents (it only lists names and sizes with find/stat).
#
# Works with busybox (alpine images: find, stat, awk, sort) and with GNU coreutils/findutils.
#
# Usage:
#   sh scan-forbidden.sh [--root DIR]... [--depth N] [--quiet]
#     --root DIR   directory to scan (repeatable, default "/"); /proc, /sys, /dev and other filesystems (-xdev) are skipped
#     --depth N    show at most N directory levels below the scan root in "where=" (default 2); deeper levels become "..."
#     --quiet      print only the ROOT and RESULT lines
#
#   Inside an image (no network, nothing mounted, nothing copied out) - see scan-image.sh:
#     docker run --rm -i --network none --pull never --log-driver none --cap-drop ALL --cap-add DAC_READ_SEARCH \
#       --read-only --tmpfs /tmp --entrypoint sh IMAGE -s -- --root / < scan-forbidden.sh
#   At build time (see Dockerfile):
#     RUN --mount=type=bind,source=scripts/security/scan-forbidden.sh,target=/tmp/scan.sh sh /tmp/scan.sh --root /app
#
# Exit codes: 0 = clean, 1 = forbidden content found, 2 = usage or scan error, 3 = scan incomplete (unreadable directories).
#
# Rules (a file is reported under the FIRST rule that matches; paths are matched case-insensitively):
#   data-dir:legacy-migration   any directory named legacy-migration*
#   data-dir:backups            any directory named backup, backups, db-backups, dumps
#   data-dir:uploads            any directory named uploads that holds a file other than .gitkeep
#   data-dir:ops-output         any directory named ops-output (operational exports, e.g. pg_dump output)
#   data-dir:recovery-artifacts any directory named recovery-artifacts
#   file:sql-outside-migrations *.sql anywhere except below prisma/migrations/
#   file:db-dump-or-backup      *.dump *.pgdump *.bak *.backup
#   -- the rules below are NOT applied inside third-party trees: node_modules/, the OS trees usr/ lib/ lib64/ bin/ sbin/ etc/, and the
#      package-manager files var/cache/apk/ var/lib/apk/ var/log/apk.log root/.npm/_logs/ root/.npm/_cacache/ (base image / npm):
#   file:archive                *.tar *.tar.* *.tgz *.zip *.7z *.rar
#   file:env                    .env* (except .env.example / .env.sample / .env.template)
#   file:key-material           *.pem *.key *.p12 *.pfx *.jks *.keystore id_rsa* id_dsa* id_ecdsa* id_ed25519*
#   file:database               *.sqlite *.sqlite3 *.db
#   file:office-or-mail-doc     *.xlsx *.xls *.docx *.doc *.pptx *.odt *.ods *.msg *.eml *.pst *.ost *.csv
#   file:log                    *.log
#   dir:reports-at-root         anything below a reports/ directory directly under the scan root or under its app/ (image WORKDIR /app)
set -u

ROOTS=""
DEPTH=2
QUIET=0
NL='
'
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "scan-forbidden: --root needs a value" >&2; exit 2; }; ROOTS="$ROOTS$NL$2"; shift 2 ;;
    --depth) [ $# -ge 2 ] || { echo "scan-forbidden: --depth needs a value" >&2; exit 2; }; DEPTH="$2"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    -h|--help) echo "usage: scan-forbidden.sh [--root DIR]... [--depth N] [--quiet]  (rules and privacy contract: see file header)"; exit 0 ;;
    *) echo "scan-forbidden: unknown argument (see --help)" >&2; exit 2 ;;
  esac
done
[ -n "$ROOTS" ] || ROOTS="$NL/"
case "$DEPTH" in ''|*[!0-9]*) echo "scan-forbidden: --depth must be a number" >&2; exit 2 ;; esac

AWK_PROG='
function where(comp, k, isdir,   s, j, lim) {
  # comp[1..k] = original-case path components below ROOT; show at most DEPTH of them, never a file base name.
  s = (ROOT == "/") ? "" : ROOT
  lim = (k < DEPTH) ? k : DEPTH
  for (j = 1; j <= lim; j++) s = s "/" comp[j]
  if (k > DEPTH) { if (isdir) s = s "/.../" comp[k]; else s = s "/..." }
  return s "/"
}
{
  line = $0; i = index(line, "|"); if (i == 0) next
  size = substr(line, 1, i - 1) + 0; path = substr(line, i + 1)
  scanned++
  if (ROOT == "/") rel = substr(path, 2)
  else if (index(path, ROOT "/") == 1) rel = substr(path, length(ROOT) + 2)
  else rel = path
  lp = tolower(rel)
  n = split(rel, comp, "/"); split(lp, lc, "/")
  base = lc[n]
  ext = ""; if (match(base, /\.[a-z0-9]+$/)) ext = substr(base, RSTART + 1)
  third = (lp ~ /(^|\/)node_modules\// || lp ~ /^(usr|lib|lib64|bin|sbin|etc|var\/cache\/apk|var\/lib\/apk|root\/\.npm\/_logs|root\/\.npm\/_cacache)\// || lp == "var/log/apk.log")
  rule = ""; w = ""
  for (k = 1; k < n; k++) {
    c = lc[k]
    if (c ~ /^legacy-migration/) rule = "data-dir:legacy-migration"
    else if (c == "backups" || c == "backup" || c == "db-backups" || c == "dumps") rule = "data-dir:backups"
    else if (c == "uploads" && base != ".gitkeep") rule = "data-dir:uploads"
    else if (c == "ops-output") rule = "data-dir:ops-output"
    else if (c == "recovery-artifacts") rule = "data-dir:recovery-artifacts"
    if (rule != "") { w = where(comp, k, 1); break }
  }
  if (rule == "") {
    if (ext == "sql" && lp !~ /(^|\/)prisma\/migrations\//) rule = "file:sql-outside-migrations"
    else if (ext ~ /^(dump|pgdump|bak|backup)$/) rule = "file:db-dump-or-backup"
    else if (!third) {
      if (base ~ /\.tar(\.[a-z0-9]+)?$/ || ext ~ /^(tgz|zip|7z|rar)$/) rule = "file:archive"
      else if (base ~ /^\.env/ && base !~ /^\.env\.(example|sample|template)$/) rule = "file:env"
      else if (ext ~ /^(pem|key|p12|pfx|jks|keystore)$/ || base ~ /^id_(rsa|dsa|ecdsa|ed25519)/) rule = "file:key-material"
      else if (ext ~ /^(sqlite|sqlite3|db)$/) rule = "file:database"
      else if (ext ~ /^(xlsx|xls|docx|doc|pptx|odt|ods|msg|eml|pst|ost|csv)$/) rule = "file:office-or-mail-doc"
      else if (ext == "log") rule = "file:log"
      else if ((n > 1 && lc[1] == "reports") || (n > 2 && lc[1] == "app" && lc[2] == "reports")) rule = "dir:reports-at-root"
    }
    if (rule != "") w = where(comp, n - 1, 0)
  }
  if (rule == "") next
  key = rule "\t" w
  files[key]++; bytes[key] += size
  e = (ext == "") ? "(none)" : ext
  te[key SUBSEP e]++
  tf++; tb += size
}
END {
  groups = 0
  for (key in files) {
    groups++
    t = ""
    for (ke in te) { split(ke, p, SUBSEP); if (p[1] == key) { if (t != "") t = t ","; t = t p[2] ":" te[ke] } }
    split(key, kk, "\t")
    if (!QUIET) printf "FORBIDDEN\trule=%s\twhere=%s\tfiles=%d\tbytes=%.0f\ttypes=%s\n", kk[1], kk[2], files[key], bytes[key], t
  }
  printf "ROOT\troot=%s\tscanned_files=%d\tforbidden_groups=%d\tforbidden_files=%d\tforbidden_bytes=%.0f\n", ROOT, scanned + 0, groups, tf + 0, tb + 0
}'

ERRF="$(mktemp 2>/dev/null)" || ERRF=""
STATUS=0
ALL=""
OLDIFS="$IFS"
IFS="$NL"
for ROOT in $ROOTS; do
  IFS="$OLDIFS"
  [ -n "$ROOT" ] || { IFS="$NL"; continue; }
  if [ ! -d "$ROOT" ]; then echo "scan-forbidden: not a directory (skipped)" >&2; STATUS=2; IFS="$NL"; continue; fi
  R="${ROOT%/}"; [ -n "$R" ] || R="/"
  # Names and sizes only ("<bytes>|<path>"). find errors (unreadable directories) are counted, never printed.
  if [ -n "$ERRF" ]; then
    OUT="$(find "$R" -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -exec stat -c '%s|%n' {} + 2>>"$ERRF" |
           awk -v ROOT="$R" -v DEPTH="$DEPTH" -v QUIET="$QUIET" "$AWK_PROG")"
  else
    OUT="$(find "$R" -xdev \( -path /proc -o -path /sys -o -path /dev \) -prune -o -type f -exec stat -c '%s|%n' {} + 2>/dev/null |
           awk -v ROOT="$R" -v DEPTH="$DEPTH" -v QUIET="$QUIET" "$AWK_PROG")"
  fi
  ALL="$ALL$NL$OUT"
  IFS="$NL"
done
IFS="$OLDIFS"

printf '%s\n' "$ALL" | grep -v '^$' | sort
UNREADABLE=0
if [ -n "$ERRF" ]; then UNREADABLE=$(grep -c . "$ERRF" 2>/dev/null || true); rm -f "$ERRF"; fi
[ -n "$UNREADABLE" ] || UNREADABLE=0

# Verdict from the ROOT lines (aggregates only).
SUMS=$(printf '%s\n' "$ALL" | awk -F'\t' '$1 == "ROOT" {
    for (i = 2; i <= NF; i++) { split($i, kv, "="); v[kv[1]] = kv[2] }
    roots++; scanned += v["scanned_files"]; ff += v["forbidden_files"]; fb += v["forbidden_bytes"]; if (v["scanned_files"] == 0) empty++
  } END { printf "%d %d %d %.0f %d\n", roots, scanned, ff, fb, empty }')
set -- $SUMS
ROOTS_N=${1:-0}; SCANNED=${2:-0}; FF=${3:-0}; FB=${4:-0}; EMPTY=${5:-0}

if [ "$STATUS" -eq 2 ] || [ "$ROOTS_N" -eq 0 ] || [ "$EMPTY" -gt 0 ]; then RES=ERROR; CODE=2
elif [ "$FF" -gt 0 ]; then RES=FAIL; CODE=1
elif [ "$UNREADABLE" -gt 0 ]; then RES=INCOMPLETE; CODE=3
else RES=PASS; CODE=0
fi
printf 'RESULT\tstatus=%s\troots=%s\tscanned_files=%s\tforbidden_files=%s\tforbidden_bytes=%s\tunreadable_dirs=%s\n' \
  "$RES" "$ROOTS_N" "$SCANNED" "$FF" "$FB" "$UNREADABLE"
exit "$CODE"
