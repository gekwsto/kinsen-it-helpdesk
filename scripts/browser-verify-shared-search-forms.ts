/**
 * Real-browser regression for the shared searchable checklist
 * (components/shared/searchable-check-list.tsx) on the Goals and Project
 * Edit forms: Enter in its search box filters and never submits the form;
 * filtering, keyboard selection (Space), saving and intentional submission
 * still work.
 *
 *  G1. New Goal — Linked Projects search + Enter → no POST; filter + Space
 *      select; Enter in a regular field (Unit) submits → Goal linked to it.
 *  G2. Edit Goal — search + Enter → no write; select a second Project; Save
 *      button → both linked.
 *  P.  Edit Project — Members / Audience users / Audience departments /
 *      Responsible People search + Enter → no PATCH; select a Member; Enter
 *      in Title submits → Member saved, nothing else changed.
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-shared-search-forms.ts
 */
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const T = `BVSSF ${RUN}`;
const PASSWORD = `Bvssf-${RUN}-Pw!`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}

async function main() {
  const D = await createDepartment({ name: `${T} Dept`, slug: `bvssf-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `bvssf-admin-${RUN}@kinsen.gr`, name: `${T} Admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const member = await prisma.user.create({ data: { email: `bvssf-member-${RUN}@kinsen.gr`, name: `${T} Member`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  const userIds = [admin.id, member.id];
  await membershipFixture.create({ data: { userId: member.id, departmentId: D.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
  const mk = (title: string) => fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: D.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [D.id] });
  const alpha = await mk("Alpha");
  const beta = await mk("Beta");
  const edited = await mk("Edited");
  const projectIds = [alpha.id, beta.id, edited.id];
  const unit = `U${RUN}`;

  const browser = await chromium.launch();
  const writes: string[] = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    page.on("request", (r) => { if (r.method() !== "GET" && /\/api\/(goals|projects)/.test(new URL(r.url()).pathname)) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const enterInSearch = async (p: Page, list: string, label: string, query: string) => {
      const box = p.getByTestId(list).getByLabel(label, { exact: true });
      await box.fill(query);
      await box.press("Enter");
    };
    const checkbox = (p: Page, list: string, text: string) => p.getByTestId(list).locator("label", { hasText: text }).locator('input[type="checkbox"]');

    console.log("\n=== G1. New Goal ===\n");
    await page.goto(`${BASE}/goals/new`);
    const goalList = page.getByTestId("goal-linked-projects");
    await goalList.waitFor({ timeout: 120000 });
    await goalList.getByText(alpha.title).waitFor({ timeout: 30000 });
    await page.fill("#unit", unit);
    let before = writes.length;
    await enterInSearch(page, "goal-linked-projects", "Search projects", alpha.title);
    await page.waitForTimeout(1200);
    check("G1a. Enter in the Linked Projects search → no POST /api/goals, still on /goals/new", writes.length === before && page.url().endsWith("/goals/new") && (await prisma.yearlyGoal.count({ where: { unit } })) === 0, writes.slice(before));
    const listText = await goalList.innerText();
    check("G1b. Search filters (Alpha listed, Beta hidden)", listText.includes(alpha.title) && !listText.includes(beta.title));
    await checkbox(page, "goal-linked-projects", alpha.title).focus();
    await page.keyboard.press("Space");
    check("G1c. Space selects the filtered Project", await checkbox(page, "goal-linked-projects", alpha.title).isChecked());
    await Promise.all([page.waitForURL((u) => /\/goals\/[^/]+$/.test(u.pathname) && !u.pathname.endsWith("/new"), { timeout: 60000 }), page.locator("#unit").press("Enter")]);
    const goal = await prisma.yearlyGoal.findFirst({ where: { unit }, select: { id: true, projects: { select: { id: true } } } });
    check("G1d. Intentional submission (Enter in Unit) creates the Goal linked to Alpha", !!goal && goal.projects.map((p) => p.id).join() === alpha.id, goal);

    console.log("\n=== G2. Edit Goal ===\n");
    await page.goto(`${BASE}/goals/${goal!.id}/edit`);
    await page.getByTestId("goal-linked-projects").getByText(beta.title).waitFor({ timeout: 120000 });
    before = writes.length;
    await enterInSearch(page, "goal-linked-projects", "Search projects", beta.title);
    await page.waitForTimeout(1200);
    check("G2a. Enter in the search → no write request, still on the edit page", writes.length === before && page.url().endsWith(`/goals/${goal!.id}/edit`), writes.slice(before));
    await checkbox(page, "goal-linked-projects", beta.title).check();
    await Promise.all([page.waitForURL((u) => u.pathname === `/goals/${goal!.id}`, { timeout: 60000 }), page.getByRole("button", { name: /save/i }).click()]);
    const goal2 = await prisma.yearlyGoal.findUnique({ where: { id: goal!.id }, select: { projects: { select: { id: true } } } });
    check("G2b. Save button → Goal linked to Alpha AND Beta", [...(goal2?.projects.map((p) => p.id) ?? [])].sort().join() === [alpha.id, beta.id].sort().join(), goal2);

    console.log("\n=== P. Edit Project ===\n");
    await page.goto(`${BASE}/projects/${edited.id}/edit`);
    await page.getByTestId("project-members").getByText(member.name!).waitFor({ timeout: 120000 });
    const titleBefore = (await prisma.project.findUniqueOrThrow({ where: { id: edited.id } })).title;
    before = writes.length;
    await enterInSearch(page, "project-members", "Search members", member.name!);
    await enterInSearch(page, "project-audience", "Search audience users", member.name!);
    await enterInSearch(page, "project-audience-departments", "Search audience departments", D.name);
    await enterInSearch(page, "project-responsible-people", "Search responsible people", member.name!);
    await page.waitForTimeout(1200);
    check("Pa. Enter in Members / Audience users / Audience departments / Responsible People search → no PATCH, still editing", writes.length === before && page.url().endsWith(`/projects/${edited.id}/edit`), writes.slice(before));
    const audienceText = await page.getByTestId("project-audience-departments").innerText();
    check("Pb. Searches filter (Audience departments shows the queried Department)", audienceText.includes(D.name));
    await checkbox(page, "project-members", member.name!).focus();
    await page.keyboard.press("Space");
    check("Pc. Space selects the Member", await checkbox(page, "project-members", member.name!).isChecked());
    await Promise.all([page.waitForURL((u) => u.pathname === `/projects/${edited.id}`, { timeout: 60000 }), page.locator("#title").press("Enter")]);
    const saved = await prisma.project.findUniqueOrThrow({ where: { id: edited.id }, select: { title: true, members: { select: { id: true } }, audience: { select: { id: true } }, responsiblePeople: { select: { id: true } } } });
    check("Pd. Intentional submission (Enter in Title) saves the Member; title, Audience and Responsible People unchanged", saved.members.some((m) => m.id === member.id) && saved.title === titleBefore && saved.audience.length === 0 && saved.responsiblePeople.length === 0, saved);
    await ctx.close();
  } finally {
    await browser.close();
    await prisma.yearlyGoal.deleteMany({ where: { unit } }).catch((e) => console.warn("cleanup goals", e.message));
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: projectIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await (prisma as any).departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: D.id } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: D.id } }).catch((e) => console.warn("cleanup department", e.message));
    const left = (await prisma.project.count({ where: { title: { startsWith: T } } })) + (await prisma.yearlyGoal.count({ where: { unit } })) + (await prisma.user.count({ where: { id: { in: userIds } } })) + (await prisma.department.count({ where: { id: D.id } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
