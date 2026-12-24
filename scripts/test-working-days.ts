/**
 * Unit coverage for the canonical working-day calculation
 * (lib/date-only.ts): Mon–Fri count, Sat/Sun excluded, Working Days
 * Calendar holidays excluded, CLOSED [start, finish] boundary (same working
 * day = 1, same weekend day / holiday = 0), UTC date-only arithmetic.
 *
 * Every specific case is ALSO checked against an independent, naive
 * day-by-day reference, plus randomized sweeps (with and without holidays),
 * so the O(log n) implementation can't silently drift from the rule. Time
 * zone independence is proven by re-running the calculation in child
 * processes under several TZ settings.
 *
 * No DB. GREEK_2026_2027 mirrors the holidays seeded by migration
 * 20261217090000_working_days_calendar (that the database holds exactly
 * these is asserted by scripts/test-working-calendar-admin.ts).
 *
 * Usage: npx tsx scripts/test-working-days.ts
 */
import { spawnSync } from "child_process";
import { Prisma } from "@prisma/client";
import { workingDaysBetween, calculateWorkingDays, actualDaysFromCompletion, isSameDateOnly, buildWorkingCalendar, isWorkingDay, NO_HOLIDAYS, type WorkingCalendar } from "@/lib/date-only";
import { calculateProjectDurationDays } from "@/lib/project-duration";
import { computeActivityFinancials, computeProjectFinancials } from "@/lib/services/project-financials-service";

const GREEK_2026_2027 = [
  "2026-01-01", "2026-01-06", "2026-02-23", "2026-03-25", "2026-04-10", "2026-04-12", "2026-04-13", "2026-05-01", "2026-06-01", "2026-08-15", "2026-10-28", "2026-12-25", "2026-12-26",
  "2027-01-01", "2027-01-06", "2027-03-15", "2027-03-25", "2027-04-30", "2027-05-01", "2027-05-02", "2027-05-03", "2027-06-21", "2027-08-15", "2027-10-28", "2027-12-25", "2027-12-26",
];
const GR = buildWorkingCalendar(GREEK_2026_2027);
const D = (iso: string) => new Date(iso);

// ── Child mode: print results under this process's TZ (see section TZ) ──
const TZ_PROBES: [string, string][] = [["2026-03-27", "2026-03-31"], ["2026-10-23", "2026-10-27"], ["2026-12-24", "2027-01-07"], ["2026-10-05", "2026-10-05"], ["2027-04-26", "2027-05-03"]];
if (process.env.WD_TZ_CHILD === "1") {
  const out = TZ_PROBES.map(([s, f]) => [workingDaysBetween(D(s), D(f), GR), calculateWorkingDays(s, f, GR), actualDaysFromCompletion(D(s), D(`${f}T21:30:00Z`), GR)]);
  process.stdout.write(JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, out }));
  process.exit(0);
}

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

/** Independent reference: walk each UTC day in [start, finish], count Mon–Fri not in `holidays`; null when reversed. */
function naive(startIso: string, finishIso: string, holidays: readonly string[] = []): number | null {
  const s = new Date(startIso.slice(0, 10) + "T00:00:00Z");
  const f = new Date(finishIso.slice(0, 10) + "T00:00:00Z");
  if (f < s) return null;
  const set = new Set(holidays);
  let n = 0;
  for (const d = new Date(s); d <= f; d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6 && !set.has(d.toISOString().slice(0, 10))) n++;
  }
  return n;
}

