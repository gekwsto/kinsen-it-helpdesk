/**
 * Working-days v2 backfill — controlled, approval-gated CLI.
 *
 * Converts stored durations calculated with the v1 rule (finish-exclusive,
 * no holidays) to the current inclusive, holiday-aware rule — ONLY where
 * there is positive automatic provenance (see ./plan.ts). Manual overrides,
 * historical imports and every uncertain value are never written. The v1
 * tool (scripts/working-days-backfill/) and its frozen rule and rollback are
 * untouched; both tools take the same advisory lock so they never overlap.
 *
 *   dry-run   (DEFAULT) READ ONLY transaction. Plan + provenance report
 *             (markdown + CSV with --out), financial before/after, and the
 *             PLAN FINGERPRINT the owner approves.
 *   apply     ONE transaction, refused unless --approved-plan-fingerprint
 *             equals the plan re-computed inside the transaction — which
 *             covers every record to be written (values, inputs, updatedAt,
 *             cost snapshot) and the whole Working Days Calendar state
 *             (holidays locked against edits for the duration). Guarded
 *             writes (value, indicator, updatedAt and completion unchanged)
 *             that never touch updatedAt, dates, statuses or the
 *             taskSubTypeCost snapshot. Ledger per field: old/new days,
 *             old/new derived cost, cost snapshot, evidence. Verified inside
 *             the transaction: a re-plan finds 0 remaining writes.
 *             Idempotent: re-running with an already-applied fingerprint is
 *             a no-op.
 *   rollback  ONE transaction: restores a v2 run's original values exactly,
 *             only where the record is still exactly as the run left it:
 *             the converted value, AND every guarded column recorded at
 *             apply time (dates, completion, manual override flags, cost
 *             snapshot, updatedAt — compared column by column, so a later
 *             change is detected even if it did not move updatedAt).
 *             Otherwise a conflict aborts everything unless --skip-conflicts.
 *             Refuses runs of any other kind (the v1 tool, in turn, refuses
 *             v2 runs). Idempotent: a rolled-back run is a no-op.
 *   audit     READ ONLY. Exports a run and its ledger (original/recalculated
 *             days and costs, evidence, guard, restore state) to JSON + CSV.
 *   status    Lists v2 runs.
 *
 * Usage (DATABASE_URL selects the database; never printed):
 *   npx tsx scripts/working-days-v2-backfill/cli.ts [dry-run] [--out <dir>]
 *   npx tsx scripts/working-days-v2-backfill/cli.ts apply --approved-plan-fingerprint <hex> --confirm "APPLY WORKING DAYS V2 BACKFILL" [--out <dir>]
 *   npx tsx scripts/working-days-v2-backfill/cli.ts rollback --run <runId> --confirm "ROLLBACK WORKING DAYS V2 BACKFILL" [--skip-conflicts] [--out <dir>]
 *   npx tsx scripts/working-days-v2-backfill/cli.ts audit --run <runId> --out <dir>
 *   npx tsx scripts/working-days-v2-backfill/cli.ts status
 * Inside the ops container only /out (host ./ops-output) survives the
 * container: there, --out must be under /out or the command is refused
 * before doing anything.
 * Production (no tsx): `npm run ops:build` also emits
 * dist/ops/working-days-v2-backfill.cjs — `node dist/ops/working-days-v2-backfill.cjs <command> …`.
 */
import fs from "fs/promises";
import path from "path";
import { PrismaClient, Prisma } from "@prisma/client";
import { loadV2Plan, summarizeV2, FIELD_LABEL, CATEGORIES, V2_KIND, type V2Entry, type V2Field } from "./plan";

/** Same advisory lock as the v1 tool (scripts/working-days-backfill/cli.ts) — the two never run concurrently. */
const LOCK_KEY = "working-days-backfill";
export const APPLY_CONFIRM = "APPLY WORKING DAYS V2 BACKFILL";
export const ROLLBACK_CONFIRM = "ROLLBACK WORKING DAYS V2 BACKFILL";

