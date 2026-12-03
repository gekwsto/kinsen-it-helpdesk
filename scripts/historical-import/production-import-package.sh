#!/usr/bin/env bash
# Historical import — PRODUCTION IMPORT package, Mac side. Builds the transfer
# package OUTSIDE the repository. Fails closed on any error. Builds nothing
# that runs automatically: the server script defaults to read-only PLAN.
#
# Usage (from the repository root, after the manifest commit):
#   bash scripts/historical-import/production-import-package.sh "<workbook.xlsx>" <expected sha256> <package dir> \
#     --skip-existing-rows=15,89 --skip-no-owner-rows=48,74,75,79,85 --expected-count=90
#
# Source provenance: the importer bundle is built from a `git archive` export
# of HEAD (never from the working tree). Packaging is refused unless every
# repository source esbuild bundles (discovered from its metafile — the full
# transitive set), plus this script, the server script, check-manifest.ts,
# tsconfig.json, package.json and package-lock.json, is tracked and identical
# to HEAD (no modified, staged or untracked file). The working-tree build must
# be byte-identical to the HEAD build. The package records the source commit
# and the git blob of every bundled source (in/source-commit.txt,
# in/bundle-sources.txt), both covered by SHA256SUMS.
#
# The manifest packaged is the COMMITTED authoritative manifest
# (scripts/historical-import/manifests/project-list-2026-11-23.json): it must
# be tracked and unmodified in git. Test runs only: --manifest=<path outside
# the repo> together with --allow-uncommitted-manifest.
#
# Package contents: the bundled importer, the server script, a byte-identical
# copy of the workbook, the manifest, batch.env (skip lists + approved batch
# size), the repository migration list and SHA256SUMS. Never credentials.
set -euo pipefail
umask 077

SRC="${1:?workbook path required}"
EXPECTED_SHA="${2:?expected workbook sha256 required}"
PKG="${3:?package directory required}"
shift 3
SKIP_EXISTING="" SKIP_NO_OWNER="" EXPECTED_COUNT="" MANIFEST_OVERRIDE="" ALLOW_UNCOMMITTED=0
for a in "$@"; do
  case "$a" in
    --skip-existing-rows=*) SKIP_EXISTING="${a#*=}" ;;
    --skip-no-owner-rows=*) SKIP_NO_OWNER="${a#*=}" ;;
    --expected-count=*) EXPECTED_COUNT="${a#*=}" ;;
    --manifest=*) MANIFEST_OVERRIDE="${a#*=}" ;;
    --allow-uncommitted-manifest) ALLOW_UNCOMMITTED=1 ;;
    *) echo "ABORT: unknown argument $a" >&2; exit 1 ;;
  esac
done

