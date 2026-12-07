/**
 * Browser verification — Project Request "Team Concerned" Departments,
 * Team Concerned -> "Implemented by" at Project setup, Project Edit
 * "Implemented by" options, and the empty Intermediate Approver default
 * (real UI, real sign-in; synthetic data only, removed afterwards).
 *
 *  1. A requester who is a member of Department A only picks Team Concerned
 *     Departments of two Companies in the real multi-select: labels are
 *     "Department · Company", selected options are listed first, a chip can
 *     be removed. No Intermediate Approver is pre-selected. The detail page
 *     shows the Departments.
 *  1h. An Administrator edits Team Concerned through the admin panel's same
 *     Department multi-select; the change persists.
 *  2. The approver opens Project setup: "Implemented by" is pre-filled with
 *     ALL (active) Team Concerned Departments — including one where they
 *     hold no permission — and the selection stays editable.
 *  3. Project Edit: the "Implemented by" picker offers Departments of other
 *     Companies ("Department · Company"), selected first; a project.edit
 *     holder (where the Project belongs) adds one and saves.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-project-request-team-concerned.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role, RoleScope } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const PASSWORD = "BvptcPass123!";
const RUN_ID = Date.now();
const T = `BVPTC ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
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
/** Opens a WorkspaceMultiSelect (by its id) and returns its option texts in display order. */
async function openMultiSelect(page: Page, id: string, search?: string): Promise<string[]> {
  const root = page.getByTestId(`${id}-multiselect`);
  await root.waitFor();
  if (!(await root.getByRole("listbox").isVisible().catch(() => false))) await root.locator(`#${id}`).click();
  if (search !== undefined) await root.getByLabel("Search departments").fill(search);
  return root.getByTestId("workspace-option").allInnerTexts();
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], requests: [] as string[], projects: [] as string[], roleIds: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvptc-a-${RUN_ID}`, companyId: coX.id });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `bvptc-b-${RUN_ID}`, companyId: coX.id });
    const C = await createDepartment({ name: `${T} Dept C`, slug: `bvptc-c-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(A.id, B.id, C.id);
    const mkRole = async (tag: string, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPTC_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
      ids.roleIds.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const viewRole = await mkRole("VIEW", ["project.view"]);
    const approveRole = await mkRole("APPROVE", ["projectRequest.approve", "project.view"]);
    const createRole = await mkRole("CREATE", ["project.create", "project.view", "project.edit"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvptc-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string, isPrimary = false) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary, isActive: true } });
    const requester = await mkUser("requester");
    await member(requester.id, A.id, viewRole.id, true);
    const setupUser = await mkUser("setup");
    await member(setupUser.id, A.id, approveRole.id, true);
    await member(setupUser.id, B.id, createRole.id); // may implement in B, not in C
    const adminUser = await prisma.user.create({ data: { email: `bvptc-admin-${RUN_ID}@kinsen.gr`, name: `${T} Admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    ids.users.push(adminUser.id);
    const editor = await mkUser("editor");
    await member(editor.id, A.id, createRole.id, true); // project.edit where the Project belongs

    // ── 1. Request form ───────────────────────────────────────────────────
    console.log("\n1. Project Request form: Team Concerned + Intermediate Approver default");
    const rp = await login(browser, requester.email);
    await visit(rp, "/project-requests/new");
    check("1a. no Intermediate Approver is pre-selected", (await rp.getByTestId("intermediate-approver-chip").count()) === 0);
    const helper = await rp.locator("#intermediateApproverIds-helper").innerText().catch(() => "");
    check("1b. the helper text no longer says the manager is selected by default", !/selected by default/i.test(helper), helper);
    let opts = await openMultiSelect(rp, "teamConcernedDepartmentIds", T);
    check("1c. Departments of BOTH Companies are offered (not only the requester's), labelled 'Department · Company'", opts.includes(`${T} Dept A · ${T} Co X`) && opts.includes(`${T} Dept B · ${T} Co X`) && opts.includes(`${T} Dept C · ${T} Co Y`), JSON.stringify(opts));
    const root = rp.getByTestId("teamConcernedDepartmentIds-multiselect");
    await root.getByTestId("workspace-option").filter({ hasText: `${T} Dept C` }).click();
    await root.getByTestId("workspace-option").filter({ hasText: `${T} Dept B` }).click();
    opts = await openMultiSelect(rp, "teamConcernedDepartmentIds", T);
    check("1d. selected Departments (B, C) are listed first, then the rest (A) — alphabetical within each group", opts[0]?.startsWith(`${T} Dept B`) && opts[1]?.startsWith(`${T} Dept C`) && opts[2]?.startsWith(`${T} Dept A`), JSON.stringify(opts));
    await rp.getByLabel("Search departments").press("Escape");
    await root.getByRole("button", { name: `Remove ${T} Dept B · ${T} Co X` }).click();
    check("1e. a chip can be removed individually", (await root.getByTestId("workspace-chip").allInnerTexts()).join("|") === `${T} Dept C · ${T} Co Y`, (await root.getByTestId("workspace-chip").allInnerTexts()).join("|"));
    await openMultiSelect(rp, "teamConcernedDepartmentIds", T);
    await root.getByTestId("workspace-option").filter({ hasText: `${T} Dept B` }).click();
    await rp.getByLabel("Search departments").press("Escape");
    await rp.fill("#title", `${T} Request`);
    await rp.locator("#skipIntermediateApproval").check();
    const [submitRes] = await Promise.all([
      rp.waitForResponse((r) => r.url().endsWith("/api/project-requests") && r.request().method() === "POST", { timeout: 30000 }),
      rp.getByRole("button", { name: "Submit Request" }).click(),
    ]);
    const submitted = await submitRes.json().catch(() => ({}));
    if (submitted?.id) ids.requests.push(submitted.id);
    const persisted = submitted?.id ? await prisma.projectRequest.findUnique({ where: { id: submitted.id }, select: { departmentId: true, teamConcerned: true, teamConcernedDepartments: { select: { id: true } } } }) : null;
    check("1f. submitted (201); Team Concerned persisted as Department ids (B, C), no text", submitRes.status() === 201 && !!persisted && persisted.teamConcerned === null && persisted.teamConcernedDepartments.map((d) => d.id).sort().join() === [B.id, C.id].sort().join(), `status ${submitRes.status()}`);
    let text = await visit(rp, `/project-requests/${submitted.id}`);
    check("1g. the request detail shows the Team Concerned Departments with their Companies", text.includes(`${T} Dept C · ${T} Co Y`) && text.includes(`${T} Dept B · ${T} Co X`));
    await rp.context().close();

    // ── 1h. Administrator edits Team Concerned ────────────────────────────
    console.log("\n1h. Admin panel: Team Concerned edited with the same Department multi-select");
    const ap = await login(browser, adminUser.email);
    await visit(ap, `/project-requests/${submitted.id}`);
    await ap.getByRole("button", { name: "Edit request" }).click();
    const adminRoot = ap.getByTestId("pr-admin-team-multiselect");
    await adminRoot.waitFor();
    check("1h-a. the admin editor shows the current Departments as chips (B, C) with Company", (await adminRoot.getByTestId("workspace-chip").allInnerTexts()).sort().join("|") === [`${T} Dept B · ${T} Co X`, `${T} Dept C · ${T} Co Y`].sort().join("|"));
    await adminRoot.getByRole("button", { name: `Remove ${T} Dept B · ${T} Co X` }).click();
    opts = await openMultiSelect(ap, "pr-admin-team", T);
    check("1h-b. same labels and selected-first ordering as creation (C first)", opts[0]?.startsWith(`${T} Dept C · ${T} Co Y`) && opts.includes(`${T} Dept A · ${T} Co X`), JSON.stringify(opts));
    await adminRoot.getByTestId("workspace-option").filter({ hasText: `${T} Dept A` }).click();
    await ap.getByLabel("Search departments").press("Escape");
    await ap.locator("#pr-admin-reason").fill("Team Concerned corrected by the administrator.");
    const [adminRes] = await Promise.all([
      ap.waitForResponse((r) => r.url().includes(`/api/project-requests/${submitted.id}/admin`) && r.request().method() === "POST", { timeout: 30000 }),
      ap.getByRole("button", { name: "Save changes" }).click(),
    ]);
    const afterAdmin = await prisma.projectRequest.findUnique({ where: { id: submitted.id }, select: { teamConcernedDepartments: { select: { id: true } } } });
    check("1h-c. saved (200); Team Concerned is now A and C", adminRes.status() === 200 && afterAdmin?.teamConcernedDepartments.map((d) => d.id).sort().join() === [A.id, C.id].sort().join(), `status ${adminRes.status()}`);
    await ap.context().close();

    // ── 2. Project setup prefill ──────────────────────────────────────────
    console.log("\n2. Project setup: Implemented by pre-filled from Team Concerned");
    await prisma.projectRequest.update({ where: { id: submitted.id }, data: { status: "APPROVED", approverId: setupUser.id, approvedAt: new Date() } });
    const sp = await login(browser, setupUser.email);
    text = await visit(sp, `/projects/new?projectRequestId=${submitted.id}`);
    const implRoot = sp.getByTestId("project-implemented-by-multiselect");
    await implRoot.waitFor();
    const chips = await implRoot.getByTestId("workspace-chip").allInnerTexts();
    check("2a. Implemented by starts with ALL the admin-edited Team Concerned Departments (A and C — C where the approver holds no permission), labelled with Company", chips.sort().join("|") === [`${T} Dept A · ${T} Co X`, `${T} Dept C · ${T} Co Y`].sort().join("|"), JSON.stringify(chips));
    check("2b. no inactive-Department notice (all Team Concerned Departments are active)", (await sp.getByTestId("team-concerned-not-selectable").count()) === 0);
    await implRoot.getByRole("button", { name: `Remove ${T} Dept C · ${T} Co Y` }).click();
    check("2c. the pre-selection stays editable (C removed, A kept)", (await implRoot.getByTestId("workspace-chip").allInnerTexts()).join("|") === `${T} Dept A · ${T} Co X`);
    await sp.context().close();

    // ── 3. Project Edit ───────────────────────────────────────────────────
    console.log("\n3. Project Edit: Implemented by across Companies");
    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: A.id, ownerId: editor.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [A.id] });
    ids.projects.push(project.id);
    const ep = await login(browser, editor.email);
    await visit(ep, `/projects/${project.id}/edit`);
    opts = await openMultiSelect(ep, "project-implemented-by", T);
    check("3a. options include another Company's Department, labelled 'Department · Company'; selected (A) first", opts[0]?.startsWith(`${T} Dept A · ${T} Co X`) && opts.includes(`${T} Dept C · ${T} Co Y`), JSON.stringify(opts));
    const editRoot = ep.getByTestId("project-implemented-by-multiselect");
    await editRoot.getByTestId("workspace-option").filter({ hasText: `${T} Dept C` }).click();
    await ep.getByLabel("Search departments").press("Escape");
    const [saveRes] = await Promise.all([
      ep.waitForResponse((r) => r.url().includes(`/api/projects/${project.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      ep.getByRole("button", { name: "Save Changes" }).click(),
    ]);
    const ws = await prisma.projectImplementationWorkspace.findMany({ where: { projectId: project.id }, select: { departmentId: true } });
    check("3b. Save -> 200; Implemented by now A and C (no project.create in C needed)", saveRes.status() === 200 && ws.map((w) => w.departmentId).sort().join() === [A.id, C.id].sort().join(), `status ${saveRes.status()}`);
    await ep.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["requestAudit", () => (prisma as any).projectRequestAuditEvent?.deleteMany?.({ where: { projectRequestId: { in: ids.requests } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { OR: [{ id: { in: ids.requests } }, { title: { startsWith: T } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error("Crashed:", err); process.exit(1); });
