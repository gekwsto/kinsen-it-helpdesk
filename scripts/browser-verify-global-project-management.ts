/**
 * Browser verification — Global Project Management through dynamic RBAC,
 * through the real UI (synthetic data only, removed afterwards).
 *
 *  A. A "Global Project Manager" (Role.USER + a custom GLOBAL role with
 *     project/activity/projectRequest scope keys and view/create/edit
 *     actions, NO Department Membership) uses Projects, Activities, both
 *     Gantts, Resource Planning, the Projects dashboard, Project Requests and
 *     the Excel export across two Departments. The workspace switcher
 *     accepts a non-member Department. Tickets stay unavailable.
 *  B. A Projects-only global user sees every Department's Projects but no
 *     Activities, Project Requests or Tickets.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-global-project-management.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, Prisma, ProjectStatus, Role, RoleScope } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const PASSWORD = "BvgpmPass123!";
const RUN_ID = Date.now();
const T = `BVGPM ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;

async function login(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
async function visit(page: Page, path: string): Promise<string> {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  return page.locator("body").innerText();
}

/**
 * The Gantt mounts only the rows in (and near) the viewport once a chart has
 * more than ROW_WINDOW_THRESHOLD (150) rows (components/gantt/gantt-chart.tsx).
 * On a populated database the fixture rows can sit far below the first
 * window, so — like a real user — scroll the chart until each title is
 * mounted (or the bottom is reached). Returns which titles were reached and
 * the total row count rendered for the authorized dataset.
 */
