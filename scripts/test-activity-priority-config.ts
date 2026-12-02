/**
 * lib/priority-config.ts — enablement + display order for ActivityPriority.
 * Multi-Workspace D1: now ONE global configuration (GlobalActivityPriorityConfig);
 * legacy per-department rows are read-only history. Original description:
 * department-scoped enablement + display order for
 * ActivityPriority (ActivityPriorityConfig), the real source the Project
 * Gantt Priority filter and Resource Planning's own priority filter both
 * read from (Part 2 corrective — replaced the previous hardcoded
 * URGENT>HIGH>MEDIUM>LOW canonical constant both pages used independently).
 *
 * Tests:
 *  - Two departments with different configured sortOrder produce different
 *    filter option orders for the exact same 4 priorities.
 *  - A priority disabled in one department is excluded from that
 *    department's filter options, but still enabled (and offered) in the
 *    other.
 *  - A disabled priority's records remain resolvable/labelable — disabling
 *    only affects what NEW selection is offered, never existing data.
 *  - No hardcoded fallback: a missing config row resolves to the same
 *    fixed fail-safe (sorts last, stays enabled) for every priority, not a
 *    per-priority guess, and is logged as a gap.
 *  - The bulk loader agrees with buildPriorityFilterOptions end-to-end.
 *
 * Usage: npx tsx scripts/test-activity-priority-config.ts
 * Requires a reachable DATABASE_URL — reports clearly and exits if unreachable.
 */