const COLUMNS: Record<V2Field, { table: string; column: string; flag?: string; completed?: boolean }> = {
  "Project.expectedTotalInitialDays": { table: "Project", column: "expectedTotalInitialDays", flag: "expectedTotalInitialDaysOverridden" },
  "Project.actualTotalDays": { table: "Project", column: "actualTotalDays", flag: "actualTotalDaysOverridden" },
  "ProjectActivity.expectedDays": { table: "ProjectActivity", column: "expectedDays", flag: "expectedDaysOverridden" },
  "ProjectActivity.actualDays": { table: "ProjectActivity", column: "actualDays", completed: true },
};

/**
 * Guarded write of ONE duration: only when the value, the manual indicator
 * (must stay false), the record's updatedAt and (Actual Days) completedAt
 * are exactly as planned. Raw SQL — updatedAt and every other column are
 * never touched. Returns rows affected (1 = written, 0 = changed since).
 */
async function guardedWrite(tx: Prisma.TransactionClient, field: V2Field, recordId: string, from: number | null, to: number | null, updatedAt: string, completedAt: string | null): Promise<number> {
  const c = COLUMNS[field];
  const guards = [`"id" = $2`, `"${c.column}" IS NOT DISTINCT FROM $3`, `"updatedAt" = $4::timestamp`];
  if (c.flag) guards.push(`"${c.flag}" = false`);
  const params: unknown[] = [to, recordId, from, updatedAt.replace("T", " ").replace("Z", "")];
  if (c.completed) {
    guards.push(`"completedAt" IS NOT DISTINCT FROM $5::timestamp`);
    params.push(completedAt ? completedAt.replace("T", " ").replace("Z", "") : null);
  }
  return tx.$executeRawUnsafe(`UPDATE "${c.table}" SET "${c.column}" = $1 WHERE ${guards.join(" AND ")}`, ...params);
}

/**
 * Rollback guard: the columns of a record that a later legitimate change can
 * touch and that the converted durations depend on or sit beside — dates,
 * completion, every manual override flag, the cost snapshot (+ its sub-type)
 * and updatedAt. The converted durations themselves are NOT included (two
 * fields of one record may be converted by the same run). Read as Postgres
 * text, so the comparison is exact and representation-stable.
 */
export const GUARD_COLUMNS: Record<"Project" | "ProjectActivity", string[]> = {
  Project: ["expectedStartDate", "expectedFinishDate", "startDate", "endDate", "expectedTotalInitialDaysOverridden", "actualTotalDaysOverridden", "updatedAt"],
  ProjectActivity: ["expectedStartDate", "expectedFinishDate", "startDate", "completedAt", "isCompleted", "expectedDaysOverridden", "taskSubTypeCost", "taskSubTypeId", "updatedAt"],
};
type Guard = Record<string, string | null>;

async function readGuard(tx: Prisma.TransactionClient, entity: "Project" | "ProjectActivity", id: string, lock: boolean): Promise<Guard | null> {
  const cols = GUARD_COLUMNS[entity].map((c) => `"${c}"::text AS "${c}"`).join(", ");
  const rows = await tx.$queryRawUnsafe<Guard[]>(`SELECT ${cols} FROM "${entity}" WHERE id = $1${lock ? " FOR UPDATE" : ""}`, id);
  return rows[0] ?? null;
}

/** Guarded columns whose current value differs from the recorded one (missing recorded guard = every column). */
function guardDiff(entity: "Project" | "ProjectActivity", recorded: unknown, current: Guard): string[] {
  const rec = recorded && typeof recorded === "object" && !Array.isArray(recorded) ? (recorded as Record<string, unknown>) : null;
  return GUARD_COLUMNS[entity].filter((c) => !rec || !(c in rec) || (rec[c] ?? null) !== (current[c] ?? null));
}

const TX = { timeout: 10 * 60 * 1000, maxWait: 60 * 1000 }; // READ COMMITTED (default): each statement sees rows committed before it — after the locks below.

export async function dryRun(prisma: PrismaClient) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
    const plan = await loadV2Plan(tx);
    return { plan, summary: summarizeV2(plan) };
  }, TX);
}

