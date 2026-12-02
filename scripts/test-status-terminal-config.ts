/**
 * Multi-Workspace D1 update: terminal flags now come from the ONE global
 * configuration; legacy per-department rows are read-only history (still
 * seeded by createDepartment, verified below). Original description:
 * Corrective rewrite: lib/status-terminal.ts must NEVER decide a status is
 * terminal from its name or enum value at read time. This proves:
 *  - custom terminal configuration works (a status marked terminal behaves
 *    terminal, regardless of what it's named),
 *  - custom NON-terminal configuration overrides regardless of the status
 *    name (including COMPLETED/CANCELLED themselves — the exact names a
 *    naive implementation would be tempted to hardcode),
 *  - there is no silent hardcoded fallback: deleting a department's rows
 *    and re-querying produces the SAME fixed fail-safe value for every
 *    status (not a per-name guess) and logs a configuration gap,
 *  - every existing department has a FULL row set after the backfill
 *    migration (prisma/migrations/20260729000000_add_priority_config_and_backfill) —
 *    queried directly against the real DB, not assumed,
 *  - createDepartment() gives a brand-new department the same full row set
 *    immediately, with no gap window.
 *
 * Usage: npx tsx scripts/test-status-terminal-config.ts
 * Requires a reachable DATABASE_URL — reports clearly and exits if unreachable.
 */