die() { echo "ABORT: $*" >&2; exit 1; }
rows_ok() { [[ "$1" =~ ^([0-9]+(,[0-9]+)*)?$ ]]; }
rows_ok "$SKIP_EXISTING" || die "--skip-existing-rows must be a comma-separated row list"
rows_ok "$SKIP_NO_OWNER" || die "--skip-no-owner-rows must be a comma-separated row list"
[[ "$EXPECTED_COUNT" =~ ^[1-9][0-9]*$ ]] || die "--expected-count=<approved batch size> is required"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[ -f "$REPO/prisma/schema.prisma" ] || die "run from a repository checkout"
[ -d "$(dirname "$PKG")" ] || die "parent directory of $PKG does not exist"
case "$(cd "$(dirname "$PKG")" && pwd)/$(basename "$PKG")/" in "$REPO"/*) die "the package directory must be OUTSIDE the repository" ;; esac
[ -f "$SRC" ] || die "workbook not found: $SRC"
[ ! -e "$PKG" ] && [ ! -e "$PKG.tgz" ] || die "$PKG or $PKG.tgz already exists — remove it first"
command -v git >/dev/null || die "git is required"
(cd "$REPO" && git rev-parse --verify HEAD >/dev/null 2>&1) || die "not a git checkout with a HEAD commit"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

ACTUAL_SHA="$(shasum -a 256 "$SRC" | cut -d' ' -f1)"
[ "$ACTUAL_SHA" = "$EXPECTED_SHA" ] || die "workbook sha256 is $ACTUAL_SHA, expected $EXPECTED_SHA"

AUTHORITATIVE="scripts/historical-import/manifests/project-list-2026-11-23.json"
if [ -n "$MANIFEST_OVERRIDE" ]; then
  [ "$ALLOW_UNCOMMITTED" = 1 ] || die "--manifest requires --allow-uncommitted-manifest (test runs only)"
  MANIFEST="$MANIFEST_OVERRIDE"
  MANIFEST_ORIGIN="override (NOT the committed manifest — test package)"
else
  MANIFEST="$REPO/$AUTHORITATIVE"
  (cd "$REPO" && git ls-files --error-unmatch "$AUTHORITATIVE" >/dev/null 2>&1) || die "the manifest is not tracked in git"
  (cd "$REPO" && git diff --quiet HEAD -- "$AUTHORITATIVE") || die "the manifest has uncommitted changes — commit the reviewed manifest first"
  MANIFEST_ORIGIN="committed $(cd "$REPO" && git log -1 --format=%h -- "$AUTHORITATIVE")"
fi
[ -f "$MANIFEST" ] || die "manifest not found: $MANIFEST"

# ── Source provenance ──
SOURCE_COMMIT="$(cd "$REPO" && git rev-parse HEAD)"
ENTRY="scripts/historical-import/project-list-import.ts"
ESBUILD_ARGS=(--bundle --platform=node --target=node22 --format=cjs --tsconfig=tsconfig.json
  --external:@prisma/client --external:.prisma/client --external:exceljs --log-level=warning)
# 1. The full transitive set of bundled sources, from esbuild's own metafile.
(cd "$REPO" && npx --no-install esbuild "$ENTRY" "${ESBUILD_ARGS[@]}" --metafile="$WORK/meta.json" --outfile="$WORK/worktree.cjs") || die "bundle build failed"
node -e 'for (const f of Object.keys(require(process.argv[1]).inputs).sort()) console.log(f)' "$WORK/meta.json" > "$WORK/inputs.txt"
grep -q "^$ENTRY\$" "$WORK/inputs.txt" || die "metafile does not list the importer entry point"
if grep -q '^node_modules/' "$WORK/inputs.txt"; then die "the bundle unexpectedly inlines node_modules code: $(grep '^node_modules/' "$WORK/inputs.txt" | tr '\n' ' ')"; fi
grep -v '^node_modules/' "$WORK/inputs.txt" > "$WORK/repo-inputs.txt"
{ cat "$WORK/repo-inputs.txt"; printf '%s\n' scripts/historical-import/production-import-package.sh scripts/historical-import/production-import-server.sh \
    scripts/historical-import/check-manifest.ts scripts/historical-import/read-source-rows.ts scripts/historical-import/manifest.ts \
    tsconfig.json package.json package-lock.json; } | sort -u > "$WORK/checked.txt"
# 2. Every one of them tracked and identical to HEAD (working tree AND index).
DIRTY=""
while IFS= read -r f; do
  if ! (cd "$REPO" && git ls-files --error-unmatch -- "$f" >/dev/null 2>&1); then DIRTY="$DIRTY untracked:$f"; continue; fi
  (cd "$REPO" && git diff --quiet HEAD -- "$f") || DIRTY="$DIRTY modified:$f"
done < "$WORK/checked.txt"
[ -z "$DIRTY" ] || die "importer sources differ from HEAD ($SOURCE_COMMIT) — commit them first:$DIRTY"
# 3. Build the packaged bundle from the committed revision itself.
mkdir -p "$WORK/head"
(cd "$REPO" && git archive "$SOURCE_COMMIT") | tar -x -C "$WORK/head"
ln -s "$REPO/node_modules" "$WORK/head/node_modules"
(cd "$WORK/head" && npx --no-install esbuild "$ENTRY" "${ESBUILD_ARGS[@]}" --outfile="$WORK/head.cjs") || die "bundle build from HEAD failed"
cmp -s "$WORK/head.cjs" "$WORK/worktree.cjs" || die "the bundle built from HEAD differs from the working-tree build — not reproducible"
echo "Importer source commit: $SOURCE_COMMIT ($(wc -l < "$WORK/repo-inputs.txt" | tr -d ' ') bundled repository sources, all identical to HEAD; bundle reproducible from HEAD)"

# Manifest must cover exactly the approved batch (offline check, no database).
(cd "$REPO" && node --import tsx scripts/historical-import/check-manifest.ts --source="$SRC" --manifest="$MANIFEST" \
  --skip-existing-rows="$SKIP_EXISTING" --skip-no-owner-rows="$SKIP_NO_OWNER" --expected-count="$EXPECTED_COUNT") || die "manifest does not match the approved batch"

mkdir -p "$PKG/tool" "$PKG/in"
chmod 700 "$PKG" "$PKG/tool" "$PKG/in"

cp "$WORK/head.cjs" "$PKG/tool/project-list-import.cjs"
echo "$SOURCE_COMMIT" > "$PKG/in/source-commit.txt"
(cd "$REPO" && while IFS= read -r f; do printf '%s  %s\n' "$(git rev-parse "$SOURCE_COMMIT:$f")" "$f"; done < "$WORK/repo-inputs.txt") > "$PKG/in/bundle-sources.txt"
UNEXPECTED="$(grep -o 'require("[^"]*")' "$PKG/tool/project-list-import.cjs" | sort -u | grep -vE 'require\("(@prisma/client|exceljs|crypto|fs|fs/promises|os|path)"\)' || true)"
[ -z "$UNEXPECTED" ] || die "bundle requires unexpected modules: $UNEXPECTED"

cp "$WORK/head/scripts/historical-import/production-import-server.sh" "$PKG/production-import-server.sh"
cp "$SRC" "$PKG/in/ProjectList.xlsx"
cp "$MANIFEST" "$PKG/in/manifest.json"
ls "$REPO/prisma/migrations" | grep -v '\.toml$' > "$PKG/in/expected-migrations.txt"
cat > "$PKG/in/batch.env" <<EOF
SKIP_EXISTING_ROWS=$SKIP_EXISTING
SKIP_NO_OWNER_ROWS=$SKIP_NO_OWNER
EXPECTED_COUNT=$EXPECTED_COUNT
EOF
echo "$MANIFEST_ORIGIN" > "$PKG/in/manifest-origin.txt"

[ "$(shasum -a 256 "$PKG/in/ProjectList.xlsx" | cut -d' ' -f1)" = "$EXPECTED_SHA" ] || die "workbook copy differs from source"
[ "$(shasum -a 256 "$SRC" | cut -d' ' -f1)" = "$EXPECTED_SHA" ] || die "source workbook changed"

(cd "$PKG" && shasum -a 256 production-import-server.sh tool/project-list-import.cjs in/ProjectList.xlsx in/manifest.json in/batch.env in/manifest-origin.txt in/expected-migrations.txt in/source-commit.txt in/bundle-sources.txt > SHA256SUMS)
if grep -rqaiE 'postgres(ql)?://[^[:space:]:/@"'"'"']+:[^[:space:]@"'"'"']+@' "$PKG"; then die "a credential-bearing connection string ended up in the package"; fi

TGZ="$PKG.tgz"
# Owner recorded as 0:0 — never the Mac account (uid 501). The server
# extracts with --no-same-owner and verifies ownership.
COPYFILE_DISABLE=1 tar -C "$(dirname "$PKG")" --uid 0 --gid 0 --uname root --gname root --numeric-owner -czf "$TGZ" "$(basename "$PKG")"
if tar -tvzf "$TGZ" | awk '{print $3" "$4}' | grep -vqE '^(0 0|root root)$'; then die "archive records a non-root owner"; fi
chmod 600 "$TGZ"

echo "Package: $TGZ"
echo "Manifest: $MANIFEST_ORIGIN"
echo "Importer source commit: $SOURCE_COMMIT"
echo "Batch: expected $EXPECTED_COUNT; SKIPPED_EXISTING rows [$SKIP_EXISTING]; SKIPPED_NO_OWNER rows [$SKIP_NO_OWNER]"
echo "SHA256SUMS:"; cat "$PKG/SHA256SUMS"
echo "Archive sha256: $(shasum -a 256 "$TGZ" | cut -d' ' -f1)"