const CASES: [string, string, string, number][] = [
  // label, start, finish, expected (Mon–Fri only, no holidays)
  ["same day (weekday) = 1", "2026-10-07", "2026-10-07", 1],
  ["same day (Saturday) = 0", "2026-10-10", "2026-10-10", 0],
  ["same day (Sunday) = 0", "2026-10-11", "2026-10-11", 0],
  ["Mon -> Fri, no weekend = 5", "2026-10-05", "2026-10-09", 5],
  ["Mon -> Tue = 2 (both boundaries count)", "2026-10-05", "2026-10-06", 2],
  ["Mon -> next Mon (spans one weekend) = 6", "2026-10-05", "2026-10-12", 6],
  ["Fri -> Mon (weekend in between) = 2", "2026-10-09", "2026-10-12", 2],
  ["Thu -> Mon = 3", "2026-10-01", "2026-10-05", 3],
  ["Mon -> Mon three weeks later (multiple weekends) = 16", "2026-10-05", "2026-10-26", 16],
  ["Sat -> Sun (weekend only) = 0", "2026-10-10", "2026-10-11", 0],
  ["Sat -> Mon = 1 (the Monday)", "2026-10-10", "2026-10-12", 1],
  ["Fri -> Sat = 1 (the Friday)", "2026-10-09", "2026-10-10", 1],
  ["Sun -> Tue = 2", "2026-10-11", "2026-10-13", 2],
  ["Fri -> Sun = 1", "2026-10-09", "2026-10-11", 1],
  ["month boundary Fri 2026-10-30 -> Tue 2026-11-03 = 3", "2026-10-30", "2026-11-03", 3],
  ["year boundary Wed 2026-12-30 -> Mon 2027-01-04 = 4", "2026-12-30", "2027-01-04", 4],
  ["leap day: Mon 2028-02-28 -> Thu 2028-03-02 = 4", "2028-02-28", "2028-03-02", 4],
  ["whole leap year 2028 (01-01 -> 12-31) = 260", "2028-01-01", "2028-12-31", 260],
  ["whole year 2027 (01-01 -> 12-31) = 261", "2027-01-01", "2027-12-31", 261],
  ["EU DST start (Sun 2026-03-29) Fri 03-27 -> Tue 03-31 = 3", "2026-03-27", "2026-03-31", 3],
  ["EU DST end (Sun 2026-10-25) Fri 10-23 -> Tue 10-27 = 3", "2026-10-23", "2026-10-27", 3],
  ["Quarter Q2 2027 (2027-04-01 -> 2027-06-30) = 65", "2027-04-01", "2027-06-30", 65],
];

console.log("\n=== A. Mon–Fri, inclusive boundaries, no holidays (each also verified against the naive reference) ===\n");
for (const [label, s, f, expected] of CASES) {
  const got = workingDaysBetween(D(s), D(f), NO_HOLIDAYS);
  check(label, got === expected && got === naive(s, f), `got ${got}, naive ${naive(s, f)}`);
}

const HOLIDAY_CASES: [string, string, string, number][] = [
  // label, start, finish, expected with the Greek calendar
  ["same holiday (Wed 2026-03-25 Independence Day) = 0", "2026-03-25", "2026-03-25", 0],
  ["same holiday (Fri 2027-01-01 New Year) = 0", "2027-01-01", "2027-01-01", 0],
  ["Thu 2026-12-24 -> Mon 2026-12-28 = 2 (Fri 25 holiday, Sat 26 holiday on a weekend)", "2026-12-24", "2026-12-28", 2],
  ["cross-year Thu 2026-12-24 -> Thu 2027-01-07 = 8 (11 weekdays − 25 Dec, 1 Jan, 6 Jan)", "2026-12-24", "2027-01-07", 8],
  ["weekend holiday not double-counted: Mon 2026-08-10 -> Sun 2026-08-16 = 5 (Sat 15 Aug)", "2026-08-10", "2026-08-16", 5],
  ["weekend holiday not transferred: Mon 2026-08-17 = 1 (no substitute day off)", "2026-08-17", "2026-08-17", 1],
  ["Christmas week 2026: Mon 12-21 -> Sun 12-27 = 4 (Fri 25 only; Sat 26 is a weekend day)", "2026-12-21", "2026-12-27", 4],
  ["Easter 2026: Thu 04-09 -> Tue 04-14 = 2 (Good Fri, Easter Sun on weekend, Easter Mon)", "2026-04-09", "2026-04-14", 2],
  ["Easter 2027: Mon 04-26 -> Mon 05-03 = 4 (Good Fri 30, Labour Day Sat 1 not transferred, Easter Mon 3)", "2027-04-26", "2027-05-03", 4],
  ["inclusive boundary ON a holiday start: Mon 2026-02-23 (Clean Monday) -> Fri 02-27 = 4", "2026-02-23", "2026-02-27", 4],
  ["inclusive boundary ON a holiday finish: Mon 2026-10-26 -> Wed 10-28 (Ohi Day) = 2", "2026-10-26", "2026-10-28", 2],
  ["whole year 2026 = 261 weekdays − 10 weekday holidays = 251", "2026-01-01", "2026-12-31", 251],
  ["whole year 2027 = 261 weekdays − 8 weekday holidays = 253", "2027-01-01", "2027-12-31", 253],
  ["range outside the seeded years is unaffected (2028)", "2028-02-28", "2028-03-02", 4],
];