import { prisma } from "@/lib/prisma";
import { ProjectStatus, ActivityStatus } from "@prisma/client";
import {
  getProjectTerminalConfigsForDepartments,
  getActivityTerminalConfigsForDepartments,
  resolveProjectTerminal,
  resolveActivityTerminal,
  isProjectStatusTerminal,
  isActivityStatusTerminal,
  __resetReportedGapsForTests,
} from "@/lib/status-terminal";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const RUN_ID = Date.now();

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL in this environment — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  let deptA: { id: string } | undefined;
  let deptB: { id: string } | undefined;
  let freshDept: { id: string } | undefined;

  try {
    // Snapshotted BEFORE this test creates any of its own (deliberately
    // partially-configured, for override testing below) fixture departments
    // — this check is about every REAL pre-existing department in this
    // database, not this script's own in-progress fixtures.
    // The BACKFILL migration's guarantee covers departments that existed
    // when it ran (read from _prisma_migrations, never assumed). Departments
    // created later are covered by the creation paths themselves
    // (createDepartment — verified below — and the SQLGeneral sync), not by
    // the migration; legacy local fixtures created by older scripts via raw
    // prisma.department.create (bypassing both) are reported, left untouched,
    // and proven to resolve through the runtime fail-safe instead.
    console.log("\nVerifying every department that existed when the backfill migration ran has a full row set...\n");
    const backfillRows: { finished_at: Date | null }[] = await prisma.$queryRaw`SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = '20260729000000_add_priority_config_and_backfill' AND finished_at IS NOT NULL`;
    check("(precondition) The backfill migration 20260729000000_add_priority_config_and_backfill has been applied", backfillRows.length === 1 && !!backfillRows[0].finished_at);
    const backfillFinishedAt = backfillRows[0]?.finished_at ?? new Date(0);
    const preexistingDepartmentIds = (await prisma.department.findMany({ where: { createdAt: { lte: backfillFinishedAt } }, select: { id: true } })).map((d) => d.id);
    const preexistingProjectCounts = await prisma.projectStatusConfig.groupBy({ by: ["departmentId"], _count: { _all: true }, where: { departmentId: { in: preexistingDepartmentIds } } });
    const preexistingActivityCounts = await prisma.activityStatusConfig.groupBy({ by: ["departmentId"], _count: { _all: true }, where: { departmentId: { in: preexistingDepartmentIds } } });
    const preexistingPriorityCounts = await prisma.activityPriorityConfig.groupBy({ by: ["departmentId"], _count: { _all: true }, where: { departmentId: { in: preexistingDepartmentIds } } });
    const preexistingProjectCountByDept = new Map(preexistingProjectCounts.map((r) => [r.departmentId, r._count._all]));
    const preexistingActivityCountByDept = new Map(preexistingActivityCounts.map((r) => [r.departmentId, r._count._all]));
    const preexistingPriorityCountByDept = new Map(preexistingPriorityCounts.map((r) => [r.departmentId, r._count._all]));
    const missingProjectConfig = preexistingDepartmentIds.filter((id) => (preexistingProjectCountByDept.get(id) ?? 0) !== Object.values(ProjectStatus).length);
    const missingActivityConfig = preexistingDepartmentIds.filter((id) => (preexistingActivityCountByDept.get(id) ?? 0) !== Object.values(ActivityStatus).length);
    const missingPriorityConfig = preexistingDepartmentIds.filter((id) => (preexistingPriorityCountByDept.get(id) ?? 0) !== 4);
    check(`Every department existing at backfill time (${preexistingDepartmentIds.length}) has a full ProjectStatusConfig row set`, missingProjectConfig.length === 0);
    check(`Every department existing at backfill time (${preexistingDepartmentIds.length}) has a full ActivityStatusConfig row set`, missingActivityConfig.length === 0);
    check(`Every department existing at backfill time (${preexistingDepartmentIds.length}) has a full ActivityPriorityConfig row set`, missingPriorityConfig.length === 0);
    check("(precondition) at least one department existed at backfill time — the check above is not vacuous", preexistingDepartmentIds.length > 0);

    // Later departments: report any unconfigured ones (never deleted or
    // modified here) and prove the runtime fail-safe handles them.
    const laterDepartments = await prisma.department.findMany({ where: { createdAt: { gt: backfillFinishedAt } }, select: { id: true, name: true, _count: { select: { projectStatusConfigs: true } } } });
    const unconfiguredLater = laterDepartments.filter((d) => d._count.projectStatusConfigs === 0);
    console.log(`  (info) ${unconfiguredLater.length} department(s) created after the backfill have no ProjectStatusConfig rows (legacy fixtures created outside createDepartment/SQLGeneral sync) — left untouched.`);
    if (unconfiguredLater.length > 0) {
      const sample = unconfiguredLater[0];
      const sampleConfigs = await getProjectTerminalConfigsForDepartments([sample.id]);
      const sampleValues = Object.values(ProjectStatus).map((st) => resolveProjectTerminal(sampleConfigs, sample.id, st));
      const globalProject = await prisma.globalProjectStatusConfig.findMany();
      check("An unconfigured legacy department resolves the GLOBAL terminal flags (Multi-Workspace D1; no crash, no gap)", Object.values(ProjectStatus).every((st, i) => sampleValues[i] === globalProject.find((g) => g.status === st)?.isTerminal));
    }
    const syncSrc = await (await import("node:fs/promises")).readFile("lib/services/sqlgeneral-user-sync-service.ts", "utf8");
    check("The SQLGeneral department-creation path seeds the full config row set right after creating a department", /tx\.department\.create\([\s\S]{0,600}?await ensureStatusAndPriorityConfigForDepartment\(tx, department\.id\)/.test(syncSrc));
    if (missingProjectConfig.length > 0) console.error("  Departments missing ProjectStatusConfig rows:", missingProjectConfig);
    if (missingActivityConfig.length > 0) console.error("  Departments missing ActivityStatusConfig rows:", missingActivityConfig);
    if (missingPriorityConfig.length > 0) console.error("  Departments missing ActivityPriorityConfig rows:", missingPriorityConfig);

    deptA = await prisma.department.create({ data: { name: `Terminal Cfg Test A ${RUN_ID}`, slug: `terminal-cfg-test-a-${RUN_ID}` } });
    deptB = await prisma.department.create({ data: { name: `Terminal Cfg Test B ${RUN_ID}`, slug: `terminal-cfg-test-b-${RUN_ID}` } });
    // deptA/deptB created via raw prisma.department.create (bypassing
    // createDepartment()) to exercise the config rows THIS test controls
    // explicitly — seeded manually below, one row per status, nothing implicit.
    await prisma.projectStatusConfig.createMany({
      data: Object.values(ProjectStatus).map((status) => ({ departmentId: deptA!.id, status, isTerminal: status === "COMPLETED" || status === "CANCELLED" })),
    });
    await prisma.activityStatusConfig.createMany({
      data: Object.values(ActivityStatus).map((status) => ({ departmentId: deptA!.id, status, label: status, isTerminal: status === "COMPLETED" || status === "CANCELLED" })),
    });

    // Multi-Workspace D1: terminal flags are ONE global configuration
    // (GlobalProjectStatusConfig / GlobalActivityStatusConfig). Legacy
    // per-department rows are history and must NOT change resolution; the
    // name-independence guarantees are proven on the GLOBAL rows (restored).
    console.log("\nTesting legacy department rows no longer change resolution...\n");
    await prisma.projectStatusConfig.create({ data: { departmentId: deptB.id, status: ProjectStatus.ON_HOLD, isTerminal: true } });
    await prisma.activityStatusConfig.create({ data: { departmentId: deptB.id, status: ActivityStatus.COMPLETED, label: "Completed", isTerminal: false } });
    check("A legacy deptB row marking ON_HOLD terminal is ignored (global ON_HOLD is non-terminal)", (await isProjectStatusTerminal(deptB.id, ProjectStatus.ON_HOLD)) === false);
    check("A legacy deptB row marking COMPLETED non-terminal is ignored (global COMPLETED is terminal)", (await isActivityStatusTerminal(deptB.id, ActivityStatus.COMPLETED)) === true);

    console.log("\nTesting custom GLOBAL configuration is honoured regardless of status name (both directions)...\n");
    const gp = await prisma.globalProjectStatusConfig.findUniqueOrThrow({ where: { status: ProjectStatus.ON_HOLD } });
    const ga = await prisma.globalActivityStatusConfig.findMany({ where: { status: { in: [ActivityStatus.COMPLETED, ActivityStatus.CANCELLED, ActivityStatus.TODO] } } });
    try {
      await prisma.globalProjectStatusConfig.update({ where: { status: ProjectStatus.ON_HOLD }, data: { isTerminal: true } });
      await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.COMPLETED }, data: { isTerminal: false } });
      await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.CANCELLED }, data: { isTerminal: false } });
      await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.TODO }, data: { isTerminal: true } });
      check("A status marked terminal behaves terminal, regardless of its name (ON_HOLD)", (await isProjectStatusTerminal(deptA.id, ProjectStatus.ON_HOLD)) === true);
      check("COMPLETED configured non-terminal resolves non-terminal — the name is NOT consulted", (await isActivityStatusTerminal(deptA.id, ActivityStatus.COMPLETED)) === false);
      check("CANCELLED configured non-terminal resolves non-terminal — the name is NOT consulted", (await isActivityStatusTerminal(deptA.id, ActivityStatus.CANCELLED)) === false);
      check("TODO configured terminal resolves terminal — the name is NOT consulted either direction", (await isActivityStatusTerminal(deptA.id, ActivityStatus.TODO)) === true);
      const projectConfigs = await getProjectTerminalConfigsForDepartments([deptA.id, deptB.id]);
      const activityConfigs = await getActivityTerminalConfigsForDepartments([deptA.id, deptB.id]);
      check("Bulk loader agrees with the single read (project ON_HOLD)", resolveProjectTerminal(projectConfigs, deptB.id, ProjectStatus.ON_HOLD) === (await isProjectStatusTerminal(deptB.id, ProjectStatus.ON_HOLD)));
      check("Bulk loader agrees with the single read (activity COMPLETED)", resolveActivityTerminal(activityConfigs, deptB.id, ActivityStatus.COMPLETED) === (await isActivityStatusTerminal(deptB.id, ActivityStatus.COMPLETED)));
      check("A department id absent from the bulk map resolves the same global value", resolveProjectTerminal(projectConfigs, "totally-unrelated-id", ProjectStatus.ON_HOLD) === true && resolveActivityTerminal(activityConfigs, "totally-unrelated-id", ActivityStatus.TODO) === true);
    } finally {
      await prisma.globalProjectStatusConfig.update({ where: { status: ProjectStatus.ON_HOLD }, data: { isTerminal: gp.isTerminal } });
      for (const row of ga) await prisma.globalActivityStatusConfig.update({ where: { status: row.status }, data: { isTerminal: row.isTerminal } });
    }

    console.log("\nTesting a department with ZERO legacy rows resolves the global values (no per-name guess, no gap)...\n");
    __resetReportedGapsForTests();
    const noConfigDept = await prisma.department.create({ data: { name: `Terminal Cfg No-Config ${RUN_ID}`, slug: `terminal-cfg-no-config-${RUN_ID}` } });
    check("No-config department: COMPLETED terminal, PLANNING non-terminal (global values)", (await isProjectStatusTerminal(noConfigDept.id, ProjectStatus.COMPLETED)) === true && (await isProjectStatusTerminal(noConfigDept.id, ProjectStatus.PLANNING)) === false);
    await prisma.department.deleteMany({ where: { id: noConfigDept.id } });

    console.log("\nTesting createDepartment() gives a brand-new department a FULL row set immediately (no gap window)...\n");
    freshDept = await createDepartment({ name: `Terminal Cfg Fresh Dept ${RUN_ID}` });
    const freshProjectRows = await prisma.projectStatusConfig.count({ where: { departmentId: freshDept.id } });
    const freshActivityRows = await prisma.activityStatusConfig.count({ where: { departmentId: freshDept.id } });
    const freshPriorityRows = await prisma.activityPriorityConfig.count({ where: { departmentId: freshDept.id } });
    check(`createDepartment() seeds all ${Object.values(ProjectStatus).length} ProjectStatus rows`, freshProjectRows === Object.values(ProjectStatus).length);
    check(`createDepartment() seeds all ${Object.values(ActivityStatus).length} ActivityStatus rows`, freshActivityRows === Object.values(ActivityStatus).length);
    check("createDepartment() also seeds all 4 ActivityPriority rows (Part 2)", freshPriorityRows === 4);
    check("The fresh department's default COMPLETED row is terminal (the documented starter value, not a runtime guess)", (await isProjectStatusTerminal(freshDept.id, ProjectStatus.COMPLETED)) === true);
    check("The fresh department's default PLANNING row is non-terminal", (await isProjectStatusTerminal(freshDept.id, ProjectStatus.PLANNING)) === false);
  } finally {
    console.log("\nCleaning up test data...\n");
    const deptIds = [deptA?.id, deptB?.id, freshDept?.id].filter((x): x is string => !!x);
    const cleanupSteps: Array<[string, () => Promise<unknown>]> = [
      ["project status configs", () => (deptIds.length ? prisma.projectStatusConfig.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
      ["activity status configs", () => (deptIds.length ? prisma.activityStatusConfig.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
      ["activity priority configs", () => (deptIds.length ? prisma.activityPriorityConfig.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
      // createDepartment() (used for freshDept) also creates starter
      // TicketPriority AND TicketStatus rows (ensureStarterPrioritiesForDepartment,
      // ensureStarterStatusesForDepartment) — both have an onDelete: RESTRICT
      // relation to Department, so they must be removed before the
      // department itself or the deletion below silently fails, leaking the
      // department across every run of this script.
      ["priorities", () => (deptIds.length ? prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
      ["statuses", () => (deptIds.length ? prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
      ["departments", () => (deptIds.length ? prisma.department.deleteMany({ where: { id: { in: deptIds } } }) : Promise.resolve())],
    ];
    for (const [label, step] of cleanupSteps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message : err);
      }
    }
    await prisma.$disconnect();
  }

  printSummaryAndExit();
}

main();
