/**
 * Offline manifest check for an approved batch (no database access):
 *   - every skipped row (both lists) has NO manifest entry;
 *   - every other source row has EXACTLY ONE entry;
 *   - the batch (non-skipped rows) equals --expected-count;
 *   - no externalSourceId is used twice.
 * Used by production-import-package.sh before anything is packaged.
 *
 * Usage: node --import tsx scripts/historical-import/check-manifest.ts --source=<xlsx> --manifest=<json>
 *          --skip-existing-rows=<n,..> --skip-no-owner-rows=<n,..> --expected-count=<n>
 */
import { readProjectListRows } from "./read-source-rows";
import { loadManifest, findManifestEntries } from "./manifest";

const arg = (n: string) => process.argv.slice(2).find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const list = (n: string) => (arg(n) ?? "").split(",").map((t) => t.trim()).filter(Boolean).map(Number);

async function main() {
  const source = arg("source");
  const manifestPath = arg("manifest");
  const expected = Number(arg("expected-count"));
  if (!source || !manifestPath || !Number.isInteger(expected)) throw new Error("--source, --manifest and --expected-count are required");
  const skipped = new Set([...list("skip-existing-rows"), ...list("skip-no-owner-rows")]);
  const rows = await readProjectListRows(source);
  const manifest = await loadManifest(manifestPath);
  const problems: string[] = [];
  for (const n of skipped) if (!rows.some((r) => r.excelRow === n)) problems.push(`skipped row ${n} is not in the source`);
  let batch = 0;
  for (const r of rows) {
    const n = findManifestEntries(manifest, r).length;
    if (skipped.has(r.excelRow)) { if (n !== 0) problems.push(`skipped row ${r.excelRow} has ${n} manifest entr${n === 1 ? "y" : "ies"}`); continue; }
    batch++;
    if (n !== 1) problems.push(`row ${r.excelRow} "${r.title}" has ${n} manifest entries (expected exactly 1)`);
  }
  const ids = manifest.entries.map((e) => e.externalSourceId);
  if (new Set(ids).size !== ids.length) problems.push("duplicate externalSourceId in the manifest");
  if (batch !== expected) problems.push(`batch is ${batch} rows, expected ${expected}`);
  if (problems.length) { console.error(`MANIFEST CHECK FAILED:\n - ${problems.join("\n - ")}`); process.exit(1); }
  console.log(`MANIFEST CHECK PASSED: ${batch} batch rows each with exactly one id; ${skipped.size} skipped rows without id; ${manifest.entries.length} entries in total.`);
}

main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