console.log("\n=== B. Working Days Calendar holidays (Greece 2026/2027) ===\n");
for (const [label, s, f, expected] of HOLIDAY_CASES) {
  const got = workingDaysBetween(D(s), D(f), GR);
  check(label, got === expected && got === naive(s, f, GREEK_2026_2027), `got ${got}, naive ${naive(s, f, GREEK_2026_2027)}`);
}
check("buildWorkingCalendar drops weekend holidays (26 seeded -> 18 weekday holidays)", GR.weekdayHolidays.length === 18, String(GR.weekdayHolidays.length));
check("isWorkingDay: Fri 2026-12-25 no, Sat 2026-12-26 no, Mon 2026-12-28 yes, Sat 2026-08-15 no", !isWorkingDay("2026-12-25", GR) && !isWorkingDay("2026-12-26", GR) && isWorkingDay("2026-12-28", GR) && !isWorkingDay("2026-08-15", GR));
check("buildWorkingCalendar: duplicates and invalid values ignored", buildWorkingCalendar(["2026-12-25", "2026-12-25T00:00:00.000Z", new Date("2026-12-25"), "garbage"]).weekdayHolidays.length === 1);
check("buildWorkingCalendar: order of input irrelevant", JSON.stringify(buildWorkingCalendar([...GREEK_2026_2027].reverse()).weekdayHolidays) === JSON.stringify(GR.weekdayHolidays));

console.log("\n=== C. Calendar changes affect NEW calculations only ===\n");
const withoutOhi = buildWorkingCalendar(GREEK_2026_2027.filter((d) => d !== "2026-10-28"));
check("Mon 2026-10-26 -> Fri 10-30: 4 with Ohi Day active, 5 once it is deactivated", workingDaysBetween(D("2026-10-26"), D("2026-10-30"), GR) === 4 && workingDaysBetween(D("2026-10-26"), D("2026-10-30"), withoutOhi) === 5);
const withExtra = buildWorkingCalendar([...GREEK_2026_2027, "2026-11-17"]);
check("adding a weekday holiday (Tue 2026-11-17) removes exactly that day", workingDaysBetween(D("2026-11-16"), D("2026-11-20"), withExtra) === 4 && workingDaysBetween(D("2026-11-16"), D("2026-11-20"), GR) === 5);
const withWeekendExtra = buildWorkingCalendar([...GREEK_2026_2027, "2026-11-21"]);
check("adding a WEEKEND holiday (Sat 2026-11-21) changes nothing", JSON.stringify(withWeekendExtra.weekdayHolidays) === JSON.stringify(GR.weekdayHolidays));
check("the calendar object is never mutated by a calculation", (() => { const before = JSON.stringify(GR); workingDaysBetween(D("2026-01-01"), D("2027-12-31"), GR); return JSON.stringify(GR) === before; })());

