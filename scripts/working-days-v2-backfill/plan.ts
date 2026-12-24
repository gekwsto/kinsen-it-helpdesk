/**
 * Working-days v2 backfill — PLANNING (pure classification + one read-only
 * loader). No writes. The same plan drives the dry-run report, the apply
 * (re-planned inside its transaction) and the post-apply idempotency check.
 *
 * v2 converts stored durations calculated with the v1 rule (Mon–Fri,
 * start-inclusive / finish-EXCLUSIVE, no holidays — frozen in
 * scripts/working-days-backfill/plan.ts) to the current rule (Mon–Fri, both
 * days included, Working Days Calendar holidays excluded — lib/date-only.ts).
 *
 * ── Provenance: a value is converted ONLY with positive evidence ──────────
 * A stored value matching the v1 rule is NEVER, on its own, treated as
 * automatic. Evidence used (per field), in this order:
 *
 *   1. Historical import (ProjectRequest.source = HISTORICAL_IMPORT): always
 *      PROTECTED — the import may carry explicit admin-entered totals.
 *   2. Explicit manual override indicator (…Overridden = true, incl. values
 *      the v1 backfill protected as manual): PROTECTED.
 *   3. Reliable AUTOMATIC evidence — the override indicator has been
 *      maintained by the application for the value's whole life:
 *        Project Estimated Days  record created AFTER migration
 *                                20261125120000_add_project_duration_overrides
 *                                finished in THIS database (before it, the
 *                                indicator was inferred by that migration
 *                                from a calendar-day match — not evidence).
 *        Project Actual Days     always: the column was created by that same
 *                                migration and filled from the record's own
 *                                dates; since then only the duration resolver
 *                                (indicator-aware) and the v1 backfill wrote it.
 *        Activity Expected Days  record created AFTER migration
 *                                20261213090000_activity_expected_days_override
 *                                finished in THIS database.
 *        Activity Actual Days    written ONLY by the server at the completion
 *                                transition (no API accepts it). Reliable when
 *                                the row is provably unchanged since that
 *                                write (updatedAt within 60 s of completedAt —
 *                                the v1 backfill preserved updatedAt) AND the
 *                                start-reference rule is unambiguous for it.
 *      Anything else is UNCERTAIN and excluded.
 *   4. Consistency check for reliable automatic values: equal to the v1 rule
 *      of the CURRENT inputs -> ELIGIBLE (converted); equal to the current
 *      rule -> ALREADY_CURRENT (nothing to do); otherwise UNCERTAIN_INCONSISTENT.
 *
 * Costs: Activity Estimated/Actual Cost = taskSubTypeCost (frozen snapshot,
 * never modified) × days — derived on read, so converting days changes the
 * derived cost; both are audited. Projects carry no own day-rate cost.
 */
import crypto from "crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { buildWorkingCalendar, calculateWorkingDays, actualDaysFromCompletion, isSameDateOnly, type WorkingCalendar } from "@/lib/date-only";
import { queryActiveHolidayDates } from "@/lib/working-calendar-query";
import { v1WorkingDays, v1ActualDaysFromCompletion } from "../working-days-backfill/plan";

export const V2_KIND = "working-days-v2";
export const PROJECT_FLAG_MIGRATION = "20261125120000_add_project_duration_overrides";
export const ACTIVITY_FLAG_MIGRATION = "20261213090000_activity_expected_days_override";
/** Max seconds between completedAt and updatedAt for a completion write to count as "unchanged since". */
export const COMPLETION_WRITE_TOLERANCE_MS = 60_000;

export type V2Field = "Project.expectedTotalInitialDays" | "Project.actualTotalDays" | "ProjectActivity.expectedDays" | "ProjectActivity.actualDays";
export const FIELD_LABEL: Record<V2Field, string> = {
  "Project.expectedTotalInitialDays": "Project Estimated Days",
  "Project.actualTotalDays": "Project Actual Days",
  "ProjectActivity.expectedDays": "Activity Expected Days",
  "ProjectActivity.actualDays": "Activity Actual Days",
};

