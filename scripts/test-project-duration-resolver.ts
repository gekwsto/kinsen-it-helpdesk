/**
 * Pure unit coverage for lib/project-duration.ts (the ONE canonical Project
 * duration resolver) and the client-side override parser. No DB.
 *
 * Usage: npx tsx scripts/test-project-duration-resolver.ts
 */
import { calculateProjectDurationDays, resolveProjectDuration, resolveActivityExpectedDays } from "@/lib/project-duration";
import { buildWorkingCalendar, NO_HOLIDAYS } from "@/lib/date-only";
import { parseDurationOverride } from "@/components/projects/project-duration-field";
import { updateProjectSchema, updateProjectRequestOriginFieldsSchema } from "@/lib/validations";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}`); failed++; }
}

// Pure: no DB. NO_HOLIDAYS for the Mon–Fri rule; GR_JAN_2027 = the two
// Greek holidays inside the January 2027 ranges below (New Year's Day Fri
// 01-01 and Epiphany Wed 01-06, as seeded by migration 20261217090000).
const NONE = NO_HOLIDAYS;
const GR_JAN_2027 = buildWorkingCalendar(["2027-01-01", "2027-01-06"]);

check("same working day = 1 (both days included)", calculateProjectDurationDays("2026-10-01", "2026-10-01", NONE) === 1);
check("same weekend day = 0", calculateProjectDurationDays("2026-10-03", "2026-10-03", NONE) === 0);
check("same holiday = 0", calculateProjectDurationDays("2027-01-06", "2027-01-06", GR_JAN_2027) === 0);
check("Thu 2026-10-01 -> Mon 2026-10-05 = 3 working days (Thu, Fri, Mon)", calculateProjectDurationDays("2026-10-01", "2026-10-05", NONE) === 3);
check("across DST, weekend only (Sat 2026-03-28 -> Sun 2026-03-29) = 0", calculateProjectDurationDays(new Date("2026-03-28"), new Date("2026-03-29"), NONE) === 0);
check("across DST, Sat 2026-03-28 -> Mon 2026-03-30 = 1 (the Monday)", calculateProjectDurationDays(new Date("2026-03-28"), new Date("2026-03-30"), NONE) === 1);
check("missing date -> null", calculateProjectDurationDays(null, "2026-10-05", NONE) === null && calculateProjectDurationDays("2026-10-05", undefined, NONE) === null);
check("finish before start -> null", calculateProjectDurationDays("2026-10-05", "2026-10-01", NONE) === null);
check("invalid date -> null", calculateProjectDurationDays("nope", "2026-10-01", NONE) === null);

const auto = resolveProjectDuration({ start: "2026-10-01", finish: "2026-10-05", override: undefined, calendar: NONE });
check("no override, no current -> automatic calculated (3 working days)", auto.value === 3 && auto.overridden === false);
const manual = resolveProjectDuration({ start: "2026-10-01", finish: "2026-10-05", override: 9, calendar: NONE });
check("numeric override -> manual", manual.value === 9 && manual.overridden === true);
const zero = resolveProjectDuration({ start: "2026-10-01", finish: "2026-10-05", override: 0, calendar: NONE });
check("zero override -> manual 0", zero.value === 0 && zero.overridden === true);
const keep = resolveProjectDuration({ start: "2027-01-01", finish: "2027-12-31", override: undefined, current: { value: 9, overridden: true }, calendar: GR_JAN_2027 });
check("undefined override keeps an existing manual value despite new dates (and any calendar)", keep.value === 9 && keep.overridden === true);
const recalc = resolveProjectDuration({ start: "2027-01-01", finish: "2027-01-11", override: undefined, current: { value: 4, overridden: false }, calendar: GR_JAN_2027 });
check("undefined override in automatic mode recalculates from new dates (Fri 2027-01-01 -> Mon 2027-01-11 = 7 weekdays - 2 holidays = 5)", recalc.value === 5 && recalc.overridden === false);
const recalcNoHol = resolveProjectDuration({ start: "2027-01-01", finish: "2027-01-11", override: undefined, current: { value: 4, overridden: false }, calendar: NONE });
check("...same range without holidays = 7", recalcNoHol.value === 7);
const reset = resolveProjectDuration({ start: "2027-01-01", finish: "2027-01-11", override: null, current: { value: 9, overridden: true }, calendar: GR_JAN_2027 });
check("null override resets manual -> automatic (5)", reset.value === 5 && reset.overridden === false);
const manualCal = resolveProjectDuration({ start: "2027-01-01", finish: "2027-01-11", override: undefined, current: { value: 7, overridden: true }, calendar: GR_JAN_2027 });
check("a manual value is never recalculated by the calendar (stays 7 although the calendar gives 5)", manualCal.value === 7 && manualCal.overridden === true);

const ae = (expectedDatesChanged: boolean, override: number | null | undefined, current: { value: number | null; overridden: boolean } | null) => resolveActivityExpectedDays({ override, expectedDatesChanged, start: "2027-01-01", finish: "2027-01-11", current, calendar: GR_JAN_2027 });
check("Activity Expected Days: unchanged dates + no override -> left exactly as stored (null result)", ae(false, undefined, { value: 3, overridden: false }) === null);
check("Activity Expected Days: changed dates, automatic -> 5 (inclusive, holidays excluded)", ae(true, undefined, { value: 3, overridden: false })?.value === 5);
check("Activity Expected Days: changed dates, manual -> manual value kept", (() => { const r = ae(true, undefined, { value: 8, overridden: true }); return r?.value === 8 && r.overridden; })());

check("parse: null (automatic) -> ok null", (() => { const r = parseDurationOverride(null); return r.ok && r.value === null; })());
check("parse: '0' -> 0", (() => { const r = parseDurationOverride("0"); return r.ok && r.value === 0; })());
check("parse: ' 12 ' -> 12", (() => { const r = parseDurationOverride(" 12 "); return r.ok && r.value === 12; })());
check("parse: '-1', '2.5', '', 'abc' rejected", ["-1", "2.5", "", "abc"].every((t) => !parseDurationOverride(t).ok));

check("schema: actualTotalDaysOverride accepts 0 / null / omitted", [0, null, undefined].every((v) => updateProjectSchema.safeParse({ actualTotalDaysOverride: v }).success));
check("schema: actualTotalDaysOverride rejects -1 and 2.5", !updateProjectSchema.safeParse({ actualTotalDaysOverride: -1 }).success && !updateProjectSchema.safeParse({ actualTotalDaysOverride: 2.5 }).success);
check("schema: expectedTotalInitialDaysOverride rejects -1 and 1.5, accepts 0", !updateProjectRequestOriginFieldsSchema.safeParse({ expectedTotalInitialDaysOverride: -1 }).success && !updateProjectRequestOriginFieldsSchema.safeParse({ expectedTotalInitialDaysOverride: 1.5 }).success && updateProjectRequestOriginFieldsSchema.safeParse({ expectedTotalInitialDaysOverride: 0 }).success);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
