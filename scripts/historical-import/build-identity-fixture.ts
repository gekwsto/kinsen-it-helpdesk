/**
 * Rebuilds a "Project List" workbook containing exactly the identity columns
 * (Τίτλος, Team, Expected Start Date) of every entry in a manifest, with all
 * other mandatory columns present but empty. For regression tests of
 * manifest identity when the original export is not available. Reads the
 * manifest only — never writes it. Output must be outside the repository.
 *
 * Usage: node --import tsx scripts/historical-import/build-identity-fixture.ts --manifest=<json> --output=<xlsx>
 */
import ExcelJS from "exceljs";
import path from "path";
import { loadManifest } from "./manifest";

const HEADERS = ["Ενεργό", "Τίτλος", "Group/Parent", "Status", "Team", "Team's Owner", "Expected Start Date", "Expected Finish Date", "Actual Start Date", "Actual Finish Date", "Total Days", "Project Owner", "Ticket ID", "Zoho Link", "Audiences", "Responsible People", "Feedback(s) User(s)"];
const arg = (n: string) => process.argv.slice(2).find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

async function main() {
  const manifestPath = arg("manifest");
  const output = arg("output");
  if (!manifestPath || !output) throw new Error("--manifest and --output are required");
  const repoRoot = path.resolve(__dirname, "..", "..");
  if (path.resolve(output).startsWith(repoRoot + path.sep)) throw new Error("output must be outside the repository");
  const manifest = await loadManifest(manifestPath);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Project List");
  ws.addRow(HEADERS);
  for (const e of manifest.entries) {
    const k = e.naturalKey;
    ws.addRow(HEADERS.map((h) => (h === "Τίτλος" ? k.title : h === "Team" ? k.team : h === "Expected Start Date" ? (k.expectedStartDate ? new Date(k.expectedStartDate) : null) : null)));
  }
  await wb.xlsx.writeFile(output);
  console.log(`Identity fixture with ${manifest.entries.length} rows written to ${output}`);
}

main().catch((e) => { console.error(String(e?.message ?? e)); process.exit(1); });