export type V2Category =
  | "ELIGIBLE" // reliable automatic, equals v1 -> converted
  | "ALREADY_CURRENT" // reliable automatic, already the current rule
  | "PROTECTED_MANUAL"
  | "PROTECTED_HISTORICAL_IMPORT"
  | "UNCERTAIN_PRE_INDICATOR" // created before the override indicator was maintained
  | "UNCERTAIN_CHANGED_AFTER_COMPLETION"
  | "UNCERTAIN_REFERENCE_RULE"
  | "UNCERTAIN_MISSING_INPUTS"
  | "UNCERTAIN_INCONSISTENT"
  | "NO_VALUE"
  | "MANAGED_BY_DATE_CONTRACT"; // Activity actualDays: owned by the Start/Due Total Actual Days contract (migration 20261227090000) -> never written

export interface V2Entry {
  entity: "Project" | "ProjectActivity";
  recordId: string;
  title: string;
  field: V2Field;
  category: V2Category;
  evidence: string;
  start: string | null;
  finish: string | null;
  oldValue: number | null;
  /** The current-rule value of the current inputs (informational unless writes). */
  currentRuleValue: number | null;
  newValue: number | null;
  /** Project durations: the override indicator (always false for written entries, unchanged). */
  overridden: boolean | null;
  writes: boolean;
  recordUpdatedAt: string;
  completedAt: string | null;
  unitCost: string | null;
  oldCost: string | null;
  newCost: string | null;
}

const ymd = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const money = (unit: Prisma.Decimal | null, days: number | null) => (unit !== null && days !== null ? unit.times(days).toFixed(2) : null);

/** Consistency step for a value with reliable automatic evidence. */
function consistency(stored: number, v1: number | null, current: number | null): { category: V2Category; evidence: string } {
  if (current === null) return { category: "UNCERTAIN_MISSING_INPUTS", evidence: "inputs missing/invalid/reversed — no current-rule value" };
  if (stored === current) return { category: "ALREADY_CURRENT", evidence: "equals the current rule" };
  if (stored === v1) return { category: "ELIGIBLE", evidence: "equals the v1 rule of its current inputs" };
  return { category: "UNCERTAIN_INCONSISTENT", evidence: `matches neither v1 (${v1}) nor the current rule (${current}) of its current inputs` };
}

export interface ProjectInput {
  id: string; title: string; createdAt: Date; updatedAt: Date;
  expectedStartDate: Date | null; expectedFinishDate: Date | null; expectedTotalInitialDays: number | null; expectedTotalInitialDaysOverridden: boolean;
  startDate: Date | null; endDate: Date | null; actualTotalDays: number | null; actualTotalDaysOverridden: boolean;
  historical: boolean;
}
export interface ActivityInput {
  id: string; title: string; createdAt: Date; updatedAt: Date; requestOrigin: boolean;
  expectedStartDate: Date | null; expectedFinishDate: Date | null; expectedDays: number | null; expectedDaysOverridden: boolean;
  startDate: Date | null; completedAt: Date | null; actualDays: number | null; taskSubTypeCost: Prisma.Decimal | null;
}
export interface Context {
  calendar: WorkingCalendar;
  projectIndicatorSince: Date;
  activityIndicatorSince: Date;
  /** "<entity>:<id>:<field>" of fields the v1 backfill protected (manual). */
  v1Protected: Set<string>;
}

