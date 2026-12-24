/**
 * Browser verification — participation-based user visibility.
 *
 *  RP. Resource Planning rows: uninvolved administrator and eligible-but-
 *      uninvolved user are absent; participating administrator, project
 *      owner, activity owner and assignee are present (assignee once);
 *      Actual and Expected identical; the unscheduled activity is listed.
 *  PG. Project Gantt "Participant" filter: options = participants only;
 *      choosing a project-level participant shows the project with all its
 *      activities, an activity-level participant only their activity.
 *  AG. Activity Gantt ?userId= shows the participant's activities only.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-participation-visibility.ts [screenshotDir]
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, DepartmentRole } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.argv[2];
const RUN = Date.now();
const PASSWORD = `Pv-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const now = new Date();
  const ymd = (d: Date) => d.toISOString().slice(0, 10);
  const utc = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
  const userIds: string[] = [];
  const dept = await createDepartment({ name: `BVPV Dept ${RUN}`, slug: `bvpv-dept-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const mk = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `bvpv-${tag}-${RUN}@kinsen.gr`, name: `BVPV ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  const viewer = await mk("viewer", Role.ADMIN);
  const adminIdle = await mk("AdminIdle", Role.ADMIN);
  const adminPart = await mk("AdminPart", Role.ADMIN);
  const owner = await mk("Owner");
  const actOwner = await mk("ActOwner");
  const assignee = await mk("Assignee");
  const eligibleIdle = await mk("EligibleIdle");
  await membershipFixture.create({ data: { userId: eligibleIdle.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  await membershipFixture.create({ data: { userId: assignee.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  await membershipFixture.create({ data: { userId: actOwner.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } }); // member + activity owner
  const p1 = await fixtureCreateProject(prisma, {
    data: { title: `BVPV Project ${RUN}`, departmentId: dept.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }, { id: adminPart.id }] }, responsiblePeople: { connect: [{ id: assignee.id }] },
      startDate: utc(-3), endDate: utc(10), expectedStartDate: utc(-3), expectedFinishDate: utc(10) },
  });
  await attachOwnDepartmentWorkspaces({ projectIds: [p1.id] });
  const a1 = await fixtureCreateActivity(prisma, {
    data: { title: `BVPV Scheduled ${RUN}`, projectId: p1.id, departmentId: dept.id, status: ActivityStatus.IN_PROGRESS, ownerId: actOwner.id,
      startDate: utc(0), dueDate: utc(1), expectedStartDate: utc(0), expectedFinishDate: utc(1), assignedUsers: { connect: [{ id: assignee.id }] } },
  });
  await attachOwnDepartmentWorkspaces({ activityIds: [a1.id] });
  const a2 = await fixtureCreateActivity(prisma, {
    data: { title: `BVPV Unscheduled ${RUN}`, projectId: p1.id, departmentId: dept.id, status: ActivityStatus.TODO, assignedUsers: { connect: [{ id: assignee.id }] } },
  });
  await attachOwnDepartmentWorkspaces({ activityIds: [a2.id] });
  const names = { adminIdle: adminIdle.name!, adminPart: adminPart.name!, owner: owner.name!, actOwner: actOwner.name!, assignee: assignee.name!, eligibleIdle: eligibleIdle.name!, viewer: viewer.name! };

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", viewer.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const rpRows = async (timeline: "actual" | "expected") => {
      await page.goto(`${BASE}/projects/resource-planning?departmentId=${dept.id}&view=week&from=${ymd(now)}&timeline=${timeline}`);
      await page.getByText(names.actOwner, { exact: true }).first().waitFor({ timeout: 120000 });
      await page.waitForTimeout(600);
      const body = await page.locator("main").innerText();
      return { body, count: (n: string) => body.split(n).length - 1 };
    };

    console.log("\n=== RP. Resource Planning rows ===\n");
    const act = await rpRows("actual");
    check("RP1. uninvolved administrator has no row", act.count(names.adminIdle) === 0 && act.count(names.viewer) === 0);
    check("RP2. eligible-but-uninvolved user has no row", act.count(names.eligibleIdle) === 0);
    // Owner-based Resource Planning (owner-approved 2026-12-24): active department membership AND Activity OWNERSHIP.
    const rowNames0 = await page.locator("p.text-xs.font-medium.truncate").allInnerTexts();
    check("RP3. the member Activity Owner has a row; the member who is only a Related User (and Project responsible) has none", rowNames0.includes(names.actOwner) && !rowNames0.includes(names.assignee), rowNames0);
    check("RP3b. project-level-only participants (administrator co-owner, project owner — non-members) have NO row", act.count(names.adminPart) === 0 && act.count(names.owner) === 0);
    const rowNames = await page.locator("p.text-xs.font-medium.truncate").allInnerTexts();
    check("RP4. every row appears exactly once", new Set(rowNames).size === rowNames.length, rowNames);
    check("RP5. the unscheduled activity is still listed", act.body.includes(`BVPV Unscheduled ${RUN}`));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/participation-rp-actual.png` });
    const exp = await rpRows("expected");
    const rowNamesExp = await page.locator("p.text-xs.font-medium.truncate").allInnerTexts();
    check("RP6. Expected mode shows exactly the same rows", JSON.stringify(rowNamesExp.slice().sort()) === JSON.stringify(rowNames.slice().sort()) && exp.count(names.adminIdle) === 0);

    console.log("\n=== PG. Project Gantt participant filter ===\n");
    await page.goto(`${BASE}/projects/gantt?departmentId=${dept.id}`);
    await page.getByTestId("gantt-filters").waitFor({ timeout: 120000 });
    await page.locator('button[role="combobox"][id="gantt-filter-participant-card"]').click();
    const opts = (await page.getByRole("option").allTextContents()).map((t) => t.trim());
    check("PG1. Participant options: participants only (no uninvolved admin, no eligible-but-uninvolved user)",
      [names.adminPart, names.owner, names.actOwner, names.assignee].every((n) => opts.includes(n)) && !opts.includes(names.adminIdle) && !opts.includes(names.eligibleIdle) && !opts.includes(names.viewer), opts);
    await page.getByRole("option", { name: names.owner, exact: true }).click();
    await page.waitForURL((u) => u.search.includes("participantId="), { timeout: 30000 });
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
    await page.waitForTimeout(800);
    const actRows = () => page.locator('[data-gantt-row-kind="activity"], [data-gantt-row-kind="milestone"]').count();
    const unschedTxt = async () => (await page.getByTestId("gantt-chart").innerText());
    check("PG2. project owner -> the project with ALL its activities (scheduled + unscheduled)", (await actRows()) === 1 && (await unschedTxt()).includes(`BVPV Unscheduled ${RUN}`));
    await page.goto(`${BASE}/projects/gantt?departmentId=${dept.id}&participantId=${actOwner.id}`);
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
    await page.waitForTimeout(800);
    check("PG3. activity owner -> only their activity under its project", (await actRows()) === 1 && !(await unschedTxt()).includes(`BVPV Unscheduled ${RUN}`));
    await page.goto(`${BASE}/projects/gantt?departmentId=${dept.id}&participantId=${adminIdle.id}`);
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
    await page.waitForTimeout(800);
    check("PG4. uninvolved administrator -> nothing", (await page.locator('[data-gantt-row-kind="project"]').count()) === 0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/participation-gantt.png` });

    console.log("\n=== AG. Activity Gantt ?userId= ===\n");
    await page.goto(`${BASE}/activities/gantt?departmentId=${dept.id}&userId=${actOwner.id}`);
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 120000 });
    await page.waitForTimeout(800);
    const agTxt = await page.getByTestId("gantt-chart").innerText();
    check("AG1. activity owner -> their activity only", agTxt.includes(`BVPV Scheduled ${RUN}`) && !agTxt.includes(`BVPV Unscheduled ${RUN}`));
    await page.goto(`${BASE}/activities/gantt?departmentId=${dept.id}&userId=${owner.id}`);
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 120000 });
    await page.waitForTimeout(800);
    const agOwner = await page.getByTestId("gantt-chart").innerText();
    check("AG2. project owner -> every activity of their project", agOwner.includes(`BVPV Scheduled ${RUN}`) && agOwner.includes(`BVPV Unscheduled ${RUN}`));
  } finally {
    await browser.close();
    await prisma.projectActivity.deleteMany({ where: { id: { in: [a1.id, a2.id] } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: p1.id } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: dept.id } }).catch(() => {});
    await prisma.department.delete({ where: { id: dept.id } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
