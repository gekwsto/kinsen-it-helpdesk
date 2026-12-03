#!/usr/bin/env bash
# Historical import — production READ-ONLY dry run, Mac side: builds the
# transfer package OUTSIDE the repository. Fails closed on any error.
#
# Usage (from the repository root):
#   bash scripts/historical-import/production-dry-run-package.sh "<workbook.xlsx>" <expected sha256> <package dir>
#
# The package contains: the bundled tool, the server script, a byte-identical
# copy of the workbook, the existing manifest (read-only input), the list of
# repository migrations (informational comparison) and SHA256SUMS.
# It never contains credentials. The source workbook is only read.
set -euo pipefail
umask 077

SRC="${1:?workbook path required}"
EXPECTED_SHA="${2:?expected workbook sha256 required}"
PKG="${3:?package directory required}"

die() { echo "ABORT: $*" >&2; exit 1; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[ -f "$REPO/prisma/schema.prisma" ] || die "run from a repository checkout"
[ -d "$(dirname "$PKG")" ] || die "parent directory of $PKG does not exist"
case "$(cd "$(dirname "$PKG")" && pwd)/$(basename "$PKG")/" in "$REPO"/*) die "the package directory must be OUTSIDE the repository" ;; esac
[ -f "$SRC" ] || die "workbook not found: $SRC"
[ ! -e "$PKG" ] || die "$PKG already exists — remove it first"

ACTUAL_SHA="$(shasum -a 256 "$SRC" | cut -d' ' -f1)"
[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || die "workbook sha256 is $ACTUAL_SHA, expected $EXPECTED_SHA"

mkdir -p "$PKG/tool" "$PKG/in"
chmod 700 "$PKG" "$PKG/tool" "$PKG/in"

(cd "$REPO" && npx --no-install esbuild scripts/historical-import/project-list-dry-run.ts --bundle \
  --platform=node --target=node22 --format=cjs --tsconfig=tsconfig.json \
  --external:@prisma/client --external:.prisma/client --external:exceljs \
  --log-level=warning --outfile="$PKG/tool/project-list-dry-run.cjs")

# Only these runtime modules may be required by the bundle (all present in the app image).
UNEXPECTED="$(grep -o 'require("[^"]*")' "$PKG/tool/project-list-dry-run.cjs" | sort -u | grep -vE 'require\("(@prisma/client|exceljs|fs|fs/promises|os|path)"\)' || true)"
[ -z "$UNEXPECTED" ] || die "bundle requires unexpected modules: $UNEXPECTED"

cp "$REPO/scripts/historical-import/production-dry-run-server.sh" "$PKG/production-dry-run-server.sh"
cp "$SRC" "$PKG/in/ProjectList.xlsx"
cp "$REPO/scripts/historical-import/manifests/project-list-2026-11-23.json" "$PKG/in/manifest.json"
ls "$REPO/prisma/migrations" | grep -v '\.toml$' > "$PKG/in/expected-migrations.txt"

[ "$(shasum -a 256 "$PKG/in/ProjectList.xlsx" | cut -d' ' -f1)" = "$EXPECTED_SHA" ] || die "workbook copy differs from source"
[ "$(shasum -a 256 "$SRC" | cut -d' ' -f1)" = "$EXPECTED_SHA" ] || die "source workbook changed"

(cd "$PKG" && shasum -a 256 production-dry-run-server.sh tool/project-list-dry-run.cjs in/ProjectList.xlsx in/manifest.json in/expected-migrations.txt > SHA256SUMS)
# A real credential-bearing URL (user:password@) — code that merely mentions the scheme never matches.
if grep -rqaiE 'postgres(ql)?://[^[:space:]:/@"'"'"']+:[^[:space:]@"'"'"']+@' "$PKG"; then die "a credential-bearing connection string ended up in the package"; fi

TGZ="$PKG.tgz"
[ ! -e "$TGZ" ] || die "$TGZ already exists — remove it first"
# Owner/group recorded as 0:0 (root), never the Mac account (uid 501, which
# would surface as a foreign numeric owner when extracted with sudo on Ubuntu).
# The server side additionally extracts with --no-same-owner (see the runbook).
COPYFILE_DISABLE=1 tar -C "$(dirname "$PKG")" --uid 0 --gid 0 --uname root --gname root --numeric-owner -czf "$TGZ" "$(basename "$PKG")"
if tar -tvzf "$TGZ" | awk '{print $3" "$4}' | grep -vqE '^(0 0|root root)$'; then die "archive records a non-root owner"; fi
chmod 600 "$TGZ"

echo "Package: $TGZ"
echo "SHA256SUMS:"; cat "$PKG/SHA256SUMS"
echo "Archive sha256: $(shasum -a 256 "$TGZ" | cut -d' ' -f1)"