export function classifyProject(p: ProjectInput, ctx: Context): V2Entry[] {
  const out: V2Entry[] = [];
  for (const [field, start, finish, stored, overridden] of [
    ["Project.expectedTotalInitialDays", p.expectedStartDate, p.expectedFinishDate, p.expectedTotalInitialDays, p.expectedTotalInitialDaysOverridden],
    ["Project.actualTotalDays", p.startDate, p.endDate, p.actualTotalDays, p.actualTotalDaysOverridden],
  ] as const) {
    if (stored === null && (!start || !finish)) continue;
    const current = calculateWorkingDays(start, finish, ctx.calendar);
    const base = { entity: "Project" as const, recordId: p.id, title: p.title, field, start: ymd(start), finish: ymd(finish), oldValue: stored, currentRuleValue: current, overridden, recordUpdatedAt: p.updatedAt.toISOString(), completedAt: null, unitCost: null, oldCost: null, newCost: null };
    const keep = (category: V2Category, evidence: string): V2Entry => ({ ...base, category, evidence, newValue: stored, writes: false });
    if (p.historical) { out.push(keep("PROTECTED_HISTORICAL_IMPORT", "historical import (ProjectRequest.source = HISTORICAL_IMPORT)")); continue; }
    if (overridden) { out.push(keep("PROTECTED_MANUAL", ctx.v1Protected.has(`Project:${p.id}:${field.split(".")[1]}`) ? "manual — protected by the v1 backfill (unverifiable then)" : "explicit manual override indicator")); continue; }
    if (stored === null) { out.push(keep("NO_VALUE", "no stored value — never filled by a backfill")); continue; }
    if (field === "Project.expectedTotalInitialDays" && p.createdAt <= ctx.projectIndicatorSince) {
      out.push(keep("UNCERTAIN_PRE_INDICATOR", `created ${p.createdAt.toISOString()} — before the override indicator existed (${PROJECT_FLAG_MIGRATION}); its "automatic" state was inferred, not recorded`));
      continue;
    }
    const c = consistency(stored, v1WorkingDays(start, finish), current);
    const evidence = field === "Project.actualTotalDays"
      ? `automatic: indicator maintained since the column was created from the record's dates; ${c.evidence}`
      : `automatic: created after the override indicator existed; ${c.evidence}`;
    out.push(c.category === "ELIGIBLE" ? { ...base, category: "ELIGIBLE", evidence, newValue: current, writes: true } : keep(c.category, evidence));
  }
  return out;
}

export function classifyActivity(a: ActivityInput, ctx: Context): V2Entry[] {
  const out: V2Entry[] = [];
  const unit = a.taskSubTypeCost;
  const base = (field: V2Field, start: Date | null, finish: Date | null, stored: number | null, current: number | null) => ({
    entity: "ProjectActivity" as const, recordId: a.id, title: a.title, field, start: ymd(start), finish: ymd(finish), oldValue: stored, currentRuleValue: current,
    overridden: null, recordUpdatedAt: a.updatedAt.toISOString(), completedAt: a.completedAt?.toISOString() ?? null, unitCost: unit?.toFixed(2) ?? null, oldCost: money(unit, stored),
  });

  // Expected Days
  if (!(a.expectedDays === null && (!a.expectedStartDate || !a.expectedFinishDate))) {
    const current = calculateWorkingDays(a.expectedStartDate, a.expectedFinishDate, ctx.calendar);
    const b = base("ProjectActivity.expectedDays", a.expectedStartDate, a.expectedFinishDate, a.expectedDays, current);
    const keep = (category: V2Category, evidence: string): V2Entry => ({ ...b, category, evidence, newValue: a.expectedDays, writes: false, newCost: b.oldCost });
    if (a.expectedDaysOverridden) out.push(keep("PROTECTED_MANUAL", "explicit manual override indicator"));
    else if (a.expectedDays === null) out.push(keep("NO_VALUE", "no stored value — never filled by a backfill"));
    else if (a.createdAt <= ctx.activityIndicatorSince) out.push(keep("UNCERTAIN_PRE_INDICATOR", `created ${a.createdAt.toISOString()} — before the override indicator existed (${ACTIVITY_FLAG_MIGRATION})`));
    else {
      const c = consistency(a.expectedDays, v1WorkingDays(a.expectedStartDate, a.expectedFinishDate), current);
      const evidence = `automatic: created after the override indicator existed; ${c.evidence}`;
      out.push(c.category === "ELIGIBLE" ? { ...b, category: "ELIGIBLE", evidence, newValue: current, writes: true, newCost: money(unit, current) } : keep(c.category, evidence));
    }
  }

  // Actual Days — only ever written by the server at the completion transition.
  if (a.actualDays !== null) {
    const ref = a.requestOrigin ? (a.expectedStartDate ?? a.startDate) : a.startDate;
    const current = ref && a.completedAt ? actualDaysFromCompletion(ref, a.completedAt, ctx.calendar) : null;
    const b = base("ProjectActivity.actualDays", ref, a.completedAt, a.actualDays, current);
    const keep = (category: V2Category, evidence: string): V2Entry => ({ ...b, category, evidence, newValue: a.actualDays, writes: false, newCost: b.oldCost });
    if (!ref || !a.completedAt) out.push(keep("UNCERTAIN_MISSING_INPUTS", "no start reference or completion timestamp under the current rule"));
    else if (a.updatedAt.getTime() - a.completedAt.getTime() > COMPLETION_WRITE_TOLERANCE_MS) out.push(keep("UNCERTAIN_CHANGED_AFTER_COMPLETION", `row updated ${a.updatedAt.toISOString()}, after its completion write (${a.completedAt.toISOString()}) — the inputs at completion cannot be proven`));
    else if (!a.requestOrigin && a.expectedStartDate && !isSameDateOnly(a.expectedStartDate, a.startDate)) out.push(keep("UNCERTAIN_REFERENCE_RULE", "non-request Activity with a different Expected Start — the start reference rule for such Activities changed (Expected Start was once preferred)"));
    else {
      const c = consistency(a.actualDays, v1ActualDaysFromCompletion(ref, a.completedAt), current);
      const evidence = `automatic: server-computed at completion, row unchanged since; ${c.evidence}`;
      // Since migration 20261227090000 Activity Total Actual Days follows the
      // date-based automatic/manual contract — the completion rule no longer
      // owns it, so a would-be conversion is reported but never written.
      out.push(c.category === "ELIGIBLE" ? keep("MANAGED_BY_DATE_CONTRACT", `${evidence}; not written — managed by the Total Actual Days contract`) : keep(c.category, evidence));
    }
  }
  return out;
}