import { prisma } from "@/lib/prisma";
import { ActivityPriority } from "@prisma/client";
import {
  getActivityPriorityConfigsForDepartments,
  resolvePriorityConfigEntry,
  buildPriorityFilterOptions,
  __resetReportedGapsForTests,
} from "@/lib/priority-config";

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

  try {
    deptA = await prisma.department.create({ data: { name: `Priority Cfg Test A ${RUN_ID}`, slug: `priority-cfg-test-a-${RUN_ID}` } });
    deptB = await prisma.department.create({ data: { name: `Priority Cfg Test B ${RUN_ID}`, slug: `priority-cfg-test-b-${RUN_ID}` } });

    // deptA: standard urgency-first order, all 4 enabled.
    await prisma.activityPriorityConfig.createMany({
      data: [
        { departmentId: deptA.id, priority: ActivityPriority.URGENT, sortOrder: 0, isEnabled: true },
        { departmentId: deptA.id, priority: ActivityPriority.HIGH, sortOrder: 1, isEnabled: true },
        { departmentId: deptA.id, priority: ActivityPriority.MEDIUM, sortOrder: 2, isEnabled: true },
        { departmentId: deptA.id, priority: ActivityPriority.LOW, sortOrder: 3, isEnabled: true },
      ],
    });
    // deptB: DELIBERATELY REVERSED order, and LOW disabled entirely — a
    // real, different department configuration, not the same canonical
    // order re-applied.
    await prisma.activityPriorityConfig.createMany({
      data: [
        { departmentId: deptB.id, priority: ActivityPriority.LOW, sortOrder: 0, isEnabled: false },
        { departmentId: deptB.id, priority: ActivityPriority.MEDIUM, sortOrder: 1, isEnabled: true },
        { departmentId: deptB.id, priority: ActivityPriority.HIGH, sortOrder: 2, isEnabled: true },
        { departmentId: deptB.id, priority: ActivityPriority.URGENT, sortOrder: 3, isEnabled: true },
      ],
    });

    // Multi-Workspace D1 (approved): Activity priorities are ONE global
    // configuration (GlobalActivityPriorityConfig). The per-department rows
    // above are now read-only history — they must no longer change what any
    // department resolves or offers.
    const configMap = await getActivityPriorityConfigsForDepartments([deptA.id, deptB.id]);
    const globalRows = await prisma.globalActivityPriorityConfig.findMany({ orderBy: { sortOrder: "asc" } });
    const globalOrder = globalRows.filter((r) => r.isEnabled).map((r) => r.priority).join(",");

    console.log("\nTesting every department resolves the ONE global order (legacy department rows ignored)...\n");
    const optionsA = buildPriorityFilterOptions(configMap, deptA.id);
    const optionsB = buildPriorityFilterOptions(configMap, deptB.id);
    check("Global configuration has exactly one row per priority", globalRows.length === Object.values(ActivityPriority).length);
    check("deptA's options follow the global order", optionsA.map((o) => o.value).join(",") === globalOrder);
    check("deptB's options ALSO follow the global order — its legacy REVERSED rows no longer apply", optionsB.map((o) => o.value).join(",") === globalOrder);
    check("deptB's legacy 'LOW disabled' row no longer hides LOW (global LOW is enabled)", optionsB.some((o) => o.value === "LOW") === !!globalRows.find((r) => r.priority === "LOW")?.isEnabled);
    check("Legacy department rows are preserved as history (not deleted)", (await prisma.activityPriorityConfig.count({ where: { departmentId: deptB.id } })) === 4);

    console.log("\nTesting a GLOBAL disable applies to every department; existing records stay resolvable...\n");
    const low = globalRows.find((r) => r.priority === ActivityPriority.LOW)!;
    await prisma.globalActivityPriorityConfig.update({ where: { priority: ActivityPriority.LOW }, data: { isEnabled: false } });
    try {
      const disabledMap = await getActivityPriorityConfigsForDepartments([deptA.id, deptB.id]);
      check("Globally disabled LOW is excluded from deptA's options", !buildPriorityFilterOptions(disabledMap, deptA.id).some((o) => o.value === "LOW"));
      check("...and from deptB's options", !buildPriorityFilterOptions(disabledMap, deptB.id).some((o) => o.value === "LOW"));
      const lowEntry = resolvePriorityConfigEntry(disabledMap, deptA.id, ActivityPriority.LOW);
      check("A disabled priority's entry is still readable (existing records stay labelable)", lowEntry.isEnabled === false && lowEntry.sortOrder === low.sortOrder);
      let allMatch = true;
      for (const dept of [deptA.id, deptB.id, null]) {
        for (const priority of Object.values(ActivityPriority)) {
          const viaResolve = resolvePriorityConfigEntry(disabledMap, dept, priority);
          const viaOptions = buildPriorityFilterOptions(disabledMap, dept).find((o) => o.value === priority);
          if (viaResolve.isEnabled !== !!viaOptions) allMatch = false;
        }
      }
      check("buildPriorityFilterOptions always agrees with resolvePriorityConfigEntry (incl. the legacy null department)", allMatch);
    } finally {
      await prisma.globalActivityPriorityConfig.update({ where: { priority: ActivityPriority.LOW }, data: { isEnabled: low.isEnabled } });
    }

    console.log("\nTesting a department with zero legacy rows resolves the same global values...\n");
    __resetReportedGapsForTests();
    const noConfigDept = await prisma.department.create({ data: { name: `Priority Cfg No-Config ${RUN_ID}`, slug: `priority-cfg-no-config-${RUN_ID}` } });
    const emptyMap = await getActivityPriorityConfigsForDepartments([noConfigDept.id]);
    check("A department with no legacy rows gets the global order (no fail-safe gap)", buildPriorityFilterOptions(emptyMap, noConfigDept.id).map((o) => o.value).join(",") === globalOrder);
    await prisma.department.deleteMany({ where: { id: noConfigDept.id } });
  } finally {
    console.log("\nCleaning up test data...\n");
    const deptIds = [deptA?.id, deptB?.id].filter((x): x is string => !!x);
    const cleanupSteps: Array<[string, () => Promise<unknown>]> = [
      ["activity priority configs", () => (deptIds.length ? prisma.activityPriorityConfig.deleteMany({ where: { departmentId: { in: deptIds } } }) : Promise.resolve())],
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
