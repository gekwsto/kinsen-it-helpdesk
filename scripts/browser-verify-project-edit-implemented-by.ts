/**
 * Browser verification — Project Edit through "Implemented by" Departments.
 *
 *  1. Implementing-Department editor (project.edit in IMPL only, Project
 *     belongs to OWN in another Company): Project detail shows Edit and an
 *     interactive status control, no Delete Project; the status control
 *     saves.
 *  2. Edit Project page: Department Belongs to, its Sub-department and
 *     Implemented by are read-only (with an explanation); title, description,
 *     timeline and Responsible People save through the normal form — the
 *     full-snapshot PATCH re-sends the unchanged protected values and is
 *     accepted; protected associations unchanged.
 *  3. Owning-Department editor: the same pickers are editable (unchanged),
 *     Delete Project available to project.delete holders.
 *  4. Read-only implementing member (project.view only): status control not
 *     interactive; a save attempt from the Edit page is refused by the API.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-edit-implemented-by.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import fs from "node:fs";
import path from "node:path";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVPEIB ${RUN_ID}`;
const PASSWORD = `Bvpeib-${RUN_ID}-Pw!`;
const SHOTS = process.env.SCREENSHOT_DIR || "";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => undefined);
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[] };
  const browser = await chromium.launch();
  try {
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const mkDept = async (tag: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvpeib-${tag.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coX.id);
    const IMPL = await mkDept("IMPL", coY.id);
    const subO1 = await prisma.subDepartment.create({ data: { name: `${T} SubO1`, departmentId: OWN.id } });
    await prisma.subDepartment.create({ data: { name: `${T} SubO2`, departmentId: OWN.id } });

    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPEIB_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dFull = await mkRole("D_FULL", "DEPARTMENT", ["project.view", "project.edit", "project.delete", "project.create"]);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvpeib-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId: gNone.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const implEditor = await mkUser("implEditor"); await member(implEditor.id, IMPL.id, dEditor.id);
    const implViewer = await mkUser("implViewer"); await member(implViewer.id, IMPL.id, dViewer.id);
    const ownerAdmin = await mkUser("ownerAdmin"); await member(ownerAdmin.id, OWN.id, dFull.id);
    const resp = await mkUser("resp");

    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, description: "before", departmentId: OWN.id, subDepartmentId: subO1.id, ownerId: ownerAdmin.id, owners: { connect: [{ id: ownerAdmin.id }] }, status: ProjectStatus.PLANNING } as any }, { workspaces: [IMPL.id] });
    ids.projects.push(project.id);
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    const login = async (page: Page, email: string) => {
      await page.goto(`${BASE_URL}/login`);
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", PASSWORD);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    };
    const openDetail = async (page: Page) => {
      await page.goto(`${BASE_URL}/projects/${project.id}`, { waitUntil: "domcontentloaded" });
      await page.getByRole("button", { name: "Change project status" }).waitFor({ timeout: 60000 });
    };
    const openEdit = async (page: Page) => {
      await page.goto(`${BASE_URL}/projects/${project.id}/edit`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("project-workspace-field").waitFor({ timeout: 60000 });
      await page.waitForFunction((t) => (document.querySelector("#title") as HTMLInputElement | null)?.value === t, (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).title, { timeout: 60000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
    };

    // ═══ 1. Implementing-Department editor on the detail page ═══
    console.log("\n=== 1. Implementing editor — Project detail ===\n");
    const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx1.newPage();
    await login(page, implEditor.email);
    await openDetail(page);
    check("1a. Edit button shown", (await page.getByRole("link", { name: "Edit" }).count()) >= 1);
    check("1b. status control interactive", await page.getByRole("button", { name: "Change project status" }).isEnabled());
    check("1c. Delete Project NOT available", (await page.getByRole("button", { name: "Delete Project" }).count()) === 0);
    await shot(page, "1-impl-editor-detail");
    await page.getByRole("button", { name: "Change project status" }).click();
    const target = page.getByRole("menuitem").filter({ hasText: /In Progress/i }).first();
    const [statusRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      target.click(),
    ]);
    check("1d. changing the status from the detail page saves (200, persisted)", statusRes.status() === 200 && (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status === ProjectStatus.IN_PROGRESS, String(statusRes.status()));

    // ═══ 2. Edit Project page ═══
    console.log("\n=== 2. Implementing editor — Edit Project page ===\n");
    await openEdit(page);
    const belongs = page.getByTestId("project-workspace-field");
    check("2a. Department Belongs to shows the persisted Department and is read-only", (await belongs.getByRole("combobox").innerText()).includes(OWN.name) && (await belongs.getByRole("combobox").isDisabled()));
    check("2b. …with an explanation", (await belongs.innerText()).includes("Changing it requires project edit rights in this department, or the permission to manage project departments."));
    const impl = page.getByTestId("project-implemented-by-field");
    check("2c. Implemented by shows IMPL and is read-only (no picker, chip not removable)", (await impl.innerText()).includes(IMPL.name) && (await page.locator("#project-implemented-by").isDisabled()) && (await impl.getByRole("button", { name: /^Remove / }).first().isDisabled()));
    check("2d. …with an explanation", (await impl.innerText()).includes("Changing them requires project edit rights in the department this project belongs to, or the permission to manage project departments."));
    const sub = page.getByRole("combobox", { name: "Sub-Department" });
    check("2e. the Belongs to Sub-department is read-only", (await sub.count()) === 1 && (await sub.isDisabled()));
    await shot(page, "2-impl-editor-edit-page");
    await page.fill("#title", `${T} Project edited`);
    await page.fill("#description", "edited through Implemented by");
    const rpList = page.getByTestId("project-responsible-people");
    await page.getByRole("textbox", { name: "Search responsible people" }).fill(resp.name!);
    const respRow = rpList.locator("label").filter({ hasText: resp.name! }).first();
    await respRow.waitFor({ timeout: 15000 }).catch(() => undefined);
    const hasResp = (await respRow.count()) > 0;
    if (hasResp) await respRow.click();
    const [saveRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/projects/${project.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      page.getByRole("button", { name: "Save Changes" }).click(),
    ]);
    const sent = saveRes.request().postDataJSON();
    const after = await prisma.project.findUniqueOrThrow({ where: { id: project.id }, include: { responsiblePeople: { select: { id: true } }, implementationWorkspaces: { select: { departmentId: true } } } });
    check("2f. the normal form save is accepted (200)", saveRes.status() === 200, `${saveRes.status()} ${JSON.stringify(await saveRes.json().catch(() => ({}))).slice(0, 160)}`);
    check("2g. …it re-sent the UNCHANGED Sub-department and no Belongs to / Implemented by change", sent.subDepartmentId === subO1.id && sent.departmentId === undefined && sent.implementationWorkspaces === undefined, JSON.stringify({ s: sent.subDepartmentId, d: sent.departmentId, w: sent.implementationWorkspaces }));
    check("2h. title + description saved", after.title === `${T} Project edited` && after.description === "edited through Implemented by");
    check("2i. Responsible People saved", hasResp && after.responsiblePeople.some((r) => r.id === resp.id), `found picker row: ${hasResp}`);
    check("2j. protected associations unchanged (OWN / SubO1, implemented by IMPL)", after.departmentId === OWN.id && after.subDepartmentId === subO1.id && after.implementationWorkspaces.map((w) => w.departmentId).join() === IMPL.id);
    const forged = await page.evaluate(async ([id, dept]) => (await fetch(`/api/projects/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "forged", implementationWorkspaces: [{ departmentId: dept, subDepartmentId: null }] }) })).status, [project.id, OWN.id] as const);
    const forgedDel = await page.evaluate(async (id) => (await fetch(`/api/projects/${id}`, { method: "DELETE" })).status, project.id);
    check("2k. forged requests from the same browser session (title + Implemented by change; DELETE) -> 403, nothing applied", forged === 403 && forgedDel === 403 && (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).title === `${T} Project edited`, `${forged}/${forgedDel}`);
    await ctx1.close();

    // ═══ 3. Owning-Department editor ═══
    console.log("\n=== 3. Owning-Department editor (unchanged) ===\n");
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p3 = await ctx3.newPage();
    await login(p3, ownerAdmin.email);
    await openDetail(p3);
    check("3a. Delete Project available to the project.delete holder", (await p3.getByRole("button", { name: "Delete Project" }).count()) === 1);
    await openEdit(p3);
    check("3b. Implemented by editable", await p3.locator("#project-implemented-by").isEnabled());
    check("3c. Belongs to Sub-department editable", await p3.getByRole("combobox", { name: "Sub-Department" }).isEnabled());
    check("3d. no read-only explanation shown", !(await p3.getByTestId("project-workspace-field").innerText()).includes("Only editors"));
    await shot(p3, "3-owner-edit-page");
    await ctx3.close();

    // ═══ 4. Read-only implementing member ═══
    console.log("\n=== 4. Implementing member without project.edit ===\n");
    const ctx4 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const p4 = await ctx4.newPage();
    await login(p4, implViewer.email);
    await openDetail(p4);
    check("4a. status control NOT interactive", await p4.getByRole("button", { name: "Change project status" }).isDisabled());
    check("4b. no Delete Project", (await p4.getByRole("button", { name: "Delete Project" }).count()) === 0);
    const viewerPatch = await p4.evaluate(async (id) => (await fetch(`/api/projects/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "viewer edit" }) })).status, project.id);
    check("4c. a save attempt is refused by the API (403), nothing changed", viewerPatch === 403 && (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).title === `${T} Project edited`, String(viewerPatch));
    await ctx4.close();

    check("5. no membership created by any of this", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) { try { await step(); } catch (e: any) { console.error(`cleanup ${label} failed: ${String(e.message).split("\n")[0]}`); } }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
