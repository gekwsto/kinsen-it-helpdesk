/**
 * Browser verification —
 *  D. Project Edit "Department Belongs to": lists every active Department
 *     (incl. ones outside the editor's memberships), searchable, Company
 *     disambiguation for same-named Departments; choosing a Department the
 *     editor may not transfer to is still refused server-side (nothing moves).
 *  R. Resource Planning rows: active department membership AND Activity
 *     participation (owner / assignee); non-members (an Administrator
 *     included) and members without Activities hidden by default; "Show
 *     eligible users" adds eligible MEMBERS only; Activities outside the
 *     visible range and the Expected mode never change rows.
 * Synthetic data only.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-department-picker-and-rp-membership.ts
 */
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, ActivityStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const RUN = Date.now();
const T = `BVDP ${RUN}`;
const PASSWORD = "BvDp123!";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function login(page: Page, email: string) {
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
}

async function main() {
  const ids = { users: [] as string[], depts: [] as string[], companies: [] as string[], projects: [] as string[], activities: [] as string[] };
  const browser = await chromium.launch();
  try {
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mk = async (tag: string, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `bvdp-${tag}-${RUN}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const dept = async (name: string, slug: string) => { const d = await createDepartment({ name, slug: `${slug}-${RUN}` }); ids.depts.push(d.id); return d; };
    const member = (userId: string, departmentId: string, role: DepartmentRole) => membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

    // ── D fixtures ──
    const editor = await mk("editor");
    const deptA = await dept(`${T} Alpha`, "bvdp-a");
    const deptC = await dept(`${T} Charlie`, "bvdp-c"); // editor has NO membership here
    await member(editor.id, deptA.id, DepartmentRole.DEPARTMENT_ADMIN);
    const co1 = await prisma.company.create({ data: { name: `${T} Co One`, normalizedName: `bvdp co one ${RUN}` } });
    const co2 = await prisma.company.create({ data: { name: `${T} Co Two`, normalizedName: `bvdp co two ${RUN}` } });
    ids.companies.push(co1.id, co2.id);
    const twin1 = await dept(`${T} Twin`, "bvdp-t1");
    const twin2 = await dept(`${T} Twin`, "bvdp-t2");
    await prisma.department.update({ where: { id: twin1.id }, data: { companyId: co1.id } });
    await prisma.department.update({ where: { id: twin2.id }, data: { companyId: co2.id } });
    const inactive = await dept(`${T} Inactive`, "bvdp-i");
    await prisma.department.update({ where: { id: inactive.id }, data: { isActive: false } });
    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: deptA.id, ownerId: editor.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [deptA.id] });
    ids.projects.push(project.id);

    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await login(page, editor.email);

    console.log("\n=== D. Department Belongs to (Project Edit) ===\n");
    await page.goto(`${BASE_URL}/projects/${project.id}/edit`, { waitUntil: "load" });
    const combo = page.locator("#project-belongs-to");
    await combo.waitFor({ state: "visible", timeout: 60000 });
    await page.waitForFunction(() => !(document.querySelector("#project-belongs-to") as HTMLButtonElement | null)?.disabled, null, { timeout: 60000 });
    check("Current value shown (Alpha)", (await combo.innerText()).includes(`${T} Alpha`));
    await combo.click();
    const field = page.getByTestId("project-workspace-field");
    const search = field.getByPlaceholder("Search departments…");
    await search.fill(`${T} Charlie`);
    check("A Department OUTSIDE the editor's memberships is listed and searchable", (await field.getByRole("option", { name: `${T} Charlie` }).count()) === 1);
    await search.fill(`${T} Twin`);
    const twinLabels = await field.getByRole("option").allInnerTexts();
    check("Same-named Departments are disambiguated by Company", twinLabels.some((l) => l.includes(`${T} Twin · ${T} Co One`)) && twinLabels.some((l) => l.includes(`${T} Twin · ${T} Co Two`)), JSON.stringify(twinLabels));
    await search.fill(`${T} Inactive`);
    check("Inactive Departments are not listed", (await field.getByRole("option", { name: `${T} Inactive` }).count()) === 0);
    await search.fill(`${T} Charlie`);
    await field.getByRole("option", { name: `${T} Charlie` }).click();
    await page.getByRole("button", { name: "Save Changes" }).click();
    await page.getByRole("button", { name: "Change and save" }).waitFor({ timeout: 30000 });
    const [patch] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${project.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      page.getByRole("button", { name: "Change and save" }).click(),
    ]);
    check("Choosing it does NOT bypass transfer authorization: PATCH → 403 forbidden_destination", patch.status() === 403 && (await patch.json()).code === "forbidden_destination", String(patch.status()));
    check("…the Project did not move", (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).departmentId === deptA.id);

    // ── R fixtures ──
    console.log("\n=== R. Resource Planning rows ===\n");
    const deptR = await dept(`${T} Ops`, "bvdp-r");
    const viewer = await mk("viewer-admin", Role.ADMIN); // NOT a member; assigned to the Activity
    const memberWorker = await mk("member-worker");
    const memberIdle = await mk("member-idle");
    const outsider = await mk("outsider");
    const projectOwner = await mk("project-owner");
    await member(memberWorker.id, deptR.id, DepartmentRole.AGENT_ASSIGNEE);
    await member(memberIdle.id, deptR.id, DepartmentRole.AGENT_ASSIGNEE);
    await member(projectOwner.id, deptR.id, DepartmentRole.AGENT_ASSIGNEE);
    const pr = await fixtureCreateProject(prisma, { data: { title: `${T} Ops Project`, departmentId: deptR.id, ownerId: projectOwner.id, owners: { connect: [{ id: projectOwner.id }] }, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [deptR.id] });
    ids.projects.push(pr.id);
    const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
    // Dated far outside the default visible window — participation must not depend on it.
    const act = await fixtureCreateActivity(prisma, { data: { title: `${T} Ops Activity`, projectId: pr.id, departmentId: deptR.id, status: ActivityStatus.IN_PROGRESS, startDate: d("2020-03-02"), dueDate: d("2020-03-06"), expectedStartDate: d("2020-03-02"), expectedFinishDate: d("2020-03-06"), ownerId: memberWorker.id, assignedUsers: { connect: [{ id: memberWorker.id }, { id: outsider.id }, { id: viewer.id }] } } }, { workspaces: [deptR.id] });
    ids.activities.push(act.id);

    const page2 = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await login(page2, viewer.email);
    const rowNames = async (extra = "") => {
      await page2.goto(`${BASE_URL}/projects/resource-planning?departmentId=${deptR.id}&view=week${extra}`, { waitUntil: "load" });
      await page2.getByTestId("rp-show-eligible").waitFor({ timeout: 120000 });
      await page2.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      return (await page2.locator("p.text-xs.font-medium.truncate").allInnerTexts()).filter((n) => n.startsWith(T)).sort();
    };
    const name = (u: { name: string | null }) => u.name!;
    let rows = await rowNames();
    check("Member OWNING an Activity is visible — even though the Activity is outside the visible range", rows.includes(name(memberWorker)), JSON.stringify(rows));
    check("Member without Activities is hidden by default", !rows.includes(name(memberIdle)));
    check("Non-member Related User is hidden", !rows.includes(name(outsider)));
    check("Administrator who is a Related User of the Activity but not a member is hidden (no bypass)", !rows.includes(name(viewer)));
    check("Member who only owns the Project (no Activity) is hidden", !rows.includes(name(projectOwner)));
    check("Default rows are exactly the qualifying member", JSON.stringify(rows) === JSON.stringify([name(memberWorker)]), JSON.stringify(rows));
    rows = await rowNames("&timeline=expected");
    check("Expected mode shows the same rows", JSON.stringify(rows) === JSON.stringify([name(memberWorker)]), JSON.stringify(rows));
    rows = await rowNames("&eligible=1");
    check("Show eligible users ON adds eligible members without Activities (member-idle, project-owner member)", rows.includes(name(memberIdle)) && rows.includes(name(projectOwner)) && rows.includes(name(memberWorker)), JSON.stringify(rows));
    check("…but never non-members (outsider, Administrator)", !rows.includes(name(outsider)) && !rows.includes(name(viewer)));
    check("No crash", !/Application error|Something went wrong/i.test(await page2.locator("body").innerText()));

    console.log("\n=== E. Resource Planning empty state (per mode) ===\n");
    const deptEmpty = await dept(`${T} Empty`, "bvdp-e"); // no members at all
    const emptyState = async (deptId: string, extra = "") => {
      await page2.goto(`${BASE_URL}/projects/resource-planning?departmentId=${deptId}&view=week${extra}`, { waitUntil: "load" });
      await page2.getByTestId("rp-show-eligible").waitFor({ timeout: 120000 });
      const box = page2.getByTestId("resource-planning-empty");
      const visible = await box.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
      return { visible, text: visible ? (await box.innerText()).replace(/\s+/g, " ").trim() : "", rows: await page2.locator("p.text-xs.font-medium.truncate").count() };
    };
    const withRows = await emptyState(deptR.id);
    check("Empty state absent when the board has rows", !withRows.visible && withRows.rows > 0);
    const emptyDefault = await emptyState(deptR.id, "&status=COMPLETED"); // no COMPLETED Activities in deptR
    check("Default mode, no Owners: \"No Activity Owners found\" + Owner-based supporting text",
      emptyDefault.visible && emptyDefault.rows === 0 && emptyDefault.text === "No Activity Owners found No active department members own Activities matching the current filters. Activities without an Owner appear under Unscheduled.", emptyDefault.text);
    const emptyEligible = await emptyState(deptEmpty.id, "&eligible=1");
    check("Show eligible users mode, no eligible members: \"No eligible users found\" + \"No eligible department members match the current filters.\"",
      emptyEligible.visible && emptyEligible.rows === 0 && emptyEligible.text === "No eligible users found No eligible department members match the current filters.", emptyEligible.text);
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: ids.activities } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN) } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