type Db = PrismaClient | Prisma.TransactionClient;

export interface V2Plan {
  entries: V2Entry[];
  writes: V2Entry[];
  calendarFingerprint: string;
  planFingerprint: string;
  holidays: string[];
  context: { projectIndicatorSince: string; activityIndicatorSince: string; projects: number; activities: number };
  /** Activity -> Project for financial rollups. */
  activityProject: Record<string, string | null>;
  projectTitles: Record<string, string>;
}

const sha = (v: unknown) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");

async function migrationFinishedAt(db: Db, name: string): Promise<Date> {
  const rows = await db.$queryRawUnsafe<{ finished_at: Date | null }[]>(`SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL`, name);
  if (!rows[0]?.finished_at) throw new Error(`Migration ${name} is not applied — the v2 backfill needs its provenance indicator.`);
  return rows[0].finished_at;
}

/** Loads and classifies everything (read-only). Throws when the Working Days Calendar is unavailable. */
export async function loadV2Plan(db: Db): Promise<V2Plan> {
  const holidays = await queryActiveHolidayDates(db); // fails closed — never weekends-only
  const calendarRows = await db.workingCalendarHoliday.findMany({ where: { calendar: { isDefault: true } }, orderBy: { id: "asc" }, select: { id: true, calendarId: true, date: true, name: true, isActive: true, updatedAt: true } });
  const calendarFingerprint = sha(calendarRows.map((h) => [h.id, h.calendarId, h.date.toISOString(), h.isActive, h.updatedAt.toISOString()]));
  const ctx: Context = {
    calendar: buildWorkingCalendar(holidays),
    projectIndicatorSince: await migrationFinishedAt(db, PROJECT_FLAG_MIGRATION),
    activityIndicatorSince: await migrationFinishedAt(db, ACTIVITY_FLAG_MIGRATION),
    v1Protected: new Set(
      (await db.durationBackfillChange.findMany({ where: { run: { kind: "working-days-v1", status: "APPLIED" }, category: { startsWith: "PRESERVE_" }, newOverridden: true, restoredAt: null }, select: { entity: true, recordId: true, field: true } }))
        .map((c) => `${c.entity}:${c.recordId}:${c.field}`)
    ),
  };
  const projects = await db.project.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true, title: true, createdAt: true, updatedAt: true,
      expectedStartDate: true, expectedFinishDate: true, expectedTotalInitialDays: true, expectedTotalInitialDaysOverridden: true,
      startDate: true, endDate: true, actualTotalDays: true, actualTotalDaysOverridden: true,
      projectRequest: { select: { source: true } },
    },
  });
  const activities = await db.projectActivity.findMany({
    orderBy: { id: "asc" },
    select: {
      id: true, title: true, createdAt: true, updatedAt: true, projectId: true, taskSubTypeCost: true,
      expectedStartDate: true, expectedFinishDate: true, expectedDays: true, expectedDaysOverridden: true,
      startDate: true, completedAt: true, actualDays: true, project: { select: { projectRequestId: true } },
    },
  });
  const entries: V2Entry[] = [];
  for (const p of projects) entries.push(...classifyProject({ ...p, historical: p.projectRequest?.source === "HISTORICAL_IMPORT" }, ctx));
  for (const a of activities) entries.push(...classifyActivity({ ...a, requestOrigin: !!a.project?.projectRequestId }, ctx));
  const writes = entries.filter((e) => e.writes);
  const planFingerprint = sha({ kind: V2_KIND, calendarFingerprint, writes: writes.map((e) => [e.entity, e.recordId, e.field, e.oldValue, e.newValue, e.overridden, e.recordUpdatedAt, e.completedAt, e.unitCost]) });
  return {
    entries, writes, calendarFingerprint, planFingerprint, holidays,
    context: { projectIndicatorSince: ctx.projectIndicatorSince.toISOString(), activityIndicatorSince: ctx.activityIndicatorSince.toISOString(), projects: projects.length, activities: activities.length },
    activityProject: Object.fromEntries(activities.map((a) => [a.id, a.projectId])),
    projectTitles: Object.fromEntries(projects.map((p) => [p.id, p.title])),
  };
}

