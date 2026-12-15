/**
 * Unit tests for lib/gantt-today-position.ts — the pure rules behind the
 * Gantt "position at Today" behaviour (initial open + Expected/Actual
 * switch) shared by Project Gantt and Activity Gantt.
 *
 * Usage: npx tsx scripts/test-gantt-today-position.ts
 */
import {
  autoPositionDay,
  captureRowAnchor,
  centeredScrollLeft,
  firstRowAtOrAfter,
  parseRangeBound,
  rangeExcludesDay,
  resolveExplicitRange,
  restoreRowAnchor,
} from "@/lib/gantt-today-position";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const day = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0, 0, 0);
const same = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

console.log("\nR — explicit range parsing (date-only, local noon)...\n");
const b = parseRangeBound("2026-03-10");
check("R1 date-only value → that calendar day at local noon", !!b && same(b, day(2026, 3, 10)) && b.getHours() === 12);
check("R2 absent → null", parseRangeBound(undefined) === null && parseRangeBound("") === null && parseRangeBound(null) === null);
check("R3 unparseable → null (no silent range)", parseRangeBound("not-a-date") === null);
const iso = parseRangeBound("2026-03-10T00:00:00.000Z");
check("R4 ISO midnight-UTC value keeps its calendar day (no zone shift)", !!iso && same(iso, day(2026, 3, 10)));

console.log("\nE — does the explicit range exclude today?...\n");
const today = day(2026, 12, 15, 9);
check("E1 no range → never excluded", !rangeExcludesDay(today, resolveExplicitRange(undefined)));
check("E2 range containing today → not excluded", !rangeExcludesDay(today, resolveExplicitRange({ from: "2026-12-01", to: "2026-12-31" })));
check("E3 range boundaries are inclusive (from = today)", !rangeExcludesDay(today, resolveExplicitRange({ from: "2026-12-15" })));
check("E4 range boundaries are inclusive (to = today)", !rangeExcludesDay(today, resolveExplicitRange({ to: "2026-12-15" })));
check("E5 historical range → excluded", rangeExcludesDay(today, resolveExplicitRange({ from: "2026-01-01", to: "2026-03-31" })));
check("E6 future range → excluded", rangeExcludesDay(today, resolveExplicitRange({ from: "2027-02-01" })));
check("E7 time of day never matters (late evening today, to = today)", !rangeExcludesDay(day(2026, 12, 15, 23), resolveExplicitRange({ to: "2026-12-15" })));

console.log("\nA — automatic positioning target...\n");
check("A1 no range → today", same(autoPositionDay(today, resolveExplicitRange(undefined)), today));
check("A2 range containing today → today", same(autoPositionDay(today, resolveExplicitRange({ from: "2026-11-01", to: "2027-01-31" })), today));
check("A3 historical range → its end (edge nearest today)", same(autoPositionDay(today, resolveExplicitRange({ from: "2026-01-01", to: "2026-03-31" })), day(2026, 3, 31)));
check("A4 future range → its start (edge nearest today)", same(autoPositionDay(today, resolveExplicitRange({ from: "2027-02-01", to: "2027-05-01" })), day(2027, 2, 1)));
check("A5 open-ended future range (from only) → its start", same(autoPositionDay(today, resolveExplicitRange({ from: "2027-02-01" })), day(2027, 2, 1)));
check("A6 open-ended past range (to only) → its end", same(autoPositionDay(today, resolveExplicitRange({ to: "2026-06-30" })), day(2026, 6, 30)));

console.log("\nC — centring within the visible timeline (right of the sticky panel)...\n");
// clientWidth 1100, left panel 300 → visible 800; target 2000 px → 2000 - 400 = 1600.
check("C1 target centred in the visible area", centeredScrollLeft(2000, 1100, 300, 5000) === 1600);
check("C2 target near the start clamps to 0", centeredScrollLeft(100, 1100, 300, 5000) === 0);
check("C3 target near the end clamps to the maximum scroll", centeredScrollLeft(4950, 1100, 300, 5000) === 3900);
check("C4 timeline narrower than the viewport → 0", centeredScrollLeft(500, 1100, 300, 1100) === 0);
check("C5 mobile: panel wider than viewport never yields a negative position", centeredScrollLeft(50, 300, 400, 2000) === 50 && centeredScrollLeft(10, 300, 400, 2000) >= 0);

console.log("\nV — vertical anchor across a row-set change...\n");
// Row tops: 4 rows of 40 px, then a 32 px unscheduled header, then 2 rows.
const keys = ["p1", "a1", "a2", "p2", "u-header", "u-x", "u-p3"];
const tops = [0, 40, 80, 120, 160, 192, 232, 272];
check("V1 first row at y=0 → index 0", firstRowAtOrAfter(tops, 0) === 0);
check("V2 y inside row 2 → index 2", firstRowAtOrAfter(tops, 95) === 2);
check("V3 y exactly on a boundary → the row starting there", firstRowAtOrAfter(tops, 120) === 3);
const anchor = captureRowAnchor(keys, tops, 95);
check("V4 anchor = row at the viewport top + offset into it", anchor?.key === "a2" && anchor.offset === 15);
check("V5 empty row set → no anchor", captureRowAnchor([], [0], 0) === null);
// New row set (other mode): a1 now unscheduled, rows reordered.
const keys2 = ["p2", "a2", "p1", "u-header", "u-a1"];
const tops2 = [0, 40, 80, 120, 152, 192];
check("V6 same record found at its new position", restoreRowAnchor(anchor, keys2, tops2) === 40 + 15);
check("V7 record moved scheduled → Unscheduled still matched", restoreRowAnchor({ key: "a1", offset: 0 }, keys2, tops2) === 152);
check("V8 record moved Unscheduled → scheduled still matched", restoreRowAnchor({ key: "u-p3", offset: 5 }, ["p3"], [0, 40]) === 5);
check("V9 record no longer listed → null (caller keeps scrollTop)", restoreRowAnchor({ key: "gone", offset: 0 }, keys2, tops2) === null);
check("V10 offset clamped inside the (possibly shorter) row", restoreRowAnchor({ key: "u-header", offset: 39 }, keys2, tops2) === 120 + 31);
check("V11 no anchor → null", restoreRowAnchor(null, keys2, tops2) === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