export async function apply(prisma: PrismaClient, approvedFingerprint: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${LOCK_KEY}'))::text`);
    // Idempotency: this exact approved plan was already applied.
    const already = await tx.durationBackfillRun.findFirst({ where: { kind: V2_KIND, planFingerprint: approvedFingerprint, status: "APPLIED" }, select: { id: true } });
    if (already) return { runId: already.id, alreadyApplied: true, written: 0 };
    // Freeze the calendar for the transaction: holiday edits wait until commit,
    // so the plan below is calculated with exactly the state it records.
    await tx.$executeRawUnsafe(`LOCK TABLE "WorkingCalendar", "WorkingCalendarHoliday" IN SHARE MODE`);
    const prelim = await loadV2Plan(tx);
    if (prelim.writes.length) {
      // Lock every record to be written, then re-plan from the locked state.
      const ids = (entity: string) => Array.from(new Set(prelim.writes.filter((e) => e.entity === entity).map((e) => e.recordId)));
      if (ids("Project").length) await tx.$queryRawUnsafe(`SELECT id FROM "Project" WHERE id = ANY($1) FOR UPDATE`, ids("Project"));
      if (ids("ProjectActivity").length) await tx.$queryRawUnsafe(`SELECT id FROM "ProjectActivity" WHERE id = ANY($1) FOR UPDATE`, ids("ProjectActivity"));
    }
    const plan = await loadV2Plan(tx);
    if (plan.planFingerprint !== approvedFingerprint) {
      throw new Error(`STALE PLAN — refused, nothing written. The approved fingerprint ${approvedFingerprint} no longer matches the current plan ${plan.planFingerprint} (a record to be converted, or the Working Days Calendar, changed since the dry run). Run a new dry run and get it approved.`);
    }
    if (plan.writes.length === 0) return { runId: null as string | null, alreadyApplied: false, written: 0 };
    const summary = summarizeV2(plan);
    // Rollback guard per record, read from the locked rows (unchanged by the writes below).
    const guards = new Map<string, Guard>();
    for (const e of plan.writes) {
      if (guards.has(`${e.entity}:${e.recordId}`)) continue;
      const g = await readGuard(tx, e.entity, e.recordId, false);
      if (!g) throw new Error(`${e.entity} ${e.recordId} disappeared during apply — whole run aborted, nothing written.`);
      guards.set(`${e.entity}:${e.recordId}`, g);
    }
    const run = await tx.durationBackfillRun.create({ data: { kind: V2_KIND, summary: summary as unknown as Prisma.InputJsonValue, planFingerprint: plan.planFingerprint, calendarFingerprint: plan.calendarFingerprint } });
    await tx.durationBackfillChange.createMany({
      data: plan.writes.map((e) => ({
        runId: run.id, entity: e.entity, recordId: e.recordId, field: e.field.split(".")[1], category: e.category,
        oldValue: e.oldValue, newValue: e.newValue, oldOverridden: e.overridden, newOverridden: e.overridden,
        recordUpdatedAt: new Date(e.recordUpdatedAt), evidence: e.evidence,
        unitCost: e.unitCost, oldCost: e.oldCost, newCost: e.newCost,
        recordGuard: guards.get(`${e.entity}:${e.recordId}`) as Prisma.InputJsonValue,
      })),
    });
    for (const e of plan.writes) {
      const n = await guardedWrite(tx, e.field, e.recordId, e.oldValue, e.newValue, e.recordUpdatedAt, e.completedAt);
      if (n !== 1) throw new Error(`Concurrent modification of ${e.entity} ${e.recordId} (${FIELD_LABEL[e.field]}) — whole run aborted, nothing written.`);
    }
    const after = await loadV2Plan(tx);
    if (after.writes.length !== 0) throw new Error(`Post-apply verification failed: ${after.writes.length} field(s) still planned — whole run aborted, nothing written.`);
    return { runId: run.id, alreadyApplied: false, written: plan.writes.length };
  }, TX);
}