console.log("\n=== C2. Dates outside 2026–2027 ===\n");
check("2025 (no seeded holidays): Mon 2025-12-22 → Fri 2025-12-26 = 5 — the normal Mon–Fri rule (Christmas 2025 not configured)", workingDaysBetween(D("2025-12-22"), D("2025-12-26"), GR) === 5);
check("2028: Mon 2028-12-25 → Fri 12-29 = 5 with the seeded calendar (no 2028 entries)", workingDaysBetween(D("2028-12-25"), D("2028-12-29"), GR) === 5);
const with2031 = buildWorkingCalendar([...GREEK_2026_2027, "2031-03-04", "2024-12-25"]);
check("A configured 2031 holiday (Tue 2031-03-04) is excluded: Mon 03-03 → Fri 03-07 = 4", workingDaysBetween(D("2031-03-03"), D("2031-03-07"), with2031) === 4 && workingDaysBetween(D("2031-03-03"), D("2031-03-07"), GR) === 5);
check("A configured 2024 holiday (Wed 2024-12-25) is excluded: Mon 12-23 → Fri 12-27 = 4", workingDaysBetween(D("2024-12-23"), D("2024-12-27"), with2031) === 4);
check("A range spanning 2025 → 2028 counts every configured holiday once (naive reference)", workingDaysBetween(D("2025-06-02"), D("2028-03-31"), with2031) === naive("2025-06-02", "2028-03-31", [...GREEK_2026_2027, "2031-03-04", "2024-12-25"]));

console.log("\n=== D. Time-of-day / timezone independence (UTC date-only) ===\n");
check("non-midnight times use the UTC calendar date (Mon 23:59Z -> Wed 00:01Z = 3)", workingDaysBetween(D("2026-10-05T23:59:00Z"), D("2026-10-07T00:01:00Z"), NO_HOLIDAYS) === 3);
check("offset strings normalise to UTC (2026-10-05T01:00+03:00 is Sun 22:00Z) -> Wed = 3", workingDaysBetween(D("2026-10-05T01:00:00+03:00"), D("2026-10-07T00:00:00Z"), NO_HOLIDAYS) === 3);
check("YYYY-MM-DD strings (form inputs) parse as UTC midnight", calculateWorkingDays("2026-10-05", "2026-10-09", NO_HOLIDAYS) === 5);
check("a holiday stored as a timestamp still matches its UTC date", buildWorkingCalendar([D("2026-12-25T23:30:00Z")]).weekdayHolidays[0] === buildWorkingCalendar(["2026-12-25"]).weekdayHolidays[0]);
const baseline = JSON.stringify(TZ_PROBES.map(([s, f]) => [workingDaysBetween(D(s), D(f), GR), calculateWorkingDays(s, f, GR), actualDaysFromCompletion(D(s), D(`${f}T21:30:00Z`), GR)]));
for (const tz of ["UTC", "Europe/Athens", "America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
  const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1]], { env: { ...process.env, TZ: tz, WD_TZ_CHILD: "1" }, encoding: "utf8" });
  let parsed: { tz: string; out: unknown } | null = null;
  try { parsed = JSON.parse(child.stdout); } catch { /* reported below */ }
  check(`TZ=${tz}: identical results (incl. DST weeks, cross-year, completion at 21:30Z)`, !!parsed && parsed.tz === tz && JSON.stringify(parsed.out) === baseline, `${child.stdout || child.stderr}`.slice(0, 300));
}

console.log("\n=== E. Null / invalid / reversed handling preserved ===\n");
check("workingDaysBetween: reversed range -> null (no valid duration)", workingDaysBetween(D("2026-10-09"), D("2026-10-05"), GR) === null);
check("calculateWorkingDays: reversed -> null", calculateWorkingDays("2026-10-09", "2026-10-05", GR) === null);
check("calculateWorkingDays: missing start / finish -> null", calculateWorkingDays(null, "2026-10-05", GR) === null && calculateWorkingDays("2026-10-05", undefined, GR) === null && calculateWorkingDays("", "2026-10-05", GR) === null);
check("calculateWorkingDays: invalid date -> null", calculateWorkingDays("not-a-date", "2026-10-05", GR) === null);
check("weekend-only via calculateWorkingDays -> 0 (not null)", calculateWorkingDays("2026-10-10", "2026-10-11", GR) === 0);
check("holiday-only via calculateWorkingDays -> 0 (not null)", calculateWorkingDays("2026-12-25", "2026-12-27", GR) === 0);
check("Project resolver uses the same calculation", calculateProjectDurationDays("2026-12-24", "2027-01-07", GR) === workingDaysBetween(D("2026-12-24"), D("2027-01-07"), GR));
check("actualDaysFromCompletion: inclusive working days (Mon 10-05 -> Mon 10-12 15:00Z = 6)", actualDaysFromCompletion(D("2026-10-05"), D("2026-10-12T15:00:00Z"), GR) === 6);
check("actualDaysFromCompletion: completed on the start day = 1 (working day) / 0 (holiday)", actualDaysFromCompletion(D("2026-10-05"), D("2026-10-05T17:00:00Z"), GR) === 1 && actualDaysFromCompletion(D("2026-10-28"), D("2026-10-28T09:00:00Z"), GR) === 0);
check("actualDaysFromCompletion: early completion floored at 0", actualDaysFromCompletion(D("2026-10-12"), D("2026-10-05"), GR) === 0);

