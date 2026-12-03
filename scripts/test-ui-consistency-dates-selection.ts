/**
 * Global UI consistency — shared date formatting and selection ordering.
 *
 *  1. Canonical formatters (lib/utils.ts): dd/MM/yyyy, dd/MM/yyyy HH:mm,
 *     24-hour HH:mm; null / undefined / invalid → "—"; Date, ISO string
 *     and epoch number inputs.
 *  2. Date-only stability: formatDateOnly shows the stored UTC calendar
 *     day under UTC, Europe/Athens and America/New_York (incl. DST days).
 *  3. Date picker text (lib/date-input-format.ts): ISO ⇄ dd/MM/yyyy,
 *     strict calendar validation (31/02, 29/02 non-leap), separators,
 *     pasted ISO, never a Date object / time zone shift.
 *  4. Selection ordering (lib/selection-order.ts): selected first, stable
 *     order inside each group; case-insensitive search over several fields.
 *  5. Excel export (lib/services/project-export-service.ts): date cells are
 *     NATIVE Excel dates with dd/mm/yyyy / dd/mm/yyyy hh:mm number formats.
 *  6. Source-level guards: no locale-dependent toLocale*String in UI
 *     date rendering; no native <input type="date"> outside the shared
 *     DateInput; no selected-first exception (ordinal lists included);
 *     Members lists are searchable (SearchableCheckList) in Project Setup
 *     and on the Project edit page.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-ui-consistency-dates-selection.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import ExcelJS from "exceljs";
import { formatDate, formatDateOnly, formatDateTime, formatTime, DATE_FORMAT, DATE_TIME_FORMAT, TIME_FORMAT, EMPTY_DATE } from "@/lib/utils";
import { formatIsoDateForInput, parseDateInput } from "@/lib/date-input-format";
import { orderSelectedFirst, matchesSearch } from "@/lib/selection-order";
import { buildProjectsListWorkbook } from "@/lib/services/project-export-service";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function walk(dir: string, out: string[] = []): Promise<string[]> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (/\.(tsx|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

async function main() {
  console.log("\n=== 1. Canonical formatters ===\n");
  check("Format constants are dd/MM/yyyy, dd/MM/yyyy HH:mm, HH:mm", DATE_FORMAT === "dd/MM/yyyy" && DATE_TIME_FORMAT === "dd/MM/yyyy HH:mm" && TIME_FORMAT === "HH:mm");
  const local = new Date(2026, 2, 5, 14, 7); // 5 Mar 2026 14:07 local
  check("formatDate(Date) → 05/03/2026", formatDate(local) === "05/03/2026", formatDate(local));
  check("formatDateTime(Date) → 05/03/2026 14:07 (24-hour)", formatDateTime(local) === "05/03/2026 14:07", formatDateTime(local));
  check("formatTime(Date) → 14:07 (no AM/PM)", formatTime(local) === "14:07", formatTime(local));
  check("formatDateTime accepts an ISO string and an epoch number", formatDateTime(local.toISOString()) === "05/03/2026 14:07" && formatDateTime(local.getTime()) === "05/03/2026 14:07");
  const late = new Date(2026, 11, 31, 23, 59);
  check("formatDateTime 23:59 stays 23:59 (not 11:59 PM)", formatDateTime(late) === "31/12/2026 23:59", formatDateTime(late));
  for (const bad of [null, undefined, "", "not-a-date", Number.NaN, new Date("x")] as const) {
    const out = [formatDate(bad as never), formatDateOnly(bad as never), formatDateTime(bad as never), formatTime(bad as never)];
    check(`Null/invalid input ${JSON.stringify(String(bad))} → "${EMPTY_DATE}" everywhere, never "Invalid Date"/throw`, out.every((o) => o === EMPTY_DATE), JSON.stringify(out));
  }

  console.log("\n=== 2. Date-only stability across server time zones ===\n");
  const originalTz = process.env.TZ;
  const shown: string[] = [];
  for (const zone of ["UTC", "Europe/Athens", "America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    process.env.TZ = zone;
    shown.push([formatDateOnly("2027-03-14T00:00:00.000Z"), formatDateOnly("2027-03-28T00:00:00.000Z"), formatDateOnly(new Date("2026-12-31T00:00:00.000Z"))].join("|"));
  }
  process.env.TZ = originalTz;
  check("formatDateOnly shows the stored calendar day identically in UTC-11 … UTC+14 (incl. DST days)", new Set(shown).size === 1 && shown[0] === "14/03/2027|28/03/2027|31/12/2026", JSON.stringify(shown));

  console.log("\n=== 3. Date picker text ⇄ ISO value ===\n");
  check("formatIsoDateForInput('2026-03-05') → 05/03/2026", formatIsoDateForInput("2026-03-05") === "05/03/2026");
  check("formatIsoDateForInput('' / null / garbage) → ''", formatIsoDateForInput("") === "" && formatIsoDateForInput(null) === "" && formatIsoDateForInput("05/03/2026") === "");
  check("parseDateInput('05/03/2026') → 2026-03-05", parseDateInput("05/03/2026") === "2026-03-05");
  check("parseDateInput('5/3/2026', '05.03.2026', '05-03-2026') → 2026-03-05", ["5/3/2026", "05.03.2026", "05-03-2026", " 05/03/2026 "].every((t) => parseDateInput(t) === "2026-03-05"));
  check("parseDateInput accepts a pasted ISO date", parseDateInput("2026-03-05") === "2026-03-05");
  check("parseDateInput rejects impossible dates (31/02, 29/02/2027, 00/01, 32/01, 01/13)", ["31/02/2026", "29/02/2027", "00/01/2026", "32/01/2026", "01/13/2026"].every((t) => parseDateInput(t) === null));
  check("parseDateInput accepts 29/02 in leap years (2028, 2000)", parseDateInput("29/02/2028") === "2028-02-29" && parseDateInput("29/02/2000") === "2000-02-29");
  check("parseDateInput rejects partial / US-style text (03/05 ambiguous not guessed as M/d — dd/MM wins)", parseDateInput("05/03") === null && parseDateInput("2026/03") === null && parseDateInput("03/25/2026") === null);
  for (const zone of ["UTC", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
    process.env.TZ = zone;
    check(`[TZ=${zone}] round-trip 31/12/2026 → ISO → display is lossless`, formatIsoDateForInput(parseDateInput("31/12/2026")) === "31/12/2026");
  }
  process.env.TZ = originalTz;

  console.log("\n=== 4. Selected-first ordering and search ===\n");
  const items = ["Delta", "alpha", "Charlie", "Bravo", "Echo"].map((n, i) => ({ id: String(i), name: n }));
  const sel = new Set(["3", "0"]); // Bravo, Delta
  const { selected, available, ordered } = orderSelectedFirst(items, (i) => sel.has(i.id));
  check("Selected items come first, keeping their original relative order (Delta before Bravo)", selected.map((i) => i.name).join(",") === "Delta,Bravo");
  check("Unselected items keep their original order", available.map((i) => i.name).join(",") === "alpha,Charlie,Echo");
  check("ordered = selected ++ available; nothing dropped or duplicated", ordered.map((i) => i.name).join(",") === "Delta,Bravo,alpha,Charlie,Echo" && ordered.length === items.length);
  check("No selection → original order untouched", orderSelectedFirst(items, () => false).ordered.map((i) => i.name).join(",") === items.map((i) => i.name).join(","));
  check("matchesSearch is case-insensitive and contains-based", matchesSearch("ALP", ["alpha"]) && matchesSearch("pha", ["Alpha"]));
  check("matchesSearch searches every field (name/email/company/department)", matchesSearch("kinsen", ["Maria", "maria@x.gr", "Kinsen SA", "IT"]) && matchesSearch("it", ["Maria", null, undefined, "IT"]));
  check("matchesSearch: empty / whitespace query matches everything; no match → false", matchesSearch("", ["x"]) && matchesSearch("   ", ["x"]) && !matchesSearch("zzz", ["alpha", null]));

  console.log("\n=== 5. Excel export — native dates with canonical number formats ===\n");
  const row = {
    title: "UI-CONSISTENCY", status: "Planning", priority: "MEDIUM", origin: "Manual", departmentName: "IT", workspaceNames: [], owners: [], members: [],
    activitiesCount: 0, progress: 0, overdue: false,
    expectedStartDate: new Date("2026-03-05T00:00:00.000Z"), expectedFinishDate: null, startDate: new Date("2026-03-06T00:00:00.000Z"), endDate: null,
    facilitiesCompany: null, facilitiesLocation: null, facilitiesStartQuarter: null, facilitiesStartYear: null, facilitiesEndQuarter: null, facilitiesEndYear: null,
    facilitiesCategory: null, facilitiesEstimatedCost: null, facilitiesEstimatedCostNotes: null, facilitiesActualCost: null, facilitiesActualCostNotes: null,
    isFacilitiesServicesWorkspace: false, facilitiesPlannedForAnnualTargets: false, facilitiesIsBigProject: false, facilitiesProjectImportanceOverall: null,
    facilitiesImportanceScoreLabel: null, facilitiesProjectScore: null, facilitiesScoreLabel: null,
    createdAt: new Date("2026-03-01T10:15:00.000Z"), description: null,
  };
  const buf = await buildProjectsListWorkbook([row as never]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  const sheet = wb.getWorksheet("Projects")!;
  const header = sheet.getRow(1).values as unknown[];
  const col = (h: string) => header.indexOf(h);
  const es = sheet.getRow(2).getCell(col("Expected Start"));
  const st = sheet.getRow(2).getCell(col("Start Date"));
  const cr = sheet.getRow(2).getCell(col("Created"));
  check("Expected Start / Start Date cells are native Date values (sortable in Excel), not strings", es.value instanceof Date && st.value instanceof Date);
  check("Date columns use numFmt dd/mm/yyyy", es.numFmt === "dd/mm/yyyy" && st.numFmt === "dd/mm/yyyy", `${es.numFmt} / ${st.numFmt}`);
  check("Created column is a native Date with numFmt dd/mm/yyyy hh:mm (24-hour)", cr.value instanceof Date && cr.numFmt === "dd/mm/yyyy hh:mm", String(cr.numFmt));
  check("Stored values are unchanged (same instants as the DB values)", (es.value as Date).toISOString() === "2026-03-05T00:00:00.000Z" && (cr.value as Date).toISOString() === "2026-03-01T10:15:00.000Z");

  console.log("\n=== 6. Source-level guards ===\n");
  const files = [...(await walk("app")), ...(await walk("components"))];
  const sources = new Map<string, string>();
  for (const f of files) sources.set(f, await fs.readFile(f, "utf8"));
  const localeHits = [...sources].filter(([, s]) => /\.toLocale(Date|Time)?String\(\s*(\)|undefined)/.test(s)).map(([f]) => f);
  check("No browser-default-locale toLocale(Date|Time)String() in app/ or components/ (explicit-locale axis labels allowed)", localeHits.length === 0, localeHits.join(", "));
  const nativeDate = [...sources].filter(([f, s]) => !f.endsWith(path.join("ui", "date-input.tsx")) && /type=["']date["']|type=["']datetime-local["']/.test(s)).map(([f]) => f);
  check("No native <input type=\"date\"> outside components/ui/date-input.tsx (browser-locale display)", nativeDate.length === 0, nativeDate.join(", "));
  const fnsFormatLiteral = [...sources]
    .flatMap(([f, s]) => [...s.matchAll(/\bformat\([^)]*,\s*"([^"]+)"\)/g)].map((m) => ({ f, fmt: m[1] })))
    .filter(({ fmt }) => /dd? MMM yyyy|MMM d, yyyy|MM\/dd\/yyyy|h:mm a|hh:mm a/.test(fmt));
  check("No ad-hoc full-date formats (dd MMM yyyy / MMM d, yyyy / MM/dd/yyyy / 12-hour) bypass the shared helpers", fnsFormatLiteral.length === 0, JSON.stringify(fnsFormatLiteral.slice(0, 5)));
  const selectSrc = sources.get(path.join("components", "ui", "select.tsx"))!;
  check("Shared SelectContent: searchable by default and always orders the selected option first (orderSelectedFirst)", /searchable\s*=\s*true/.test(selectSrc) && /orderSelectedFirst\(matching/.test(selectSrc));
  const exceptions = [...sources].filter(([, s]) => /preserveOrder/.test(s)).map(([f]) => f);
  check("No selected-first exception remains anywhere (status / priority / importance / quarter included)", exceptions.length === 0, exceptions.join(", "));
  const form = sources.get(path.join("components", "projects", "project-form.tsx"))!;
  const edit = sources.get(path.join("app", "(main)", "projects", "[id]", "edit", "page.tsx"))!;
  check("Project Setup Members use SearchableCheckList (searchable like Owners) in every mode", /SearchableCheckList[\s\S]{0,400}testId="project-members"/.test(form));
  check("Project edit Members use SearchableCheckList", /SearchableCheckList[\s\S]{0,600}(members|Members)/.test(edit));

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