export async function rollback(prisma: PrismaClient, runId: string, opts: { skipConflicts: boolean }) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext('${LOCK_KEY}'))::text`);
    const run = await tx.durationBackfillRun.findUnique({ where: { id: runId }, include: { changes: true } });
    if (!run) throw new Error(`Run ${runId} not found.`);
    if (run.kind !== V2_KIND) throw new Error(`Run ${runId} is a "${run.kind}" run — this tool only rolls back ${V2_KIND} runs (v1 runs: scripts/working-days-backfill/cli.ts).`);
    if (run.status === "ROLLED_BACK") return { restored: 0, conflicts: [] as string[], alreadyRolledBack: true };
    const conflicts: string[] = [];
    let restored = 0;
    for (const ch of run.changes) {
      if (ch.restoredAt) continue;
      const field = `${ch.entity}.${ch.field}` as V2Field;
      const entity = ch.entity as "Project" | "ProjectActivity";
      const label = `${ch.entity} ${ch.recordId} ${FIELD_LABEL[field] ?? ch.field}`;
      if (!COLUMNS[field]) { conflicts.push(`${label} (unknown field — not restorable by this tool)`); continue; }
      // Activity Total Actual Days is owned by the date-based contract since
      // migration 20261227090000 — never restored by the completion-era tool.
      if (field === "ProjectActivity.actualDays") { conflicts.push(`${label} (managed by the date-based Total Actual Days contract — not restorable by this tool)`); continue; }
      const current = await readGuard(tx, entity, ch.recordId, true);
      if (!current) { conflicts.push(`${label} (record deleted since the run)`); continue; }
      const changed = guardDiff(entity, ch.recordGuard, current);
      if (changed.length || !ch.recordUpdatedAt) { conflicts.push(`${label} (changed since the run: ${changed.join(", ") || "no recorded updatedAt"})`); continue; }
      const recorded = ch.recordGuard as Guard;
      // Final guarded write: value still what the run wrote, flag still automatic, updatedAt + completion as recorded.
      const n = await guardedWrite(tx, field, ch.recordId, ch.newValue, ch.oldValue, ch.recordUpdatedAt.toISOString(), recorded.completedAt ?? null);
      if (n === 1) {
        restored++;
        await tx.durationBackfillChange.update({ where: { id: ch.id }, data: { restoredAt: new Date() } });
      } else conflicts.push(`${label} (value changed since the run)`);
    }
    if (conflicts.length && !opts.skipConflicts) throw new Error(`Rollback aborted — ${conflicts.length} conflict(s), nothing restored:\n  ${conflicts.join("\n  ")}\nRe-run with --skip-conflicts to restore everything else.`);
    await tx.durationBackfillRun.update({ where: { id: runId }, data: { status: "ROLLED_BACK", rolledBackAt: new Date() } });
    return { restored, conflicts, alreadyRolledBack: false };
  }, TX);
}

// ─── report files ────────────────────────────────────────────────────────────
/** Inside the ops container only /out is a host volume — refuse any other output path there (nothing would be retained). */
export async function resolveOut(out: string | undefined, containerOut = "/out"): Promise<string | undefined> {
  if (!out) return undefined;
  const abs = path.resolve(out);
  const inContainer = await fs.stat(containerOut).then((s) => s.isDirectory()).catch(() => false);
  if (inContainer && abs !== containerOut && !abs.startsWith(containerOut + path.sep)) {
    throw new Error(`Refused: --out ${out} resolves to ${abs}, which is inside the temporary container and would be lost. Use a path under ${containerOut} (the host's ./ops-output).`);
  }
  return abs;
}

export async function auditRun(db: PrismaClient, runId: string) {
  const run = await db.durationBackfillRun.findUnique({ where: { id: runId }, include: { changes: { orderBy: [{ entity: "asc" }, { recordId: "asc" }, { field: "asc" }] } } });
  if (!run) throw new Error(`Run ${runId} not found.`);
  if (run.kind !== V2_KIND) throw new Error(`Run ${runId} is a "${run.kind}" run — this tool only audits ${V2_KIND} runs.`);
  return run;
}