export const CATEGORIES: V2Category[] = ["ELIGIBLE", "ALREADY_CURRENT", "PROTECTED_MANUAL", "PROTECTED_HISTORICAL_IMPORT", "UNCERTAIN_PRE_INDICATOR", "UNCERTAIN_CHANGED_AFTER_COMPLETION", "UNCERTAIN_REFERENCE_RULE", "UNCERTAIN_MISSING_INPUTS", "UNCERTAIN_INCONSISTENT", "NO_VALUE"];

/** Counts, financial before/after (Activity costs, EUR, exact Decimal) and Project rollups that change. */
export function summarizeV2(plan: V2Plan) {
  const fields = Object.keys(FIELD_LABEL) as V2Field[];
  const byField = Object.fromEntries(fields.map((f) => [FIELD_LABEL[f], Object.fromEntries(CATEGORIES.map((c) => [c, plan.entries.filter((e) => e.field === f && e.category === c).length]))]));
  const sum = (field: V2Field, key: "oldCost" | "newCost") => plan.entries.filter((e) => e.field === field && e[key] !== null).reduce((acc, e) => acc.plus(e[key]!), new Prisma.Decimal(0));
  const financial = {
    estimatedCostBeforeEUR: sum("ProjectActivity.expectedDays", "oldCost").toFixed(2),
    estimatedCostAfterEUR: sum("ProjectActivity.expectedDays", "newCost").toFixed(2),
    actualCostBeforeEUR: sum("ProjectActivity.actualDays", "oldCost").toFixed(2),
    actualCostAfterEUR: sum("ProjectActivity.actualDays", "newCost").toFixed(2),
  };
  const rollups = new Map<string, { estBefore: Prisma.Decimal; estAfter: Prisma.Decimal; actBefore: Prisma.Decimal; actAfter: Prisma.Decimal }>();
  for (const e of plan.entries) {
    if (e.entity !== "ProjectActivity" || e.oldCost === null) continue;
    const pid = plan.activityProject[e.recordId];
    if (!pid) continue;
    const r = rollups.get(pid) ?? { estBefore: new Prisma.Decimal(0), estAfter: new Prisma.Decimal(0), actBefore: new Prisma.Decimal(0), actAfter: new Prisma.Decimal(0) };
    if (e.field === "ProjectActivity.expectedDays") { r.estBefore = r.estBefore.plus(e.oldCost); r.estAfter = r.estAfter.plus(e.newCost!); }
    else { r.actBefore = r.actBefore.plus(e.oldCost); r.actAfter = r.actAfter.plus(e.newCost!); }
    rollups.set(pid, r);
  }
  const projectRollups = Array.from(rollups.entries())
    .filter(([, r]) => !r.estBefore.equals(r.estAfter) || !r.actBefore.equals(r.actAfter))
    .map(([id, r]) => ({ projectId: id, title: plan.projectTitles[id] ?? "", estimatedBefore: r.estBefore.toFixed(2), estimatedAfter: r.estAfter.toFixed(2), actualBefore: r.actBefore.toFixed(2), actualAfter: r.actAfter.toFixed(2) }));
  return { kind: V2_KIND, planFingerprint: plan.planFingerprint, calendarFingerprint: plan.calendarFingerprint, activeHolidays: plan.holidays.length, context: plan.context, fieldsToWrite: plan.writes.length, byField, financial, projectRollups };
}
