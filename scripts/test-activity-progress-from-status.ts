/**
 * Activity progress is derived from status via the ONE global
 * status→percentage mapping (GlobalActivityStatusConfig — Multi-Workspace
 * D1; legacy per-department ActivityProgressConfig rows are read-only
 * history and never consulted). There is NO numeric runtime fallback: a
 * disabled status is a real configuration error.
 *  - WRITE paths (getActivityProgressFromStatus) THROW
 *    ActivityProgressConfigurationError on a disabled status.
 *  - READ paths (resolveProgress) return ok:false on a disabled status.
 *
 * Tests:
 *  1. Two departments with DIFFERENT legacy rows resolve the SAME global
 *     percentage for the same status (legacy rows ignored).
 *  2. The bulk loader + resolveProgress agree with the single helper.
 *  3. A globally DISABLED status: write path throws (never a number), read
 *     path returns ok:false reason 'disabled', and a gap is logged.
 *  4. A departmentId:null (legacy) activity resolves the global mapping.
 *  5. Write-path rejection for a disabled status creates nothing.
 *  6. Status changes store the CURRENT global percentage.
 *  7. recalculateProjectRollup averages STORED progress — a later global
 *     edit never recalculates existing Activities or the Project.
 *
 * Usage: npx tsx scripts/test-activity-progress-from-status.ts
 * Requires a reachable DATABASE_URL — reports clearly and exits if unreachable.
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { prisma } from "@/lib/prisma";
import { AuthProvider, ActivityStatus, ActivityPriority, ProjectStatus, Role } from "@prisma/client";
import {
  getActivityProgressFromStatus,
  getProgressConfigsForDepartments,
  resolveProgress,
  ActivityProgressConfigurationError,
  __resetReportedGapsForTests,
} from "@/lib/activities/activity-progress";
import { recalculateProjectRollup } from "@/lib/projects/progress-rollup";
import { getDefaultLegacyDepartmentId } from "@/lib/services/department-service";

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

const RUN_ID = Date.now();
const originalConsoleError = console.error;
let capturedErrors: string[] = [];
async function withCapturedGapLogs<T>(fn: () => Promise<T>): Promise<T> {
  capturedErrors = [];
  console.error = (...args: unknown[]) => {
    capturedErrors.push(args.map(String).join(" "));
  };
  try {
    return await fn();
  } finally {
    console.error = originalConsoleError;
  }
}

async function throws(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (err) {
    return err instanceof ActivityProgressConfigurationError;
  }
}

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL in this environment — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  }

  let itDept: Awaited<ReturnType<typeof prisma.department.create>> | undefined;
  let salesDept: Awaited<ReturnType<typeof prisma.department.create>> | undefined;
  let owner: Awaited<ReturnType<typeof prisma.user.create>> | undefined;
  let project: Awaited<ReturnType<typeof prisma.project.create>> | undefined;
  const activityIds: string[] = [];
  const configIds: string[] = [];

  try {
    itDept = await prisma.department.create({ data: { name: `Test IT Dept ${RUN_ID}`, slug: `test-it-dept-${RUN_ID}` } });
    salesDept = await prisma.department.create({ data: { name: `Test Sales Dept ${RUN_ID}`, slug: `test-sales-dept-${RUN_ID}` } });
    owner = await prisma.user.create({ data: { email: `test-progress-${RUN_ID}@kinsen.gr`, authProvider: AuthProvider.CREDENTIALS, role: Role.USER } });

    const globalRows = await prisma.globalActivityStatusConfig.findMany();
    const g = (st: ActivityStatus) => globalRows.find((r) => r.status === st)!;
    check("Global mapping has exactly one row per Activity status", globalRows.length === Object.values(ActivityStatus).length);

    console.log("Same status, different LEGACY department rows — both resolve the one global percentage\n");
    const itTodo = await prisma.activityProgressConfig.create({ data: { departmentId: itDept.id, status: ActivityStatus.TODO, progressPercent: 3, sortOrder: 0 } });
    const salesTodo = await prisma.activityProgressConfig.create({ data: { departmentId: salesDept.id, status: ActivityStatus.TODO, progressPercent: 10, sortOrder: 0 } });
    const salesInProgress = await prisma.activityProgressConfig.create({ data: { departmentId: salesDept.id, status: ActivityStatus.IN_PROGRESS, progressPercent: 60, sortOrder: 1 } });
    configIds.push(itTodo.id, salesTodo.id, salesInProgress.id);
    check("IT TODO resolves to the global TODO percentage", (await getActivityProgressFromStatus(itDept.id, ActivityStatus.TODO)) === g(ActivityStatus.TODO).progressPercent);
    check("Sales TODO resolves to the SAME global percentage (its legacy 10% row is ignored)", (await getActivityProgressFromStatus(salesDept.id, ActivityStatus.TODO)) === g(ActivityStatus.TODO).progressPercent);
    check("Sales IN_PROGRESS resolves to the global percentage (legacy 60% ignored)", (await getActivityProgressFromStatus(salesDept.id, ActivityStatus.IN_PROGRESS)) === g(ActivityStatus.IN_PROGRESS).progressPercent);

    console.log("\nBulk loader agrees with the single-activity helper\n");
    const bulkConfigs = await getProgressConfigsForDepartments([itDept.id, salesDept.id]);
    for (const dept of [itDept.id, salesDept.id, null]) {
      for (const st of Object.values(ActivityStatus)) {
        const r = resolveProgress(bulkConfigs, dept, st);
        if (!(r.ok && r.percent === g(st).progressPercent)) check(`resolveProgress(bulk, ${dept}, ${st}) === global`, false);
      }
    }
    check("resolveProgress(bulk, any department incl. legacy null, any status) === the global mapping", true);

    console.log("\nA globally DISABLED status: throws / ok:false, never a number, and logs a gap\n");
    const onHold = g(ActivityStatus.ON_HOLD);
    await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.ON_HOLD }, data: { isEnabled: false } });
    try {
      __resetReportedGapsForTests();
      const disabledThrew = await withCapturedGapLogs(() => throws(() => getActivityProgressFromStatus(itDept!.id, ActivityStatus.ON_HOLD)));
      check("Disabled ON_HOLD throws instead of returning its stored percentage", disabledThrew);
      check("A configuration gap was logged for the disabled status", capturedErrors.some((e) => e.includes("configuration gap") && e.includes("DISABLED")));
      const disabledResolution = resolveProgress(await getProgressConfigsForDepartments([itDept.id]), itDept.id, ActivityStatus.ON_HOLD);
      check("resolveProgress for the disabled status returns ok:false reason 'disabled'", disabledResolution.ok === false && disabledResolution.reason === "disabled");

      project = await fixtureCreateProject(prisma, { data: { title: `Test Progress Project ${RUN_ID}`, status: ProjectStatus.IN_PROGRESS, departmentId: itDept.id, ownerId: owner.id } });
      const before = await prisma.projectActivity.count({ where: { projectId: project.id } });
      let writeRejected = false;
      try {
        await fixtureCreateActivity(prisma, {
          data: { title: `Should never be created ${RUN_ID}`, status: ActivityStatus.ON_HOLD, priority: ActivityPriority.MEDIUM, departmentId: itDept.id, projectId: project.id, progress: await getActivityProgressFromStatus(itDept.id, ActivityStatus.ON_HOLD) },
        });
      } catch (err) {
        writeRejected = err instanceof ActivityProgressConfigurationError;
      }
      check("Creating an activity in a disabled status throws and rejects the write", writeRejected);
      check("No activity row was created when the write was rejected", (await prisma.projectActivity.count({ where: { projectId: project.id } })) === before);
    } finally {
      await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.ON_HOLD }, data: { isEnabled: onHold.isEnabled } });
    }

    console.log("\nA departmentId:null (legacy) activity resolves the global mapping\n");
    check("departmentId:null COMPLETED resolves to the global COMPLETED percentage", (await getActivityProgressFromStatus(null, ActivityStatus.COMPLETED)) === g(ActivityStatus.COMPLETED).progressPercent);
    void getDefaultLegacyDepartmentId;

    console.log("\nCreate / status change store the CURRENT global percentage\n");
    const created = await fixtureCreateActivity(prisma, {
      data: { title: `Test Progress Activity ${RUN_ID}`, status: ActivityStatus.IN_PROGRESS, priority: ActivityPriority.MEDIUM, departmentId: salesDept.id, projectId: project!.id, progress: await getActivityProgressFromStatus(salesDept.id, ActivityStatus.IN_PROGRESS) },
    });
    activityIds.push(created.id);
    check("New Sales IN_PROGRESS activity stores the global percentage (not the legacy 60%)", created.progress === g(ActivityStatus.IN_PROGRESS).progressPercent);
    const moved = await prisma.projectActivity.update({ where: { id: created.id }, data: { status: ActivityStatus.COMPLETED, isCompleted: true, completedAt: new Date(), progress: await getActivityProgressFromStatus(salesDept.id, ActivityStatus.COMPLETED) } });
    check("Moving to COMPLETED stores the global COMPLETED percentage", moved.progress === g(ActivityStatus.COMPLETED).progressPercent);

    console.log("\nrecalculateProjectRollup averages STORED progress; a later global edit never recalculates history\n");
    const second = await fixtureCreateActivity(prisma, {
      data: { title: `Test Progress Activity 2 ${RUN_ID}`, status: ActivityStatus.IN_PROGRESS, priority: ActivityPriority.MEDIUM, departmentId: itDept.id, projectId: project!.id, progress: 40 },
    });
    activityIds.push(second.id);
    await recalculateProjectRollup(project!.id);
    const expected = Math.round((moved.progress + 40) / 2);
    check("Project progress = average of STORED Activity progress (a historical 40% is kept, not re-resolved)", (await prisma.project.findUnique({ where: { id: project!.id } }))?.progress === expected);
    const inProgress = g(ActivityStatus.IN_PROGRESS);
    await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.IN_PROGRESS }, data: { progressPercent: inProgress.progressPercent === 77 ? 78 : 77 } });
    try {
      await recalculateProjectRollup(project!.id);
      check("After a global percentage edit the existing Activity keeps its stored value", (await prisma.projectActivity.findUnique({ where: { id: second.id } }))?.progress === 40);
      check("...and the Project rollup is unchanged", (await prisma.project.findUnique({ where: { id: project!.id } }))?.progress === expected);
    } finally {
      await prisma.globalActivityStatusConfig.update({ where: { status: ActivityStatus.IN_PROGRESS }, data: { progressPercent: inProgress.progressPercent } });
    }
  } finally {
    const cleanupSteps: Array<[string, () => Promise<unknown>]> = [
      ["activities", () => (activityIds.length > 0 ? prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } }) : Promise.resolve())],
      ["project", () => (project ? prisma.project.deleteMany({ where: { id: project.id } }) : Promise.resolve())],
      ["activityProgressConfig", () => (configIds.length > 0 ? prisma.activityProgressConfig.deleteMany({ where: { id: { in: configIds } } }) : Promise.resolve())],
      ["user", () => (owner ? prisma.user.deleteMany({ where: { id: owner.id } }) : Promise.resolve())],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: [itDept?.id, salesDept?.id].filter((x): x is string => !!x) } } })],
    ];
    for (const [label, step] of cleanupSteps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message : err);
      }
    }
    __resetReportedGapsForTests();
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
