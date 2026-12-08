/**
 * Multi-Workspace UI — real browser checks against the running app.
 *
 *  F. Project create form: "Department Belongs to" (single) + "Implemented
 *     by" (multi) with the approved helper texts; Implemented by starts
 *     EMPTY; selecting / removing Workspaces works.
 *  L. Projects list (List view): "Department | Workspace" — Workspace column
 *     immediately after Department, all implementation Workspaces shown;
 *     separate Department (Belongs to) and Workspace filters.
 *  D. Project detail: "Department Belongs to" + "Implemented by" badges;
 *     no "Requester Department".
 *  A. Activities list: Workspace column after Department; New Activity for
 *     a Project offers EVERY active Department (independent of the
 *     Project's Workspaces) and starts empty.
 *  G. Project Gantt is implementation-only: the Project appears under each
 *     implementing Workspace, not under its business-only Department.
 *  M. Mobile (390px): detail page shows both fields without horizontal page scroll.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-multi-workspace.ts
 */
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Mws-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const B = await createDepartment({ name: `BMWS Business ${RUN}`, slug: `bmws-b-${RUN}` });
  const X = await createDepartment({ name: `BMWS Impl X ${RUN}`, slug: `bmws-x-${RUN}` });
  const Y = await createDepartment({ name: `BMWS Impl Y ${RUN}`, slug: `bmws-y-${RUN}` });
  const deptIds = [B.id, X.id, Y.id];
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `bmws-admin-${RUN}@kinsen.gr`, name: `BMWS Admin ${RUN}`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const statuses = await prisma.projectStatusDefinition.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" }, take: 1 });
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
  const inTwoWeeks = new Date(today.getTime() + 14 * 86400000);
  const title = `BMWS Shared Project ${RUN}`;
  // Belongs to B, implemented by X and Y — created transactionally (DB integrity rules).
  const project = await fixtureCreateProject(prisma, {
    data: { title, departmentId: B.id, ownerId: admin.id, statusDefinitionId: statuses[0].id, status: statuses[0].canonicalStatus, startDate: today, endDate: inTwoWeeks, expectedStartDate: today, expectedFinishDate: inTwoWeeks },
  }, { workspaces: [X.id, Y.id] });
  const activity = await fixtureCreateActivity(prisma, {
    data: { title: `BMWS Activity ${RUN}`, projectId: project.id, departmentId: B.id, status: ActivityStatus.IN_PROGRESS, progress: 50, startDate: today, dueDate: inTwoWeeks, expectedStartDate: today, expectedFinishDate: inTwoWeeks, createdById: admin.id },
  }, { workspaces: [X.id] });

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    console.log("\n=== F. Project create form ===\n");
    await page.goto(`${BASE}/projects/new`);
    const implemented = page.getByTestId("project-implemented-by-multiselect");
    await page.locator('[data-testid="project-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
    const formText = await page.locator("main").innerText();
    check("F1. 'Department Belongs to' label + helper text", formText.includes("Department Belongs to") && formText.includes("The department to which this project belongs."));
    check("F2. 'Implemented by' label + helper text", formText.includes("Implemented by") && formText.includes("Select the department(s) responsible for implementing this project."));
    check("F3. Implemented by starts EMPTY", (await implemented.getByTestId("workspace-chip").count()) === 0);
    await page.locator("#project-implemented-by").click();
    await page.getByLabel("Search departments").fill(`BMWS Impl X ${RUN}`);
    await page.getByTestId("workspace-option").filter({ hasText: `BMWS Impl X ${RUN}` }).click();
    await page.getByLabel("Search departments").fill(`BMWS Impl Y ${RUN}`);
    await page.getByTestId("workspace-option").filter({ hasText: `BMWS Impl Y ${RUN}` }).click();
    check("F4. Selecting two Workspaces shows two chips", (await implemented.getByTestId("workspace-chip").count()) === 2);
    await page.getByRole("button", { name: `Remove BMWS Impl Y ${RUN}` }).click();
    check("F5. Removing a chip leaves one", (await implemented.getByTestId("workspace-chip").count()) === 1);

    console.log("\n=== L. Projects list ===\n");
    await page.goto(`${BASE}/projects?view=list&search=${encodeURIComponent(title)}&departmentId=${X.id}`);
    await page.getByText(title).first().waitFor({ timeout: 120000 });
    const headers = (await page.locator("table thead th").allInnerTexts()).map((h) => h.trim());
    const di = headers.findIndex((h) => h.startsWith("Department"));
    check("L1. 'Implemented by' column immediately after 'Department'", di >= 0 && headers[di + 1] === "Implemented by", headers);
    const row = page.locator("table tbody tr").filter({ hasText: title }).first();
    const badges = await row.getByTestId("workspace-badges").innerText().catch(() => "");
    const rowText = await row.innerText();
    check("L2. Row shows Department = business Department and BOTH implementation Workspaces", rowText.includes(`BMWS Business ${RUN}`) && badges.includes(`BMWS Impl X ${RUN}`) && badges.includes(`BMWS Impl Y ${RUN}`), { rowText, badges });
    await page.goto(`${BASE}/projects?view=list&search=${encodeURIComponent(title)}&departmentId=${B.id}`);
    await page.locator("main").waitFor();
    await page.waitForFunction(() => !!document.querySelector("main"), null, { timeout: 60000 });
    const bodyB = await page.locator("main").innerText();
    check("L3. Workspace filter = the business-only Department → Project not listed (Workspace means 'Implemented by')", !bodyB.includes(title));
    // The two filters are independent and combine: Workspace X (implemented by) AND Department (belongs to).
    await page.goto(`${BASE}/projects?view=list&search=${encodeURIComponent(title)}&departmentId=${X.id}&belongsToDepartmentId=${B.id}`);
    await page.getByText(title).first().waitFor({ timeout: 60000 }).catch(() => {});
    check("L4. Workspace X + Department (Belongs to) = business Department → Project listed", (await page.locator("main").innerText()).includes(title));
    await page.goto(`${BASE}/projects?view=list&search=${encodeURIComponent(title)}&departmentId=${X.id}&belongsToDepartmentId=${Y.id}`);
    await page.locator("main").waitFor();
    check("L5. Workspace X + Department (Belongs to) = an implementing-only Department → Project not listed", !(await page.locator("main").innerText()).includes(title));

    console.log("\n=== D. Project detail ===\n");
    await page.goto(`${BASE}/projects/${project.id}`);
    await page.getByTestId("project-implemented-by").waitFor({ timeout: 120000 });
    check("D1. 'Department Belongs to' shows the business Department", (await page.getByTestId("project-belongs-to").innerText()).includes(`BMWS Business ${RUN}`));
    const impl = await page.getByTestId("project-implemented-by").innerText();
    check("D2. 'Implemented by' shows both Workspaces", impl.includes(`BMWS Impl X ${RUN}`) && impl.includes(`BMWS Impl Y ${RUN}`), impl);
    check("D3. No 'Requester Department' on the Project page", !(await page.locator("main").innerText()).includes("Requester Department"));

    console.log("\n=== A. Activities ===\n");
    await page.goto(`${BASE}/activities?view=list&search=${encodeURIComponent(`BMWS Activity ${RUN}`)}&departmentId=${X.id}`);
    await page.getByText(`BMWS Activity ${RUN}`).first().waitFor({ timeout: 120000 });
    const aHeaders = (await page.locator("table thead th").allInnerTexts()).map((h) => h.trim());
    const adi = aHeaders.findIndex((h) => h.startsWith("Department"));
    check("A1. Activities list: 'Implemented by' immediately after 'Department'", adi >= 0 && aHeaders[adi + 1] === "Implemented by", aHeaders);
    const aRow = page.locator("table tbody tr").filter({ hasText: `BMWS Activity ${RUN}` }).first();
    check("A2. Activity row shows only its OWN Workspace (X), not the Project's other Workspace (Y)", (await aRow.getByTestId("workspace-badges").innerText()).includes(`BMWS Impl X ${RUN}`) && !(await aRow.getByTestId("workspace-badges").innerText()).includes(`BMWS Impl Y ${RUN}`));
    await page.goto(`${BASE}/activities/new?projectId=${project.id}`);
    await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.locator("#activity-implemented-by").click();
    await page.getByLabel("Search departments").fill(`BMWS`);
    await page.waitForFunction((run) => Array.from(document.querySelectorAll('[data-testid="workspace-option"]')).filter((e) => (e.textContent ?? "").includes(String(run))).length >= 3, RUN, { timeout: 30000 }).catch(() => {});
    const opts = (await page.getByTestId("workspace-option").allInnerTexts()).map((t) => t.trim()).filter((t) => t.includes(String(RUN)));
    check("A3. New Activity under the Project offers every active Department — X, Y AND the business-only B (not on the Project)", opts.length === 3 && [`BMWS Impl X ${RUN}`, `BMWS Impl Y ${RUN}`, `BMWS Business ${RUN}`].every((n) => opts.some((o) => o.includes(n))), opts);
    check("A4. ...and starts with nothing selected (no auto-assignment)", (await page.getByTestId("activity-implemented-by-multiselect").getByTestId("workspace-chip").count()) === 0);

    console.log("\n=== G. Project Gantt (implementation-only) ===\n");
    const ganttHas = async (deptId: string) => {
      await page.goto(`${BASE}/projects/gantt?departmentId=${deptId}`);
      await page.locator('[data-hydrated="true"]').first().waitFor({ timeout: 120000 });
      return (await page.locator("main").innerText()).includes(title);
    };
    check("G1. Gantt (X, implementing) shows the Project", await ganttHas(X.id));
    check("G2. Gantt (Y, implementing) shows the Project", await ganttHas(Y.id));
    check("G3. Gantt (B, business only) does not", !(await ganttHas(B.id)));

    console.log("\n=== M. Mobile ===\n");
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() });
    const mp = await mobile.newPage();
    await mp.goto(`${BASE}/projects/${project.id}`);
    await mp.getByTestId("project-implemented-by").waitFor({ timeout: 120000 });
    const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("M1. Mobile detail shows Belongs to + Implemented by", (await mp.getByTestId("project-belongs-to").isVisible()) && (await mp.getByTestId("project-implemented-by").isVisible()));
    check("M2. No horizontal page scroll at 390px", overflow <= 1, { overflow });
    await mobile.close();
  } finally {
    await browser.close();
    await prisma.projectActivity.deleteMany({ where: { projectId: project.id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: project.id } }).catch(() => {});
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: [project.id, activity.id] } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: admin.id } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: admin.id } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup departments", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