async function writeAudit(db: PrismaClient, runId: string, out: string, extra?: Record<string, unknown>) {
  const run = await auditRun(db, runId);
  const esc = (v: unknown) => (v === null || v === undefined ? "" : `"${String(v).replace(/"/g, '""')}"`);
  const head = ["entity", "record_id", "field", "category", "old_days", "new_days", "unit_cost_eur", "old_cost_eur", "new_cost_eur", "record_updated_at", "restored_at", "evidence", "record_guard"];
  const rows = run.changes.map((c) => [c.entity, c.recordId, c.field, c.category, c.oldValue, c.newValue, c.unitCost?.toFixed(2), c.oldCost?.toFixed(2), c.newCost?.toFixed(2), c.recordUpdatedAt?.toISOString(), c.restoredAt?.toISOString(), c.evidence, c.recordGuard ? JSON.stringify(c.recordGuard) : null].map(esc).join(","));
  await fs.mkdir(out, { recursive: true });
  const base = path.join(out, `working-days-v2-run-${runId}`);
  await fs.writeFile(`${base}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), ...extra, run }, null, 2));
  await fs.writeFile(`${base}.csv`, [head.join(","), ...rows].join("\n") + "\n");
  return [`${base}.json`, `${base}.csv`];
}
function csv(entries: V2Entry[]): string {
  const esc = (v: unknown) => (v === null || v === undefined ? "" : `"${String(v).replace(/"/g, '""')}"`);
  const head = ["entity", "id", "title", "field", "start", "finish", "category", "writes", "existing_days", "proposed_days", "current_rule_days", "unit_cost_eur", "existing_cost_eur", "proposed_cost_eur", "record_updated_at", "evidence"];
  return [head.join(","), ...entries.map((e) => [e.entity, e.recordId, e.title, FIELD_LABEL[e.field], e.start, e.finish, e.category, e.writes, e.oldValue, e.newValue, e.currentRuleValue, e.unitCost, e.oldCost, e.newCost, e.recordUpdatedAt, e.evidence].map(esc).join(","))].join("\n") + "\n";
}