console.log("\n=== F. Dependent financials (cost = taskSubTypeCost × stored days) ===\n");
const days = calculateWorkingDays("2026-12-24", "2027-01-07", GR)!;
const one = computeActivityFinancials({ taskSubTypeCost: new Prisma.Decimal("150.00"), expectedDays: days, actualDays: actualDaysFromCompletion(D("2026-12-24"), D("2026-12-28T10:00:00Z"), GR), status: "COMPLETED" });
check("Estimated Cost = 150 × 8 = 1200.00; Actual Cost = 150 × 2 = 300.00 (exact Decimal)", one.estimatedCost.toFixed(2) === "1200.00" && one.actualCost.toFixed(2) === "300.00", `${one.estimatedCost} ${one.actualCost}`);
const same = computeActivityFinancials({ taskSubTypeCost: new Prisma.Decimal("99.99"), expectedDays: calculateWorkingDays("2026-10-05", "2026-10-05", GR), actualDays: null, status: "IN_PROGRESS" });
check("same-day working range now costs one day (99.99), not 0", same.estimatedCost.toFixed(2) === "99.99" && same.actualCost.toFixed(2) === "0.00");
const manualDays = computeProjectFinancials([{ taskSubTypeCost: new Prisma.Decimal("100"), expectedDays: 7, actualDays: null, status: "IN_PROGRESS" }, { taskSubTypeCost: new Prisma.Decimal("50"), expectedDays: calculateWorkingDays("2026-08-10", "2026-08-16", GR), actualDays: 3, status: "COMPLETED" }]);
check("rollup uses the STORED days (a manual 7 stays 7): 100×7 + 50×5 = 950; actual 50×3 = 150", manualDays.estimatedCost.toFixed(2) === "950.00" && manualDays.actualCost.toFixed(2) === "150.00");

console.log("\n=== G. isSameDateOnly ===\n");
check("same UTC date, different times -> true", isSameDateOnly(D("2026-10-05T00:00:00Z"), D("2026-10-05T18:00:00Z")));
check("different dates -> false; null/null -> true; date/null -> false", !isSameDateOnly(D("2026-10-05"), D("2026-10-06")) && isSameDateOnly(null, undefined) && !isSameDateOnly(D("2026-10-05"), null));

console.log("\n=== H. Randomized sweeps vs naive reference ===\n");
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const sweep = (label: string, baseUtc: number, spanDays: number, calendar: WorkingCalendar, holidays: readonly string[]) => {
  let mismatches = 0;
  for (let i = 0; i < 5000; i++) {
    const a = new Date(baseUtc + Math.floor(rnd() * spanDays) * 86400000).toISOString().slice(0, 10);
    const b = new Date(baseUtc + Math.floor(rnd() * spanDays) * 86400000).toISOString().slice(0, 10);
    if (workingDaysBetween(D(a), D(b), calendar) !== naive(a, b, holidays)) mismatches++;
  }
  check(label, mismatches === 0, String(mismatches));
};
sweep("0 mismatches across 5,000 random ranges 1990–2060, no holidays (incl. reversed -> null)", Date.UTC(1990, 0, 1), 25500, NO_HOLIDAYS, []);
sweep("0 mismatches across 5,000 random ranges 2025–2028 with the Greek calendar", Date.UTC(2025, 0, 1), 1460, GR, GREEK_2026_2027);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