async function ganttReach(page: Page, titles: string[]): Promise<{ found: Record<string, boolean>; texts: string }> {
  const found: Record<string, boolean> = Object.fromEntries(titles.map((t) => [t, false]));
  let seen = "";
  const scroller = page.getByTestId("gantt-scroll");
  if ((await scroller.count()) === 0) return { found, texts: await page.locator("body").innerText() };
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  for (let i = 0; i < 2000; i++) {
    const t = await scroller.innerText();
    seen += "\n" + t;
    for (const title of titles) if (t.includes(title)) found[title] = true;
    if (titles.every((x) => found[x])) break;
    const atBottom = await scroller.evaluate((el) => {
      const before = el.scrollTop;
      el.scrollTop = before + Math.max(200, el.clientHeight - 80);
      return el.scrollTop === before;
    });
    await page.waitForTimeout(60);
    if (atBottom) {
      const last = await scroller.innerText();
      seen += "\n" + last;
      for (const title of titles) if (last.includes(title)) found[title] = true;
      break;
    }
  }
  return { found, texts: seen };
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], tickets: [] as string[], subTypes: [] as string[], roleKeys: [] as string[], roleIds: [] as string[] };
  const browser = await chromium.launch();
  try {
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvgpm-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `bvgpm-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);
    const owner = await prisma.user.create({ data: { email: `bvgpm-owner-${RUN_ID}@kinsen.gr`, name: `${T} Owner`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(owner.id);

    const makeRole = async (tag: string, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVGPM_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
      ids.roleKeys.push(r.key);
      ids.roleIds.push(r.id);
      for (const key of keys) {
        const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
        await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
      }
      return r;
    };
    const gpmRole = await makeRole("MANAGER", [
      "project.scope.all", "activity.scope.all", "projectRequest.scope.all",
      "project.view", "project.create", "project.edit",
      "activity.view", "activity.create", "activity.edit", "activity.assign",
      "gantt.view", "resourcePlanning.view",
    ]);
    const poRole = await makeRole("PROJECTS_ONLY", ["project.scope.all", "project.view", "gantt.view"]);
    const makeUser = async (tag: string, customRoleId: string | null, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `bvgpm-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
      ids.users.push(u.id);
      return u;
    };
    const gpm = await makeUser("manager", gpmRole.id);
    const po = await makeUser("projects-only", poRole.id);

    const pA = await fixtureCreateProject(prisma, { data: { title: `${T} Project A`, departmentId: A.id, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date(), endDate: new Date(Date.now() + 20 * 864e5) } });
    const pB = await fixtureCreateProject(prisma, { data: { title: `${T} Project B`, departmentId: B.id, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date(), endDate: new Date(Date.now() + 20 * 864e5) } });
    ids.projects.push(pA.id, pB.id);
    await fixtureCreateActivity(prisma, { data: { title: `${T} Activity A`, departmentId: A.id, projectId: pA.id, startDate: new Date(), dueDate: new Date(Date.now() + 5 * 864e5), assignedUsers: { connect: { id: owner.id } } } });
    const actB = await fixtureCreateActivity(prisma, { data: { title: `${T} Activity B`, departmentId: B.id, projectId: pB.id, startDate: new Date(), dueDate: new Date(Date.now() + 5 * 864e5), assignedUsers: { connect: { id: owner.id } } } });
    const reqB = await prisma.projectRequest.create({ data: { title: `${T} Request B`, description: "Global scope browser fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: B.id, status: "PENDING_APPROVAL" } });
    ids.requests.push(reqB.id);
    const statusB = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: B.id }, orderBy: { order: "asc" }, select: { id: true } });
    const ticketB = await prisma.ticket.create({ data: { title: `${T} Ticket B`, description: "Global scope browser fixture ticket.", statusId: statusB.id, requesterId: owner.id, departmentId: B.id } });
    ids.tickets.push(ticketB.id);

    // ── A. Global Project Manager ──────────────────────────────────────────
    console.log("\nA. Global Project Manager (no Department Membership)");
    const page = await login(browser, gpm.email);
    let text = await visit(page, "/projects");
    check("A1. /projects lists both Departments' Projects (no empty workspace state)", text.includes(`${T} Project A`) && text.includes(`${T} Project B`) && !text.includes("No department access yet") && !CRASH.test(text));
    text = await visit(page, `/projects?departmentId=${B.id}`);
    check("A2. Department filter to a non-member Department shows only its Project", text.includes(`${T} Project B`) && !text.includes(`${T} Project A`));
    text = await visit(page, "/activities");
    check("A3. /activities lists both Departments' Activities", text.includes(`${T} Activity A`) && text.includes(`${T} Activity B`) && !CRASH.test(text));
    text = await visit(page, `/projects/${pB.id}`);
    check("A4. Project detail in a non-member Department renders, with its Activity", text.includes(`${T} Project B`) && text.includes(`${T} Activity B`) && !CRASH.test(text));
    text = await visit(page, "/projects/gantt?departmentId=all");
    {
      // Rows beyond the 150-row render window are reached by scrolling.
      const reach = await ganttReach(page, [`${T} Project A`, `${T} Project B`]);
      check("A5. Project Gantt (All Departments) renders both Projects (reached by scrolling the windowed chart)", reach.found[`${T} Project A`] && reach.found[`${T} Project B`] && !CRASH.test(text), JSON.stringify(reach.found));
    }
    text = await visit(page, "/activities/gantt");
    check("A6. Activity Gantt renders without the empty workspace state", !text.includes("No department access yet") && !CRASH.test(text));
    text = await visit(page, `/projects/resource-planning?departmentId=${B.id}`);
    check("A7. Resource Planning opens for a non-member Department", !text.includes("No accessible department") && !CRASH.test(text) && page.url().includes("/resource-planning"));
    text = await visit(page, "/dashboard");
    check("A8. Dashboard opens on the Projects overview at an explicit ?tab=projects URL (no Ticket workspace)", text.includes("Projects overview") && page.url().includes("tab=projects") && !CRASH.test(text), page.url());
    check("A8b. … and offers no Tickets tab", (await page.getByRole("group", { name: "Dashboard" }).getByRole("button", { name: "Tickets" }).count()) === 0);
    text = await visit(page, "/project-requests?tab=history");
    check("A9. Project Requests History lists a non-member Department's Request", text.includes(`${T} Request B`) && !CRASH.test(text));
    text = await visit(page, `/project-requests/${reqB.id}`);
    check("A10. Request detail renders (read scope) …", text.includes(`${T} Request B`) && !CRASH.test(text));
    check("A11. … with no Approve/Reject decision available", (await page.getByRole("button", { name: /^approve$/i }).count()) === 0 && (await page.getByRole("button", { name: /^reject$/i }).count()) === 0);
    const exportRes = await page.request.get(`${BASE_URL}/api/projects/export?departmentId=${B.id}`);
    check("A12. Excel export for a non-member Department -> 200", exportRes.status() === 200, `got ${exportRes.status()}`);
    const switchRes = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: B.id, permissionKey: "activity.view" } });
    check("A13. Workspace switcher accepts a non-member Department", switchRes.status() === 200, `got ${switchRes.status()}`);
    // /projects is deliberately NOT scoped by the header workspace (it lists
    // every authorized Department); the workspace-scoped views are checked.
    text = await visit(page, "/activities/gantt");
    check("A14. … the header shows it and the workspace-scoped Activity Gantt uses it", text.includes(`${T} Dept B`) && text.includes(`${T} Activity B`) && !text.includes(`${T} Activity A`), text.slice(0, 200));
    text = await visit(page, "/tickets");
    check("A15. Tickets stay unavailable: \"No access to tickets\", Ticket in the selected Department not shown", text.includes("No access to tickets") && !text.includes(`${T} Ticket B`), page.url());
    const ticketApi = await page.request.get(`${BASE_URL}/api/tickets/${ticketB.id}`);
    check("A16. direct Ticket API call -> 403/404", ticketApi.status() === 403 || ticketApi.status() === 404, `got ${ticketApi.status()}`);
    await page.context().close();

    // ── B. Projects-only global access ─────────────────────────────────────
    console.log("\nB. Projects-only global access");
    const pageB = await login(browser, po.email);
    text = await visit(pageB, "/projects");
    check("B1. /projects lists both Departments' Projects", text.includes(`${T} Project A`) && text.includes(`${T} Project B`));
    await visit(pageB, "/activities");
    check("B2. /activities is not available", !pageB.url().includes("/activities"));
    text = await visit(pageB, `/projects/${pB.id}`);
    check("B3. Project detail renders without listing its Activity", text.includes(`${T} Project B`) && !text.includes(`${T} Activity B`));
    text = await visit(pageB, "/projects/gantt?departmentId=all");
    {
      const reach = await ganttReach(pageB, [`${T} Project B`]);
      check("B4. Project Gantt shows Projects but no Activity bars", reach.found[`${T} Project B`] && !reach.texts.includes(`${T} Activity B`), JSON.stringify(reach.found));
    }
    text = await visit(pageB, `/project-requests/${reqB.id}`);
    check("B5. Project Request detail is not exposed", !text.includes(`${T} Request B`));
    const poActivityApi = await pageB.request.get(`${BASE_URL}/api/activities?limit=200`);
    const poActivityBody = poActivityApi.ok() ? JSON.stringify(await poActivityApi.json()) : "";
    check("B6. /api/activities returns none of the Activities", !poActivityBody.includes(`${T} Activity`));
    await pageB.context().close();

    // ── C. Module-aware header + Activity aggregates ────────────────────────
    console.log("\nC. Module-aware header and Activity aggregates");
    const deptRole = await prisma.customRole.create({ data: { key: `BVGPM_DEPT_${RUN_ID}`, name: `${T} DEPT`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roleKeys.push(deptRole.key);
    ids.roleIds.push(deptRole.id);
    for (const key of ["project.view", "activity.view", "ticket.view", "ticket.view.all"]) {
      await prisma.rolePermission.create({ data: { roleKey: deptRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key } })).id } });
    }
    const scopedRole = await makeRole("PROJECT_SCOPE", ["project.scope.all", "project.view", "gantt.view"]);
    const memberUser = await makeUser("member", scopedRole.id);
    await membershipFixture.create({ data: { userId: memberUser.id, departmentId: A.id, role: DepartmentRole.REQUESTER, customRoleId: deptRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    // A request-origin Project in A whose second Activity is in B (cost 100 x 2 days each).
    const subType = await prisma.taskSubType.create({ data: { name: `${T} sub`, cost: new Prisma.Decimal(100) } });
    ids.subTypes.push(subType.id);
    const reqX = await prisma.projectRequest.create({ data: { title: `${T} Request X`, description: "Aggregate fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: A.id, status: "APPROVED" } });
    ids.requests.push(reqX.id);
    const pX = await fixtureCreateProject(prisma, { data: { title: `${T} Project X`, departmentId: A.id, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS, projectRequestId: reqX.id, owners: { connect: { id: owner.id } } } }, { workspaces: [A.id, B.id] });
    ids.projects.push(pX.id);
    for (const [d, tag] of [[A.id, "XA"], [B.id, "XB"]] as const) {
      await fixtureCreateActivity(prisma, { data: { title: `${T} Activity ${tag}`, departmentId: d, projectId: pX.id, taskSubTypeId: subType.id, taskSubTypeCost: new Prisma.Decimal(100), expectedDays: 2 } });
    }
    const pageC = await login(browser, memberUser.email);
    const sel = await pageC.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: B.id, permissionKey: "project.view" } });
    check("C1. selecting non-member Department B from a Projects page -> 200", sel.status() === 200, `got ${sel.status()}`);
    text = await visit(pageC, "/projects/gantt");
    check("C2. header on a Projects page shows the selected Department B", text.includes(`${T} Dept B`), text.slice(0, 300));
    text = await visit(pageC, "/tickets");
    check("C3. header on a Ticket page shows the membership workspace A, not B", text.includes(`${T} Dept A`) && !text.includes(`${T} Dept B`), text.slice(0, 300));
    text = await visit(pageC, "/projects/gantt");
    check("C4. back on Projects, the B selection is preserved", text.includes(`${T} Dept B`));
    text = await visit(pageC, `/projects/${pX.id}`);
    check("C5. Project detail: cost rollup Restricted; hidden Activity not listed; visible one listed", text.includes("Restricted") && text.includes(`${T} Activity XA`) && !text.includes(`${T} Activity XB`) && !text.includes("€400"), text.slice(0, 200));
    await pageC.context().close();

    // ── D. Option B: plain global grants never reach other Departments ──────
    console.log("\nD. Built-in roles without scope; assignment and Director preserved");
    const usr = await makeUser("builtin-user", null, Role.USER);
    const assignee = await makeUser("assignee", null, Role.USER);
    await prisma.projectActivity.update({ where: { id: actB.id }, data: { assignedUsers: { connect: { id: assignee.id } } } });
    const itAgent = await makeUser("it-agent", null, Role.IT_AGENT);
    const director = await makeUser("director", null, Role.DIRECTOR);

    const pageU = await login(browser, usr.email);
    const uApi = await pageU.request.get(`${BASE_URL}/api/activities/${actB.id}`);
    text = await visit(pageU, `/activities/${actB.id}`);
    check("D1. built-in USER (global activity.view, no membership): Activity in B -> API 403, page does not show it", uApi.status() === 403 && !text.includes(`${T} Activity B`) && !CRASH.test(text), `api ${uApi.status()}`);
    await pageU.context().close();

    const pageS = await login(browser, assignee.email);
    text = await visit(pageS, "/my-activities");
    check("D2. assigned USER: My Activities lists the Activity", text.includes(`${T} Activity B`));
    text = await visit(pageS, `/activities/${actB.id}`);
    const sApi = await pageS.request.get(`${BASE_URL}/api/activities/${actB.id}`);
    const sPatch = await pageS.request.patch(`${BASE_URL}/api/activities/${actB.id}`, { data: { title: `${T} hijack` } });
    check("D3. ... opens it (page + API 200) but cannot edit it (PATCH 403)", text.includes(`${T} Activity B`) && sApi.status() === 200 && sPatch.status() === 403, `api ${sApi.status()} patch ${sPatch.status()}`);
    await pageS.context().close();

    const pageI = await login(browser, itAgent.email);
    const iProject = await pageI.request.get(`${BASE_URL}/api/projects/${pB.id}`);
    const iActivity = await pageI.request.get(`${BASE_URL}/api/activities/${actB.id}`);
    const iPatch = await pageI.request.patch(`${BASE_URL}/api/projects/${pB.id}`, { data: { title: `${T} hijack` } });
    text = await visit(pageI, `/projects/${pB.id}`);
    check("D4. built-in IT_AGENT without membership: Project/Activity in B -> 403 (GET and PATCH), page does not show it", iProject.status() === 403 && iActivity.status() === 403 && iPatch.status() === 403 && !text.includes(`${T} Project B`), `p ${iProject.status()} a ${iActivity.status()} patch ${iPatch.status()}`);
    await pageI.context().close();

    const pageD = await login(browser, director.email);
    text = await visit(pageD, `/projects/${pB.id}`);
    const dActivity = await pageD.request.get(`${BASE_URL}/api/activities/${actB.id}`);
    check("D5. DIRECTOR unchanged: opens Project and Activity in B", text.includes(`${T} Project B`) && dActivity.status() === 200, `a ${dActivity.status()}`);
    await pageD.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ title: { contains: T } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["subTypes", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["ticketHistory", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ids.tickets } } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