function markdown(entries: V2Entry[], summary: ReturnType<typeof summarizeV2>): string {
  const cell = (v: unknown) => String(v ?? "—").replace(/\|/g, "\\|");
  const tbl = (head: string[], rows: unknown[][]) => [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
  const md: string[] = [
    "# Working-days v2 backfill — dry run", "",
    `Generated ${new Date().toISOString()} in a READ ONLY transaction. Nothing was written.`, "",
    `Plan fingerprint (approve this exact value to apply): \`${summary.planFingerprint}\``, "",
    `Working Days Calendar: ${summary.activeHolidays} active holidays, state fingerprint \`${summary.calendarFingerprint}\`.`,
    `Scope: ${summary.context.projects} Projects, ${summary.context.activities} Activities. Override indicators maintained since: Projects ${summary.context.projectIndicatorSince}, Activities ${summary.context.activityIndicatorSince}.`, "",
    "## Provenance by field", "",
    tbl(["field", ...CATEGORIES], Object.entries(summary.byField).map(([f, c]) => [f, ...CATEGORIES.map((k) => (c as Record<string, number>)[k])])), "",
    "## Activity cost impact (taskSubTypeCost snapshot × days, EUR)", "",
    tbl(["", "before", "after"], [["Estimated Cost", summary.financial.estimatedCostBeforeEUR, summary.financial.estimatedCostAfterEUR], ["Actual Cost", summary.financial.actualCostBeforeEUR, summary.financial.actualCostAfterEUR]]), "",
  ];
  const section = (title: string, list: V2Entry[]) => {
    md.push(`## ${title} (${list.length})`, "");
    md.push(list.length ? tbl(["entity", "id", "title", "field", "range", "existing", "proposed", "current rule", "existing cost", "proposed cost", "evidence"], list.map((e) => [e.entity === "Project" ? "Project" : "Activity", e.recordId, e.title, FIELD_LABEL[e.field], `${e.start ?? "—"} → ${e.finish ?? "—"}`, e.oldValue, e.newValue, e.currentRuleValue, e.oldCost, e.newCost, e.evidence])) : "None.", "");
  };
  section("Would be converted (ELIGIBLE)", entries.filter((e) => e.writes));
  section("Protected — manual overrides", entries.filter((e) => e.category === "PROTECTED_MANUAL"));
  section("Protected — historical imports", entries.filter((e) => e.category === "PROTECTED_HISTORICAL_IMPORT"));
  section("Uncertain — excluded", entries.filter((e) => e.category.startsWith("UNCERTAIN_")));
  section("No stored value — never filled", entries.filter((e) => e.category === "NO_VALUE"));
  md.push(`## Project cost rollups that would change (${summary.projectRollups.length})`, "");
  md.push(summary.projectRollups.length ? tbl(["project id", "title", "estimated before", "estimated after", "actual before", "actual after"], summary.projectRollups.map((r) => [r.projectId, r.title, r.estimatedBefore, r.estimatedAfter, r.actualBefore, r.actualAfter])) : "None.", "");
  md.push(`ALREADY_CURRENT rows (${entries.filter((e) => e.category === "ALREADY_CURRENT").length}) are listed in the CSV only.`, "");
  return md.join("\n");
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const cmd = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : "dry-run";
  const prisma = new PrismaClient();
  try {
    const out = await resolveOut(arg("--out"));
    if (cmd === "dry-run") {
      const { plan, summary } = await dryRun(prisma);
      if (out) {
        await fs.mkdir(out, { recursive: true });
        await fs.writeFile(path.join(out, "working-days-v2-dry-run.md"), markdown(plan.entries, summary));
        await fs.writeFile(path.join(out, "working-days-v2-dry-run.csv"), csv(plan.entries));
        await fs.writeFile(path.join(out, "working-days-v2-dry-run.json"), JSON.stringify(summary, null, 2));
      }
      console.log(JSON.stringify({ mode: "dry-run (read-only)", ...summary, projectRollups: summary.projectRollups.length, outputs: out ? ["md", "csv", "json"].map((x) => path.join(out, `working-days-v2-dry-run.${x}`)) : [] }, null, 2));
    } else if (cmd === "apply") {
      const fp = arg("--approved-plan-fingerprint");
      if (!fp || !/^[0-9a-f]{64}$/.test(fp)) throw new Error("apply requires --approved-plan-fingerprint <64-hex> from an approved dry run");
      if (arg("--confirm") !== APPLY_CONFIRM) throw new Error(`apply requires --confirm "${APPLY_CONFIRM}"`);
      const result = await apply(prisma, fp);
      const files = out && result.runId ? await writeAudit(prisma, result.runId, out, { command: "apply", result }) : [];
      console.log(JSON.stringify({ ...result, outputs: files }, null, 2));
    } else if (cmd === "rollback") {
      const runId = arg("--run");
      if (!runId) throw new Error("rollback requires --run <runId>");
      if (arg("--confirm") !== ROLLBACK_CONFIRM) throw new Error(`rollback requires --confirm "${ROLLBACK_CONFIRM}"`);
      const result = await rollback(prisma, runId, { skipConflicts: process.argv.includes("--skip-conflicts") });
      const files = out ? await writeAudit(prisma, runId, out, { command: "rollback", result }) : [];
      console.log(JSON.stringify({ ...result, outputs: files }, null, 2));
    } else if (cmd === "audit") {
      const runId = arg("--run");
      if (!runId || !out) throw new Error("audit requires --run <runId> --out <dir>");
      console.log(JSON.stringify({ mode: "audit (read-only)", outputs: await writeAudit(prisma, runId, out, { command: "audit" }) }, null, 2));
    } else if (cmd === "status") {
      const runs = await prisma.durationBackfillRun.findMany({ where: { kind: V2_KIND }, orderBy: { appliedAt: "asc" }, include: { _count: { select: { changes: true } } } });
      console.log(JSON.stringify(runs.map((r) => ({ id: r.id, status: r.status, appliedAt: r.appliedAt, rolledBackAt: r.rolledBackAt, planFingerprint: r.planFingerprint, changes: r._count.changes })), null, 2));
    } else {
      throw new Error(`Unknown command "${cmd}" (dry-run | apply | rollback | audit | status)`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
