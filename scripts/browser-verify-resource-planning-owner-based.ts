/**
 * Browser verification — Owner-based Resource Planning (owner-approved
 * 2026-12-24). Real pointer drags against the running app; synthetic
 * fixtures only (created and removed here); the signed-in administrator is
 * the runner's temporary synthetic admin (VERIFY_EMAIL / VERIFY_PASSWORD).
 *
 *  1. Rows: Activity Owners have rows; a member who is only a Related User
 *     has none.
 *  2. Placement: an Activity with an Owner and Related Users renders exactly
 *     once, on the Owner's row (Actual and Expected modes).
 *  3. Unscheduled: a Related-Users-only Activity is listed with "No Owner";
 *     the obsolete "No assignee" copy is gone.
 *  4. Horizontal drag: one PATCH with dates only (no ownerId, no Related
 *     Users); DB Owner and Related Users unchanged.
 *  5. Vertical drag: one PATCH with ownerId only; DB Owner changed, Related
 *     Users exactly as stored; bar on the new Owner's row.
 *  6. Combined drag: Owner and dates in the same PATCH, both persisted.
 *  7. Failed drag (target Owner Out of Office → 409): error toast, the bar
 *     returns to its original row without a reload; DB unchanged.
 *  8. Read-only viewer (resourcePlanning.view without activity.edit): board
 *     visible, dragging fires no PATCH.
 *  9. 390px: no horizontal page overflow.
 *
 * Usage: VERIFY_EMAIL=… VERIFY_PASSWORD=… BASE_URL=http://localhost:3000 node --env-file=.env --experimental-test-module-mocks --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-resource-planning-owner-based.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { fixtureCreateProject, fixtureCreateActivity, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, DepartmentRole, ProjectStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.env.SCREENSHOT_DIR;
const RUN = Date.now();
const PASSWORD = `Ob-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
process.on("unhandledRejection", (e) => console.error("unhandledRejection", e));

async function main() {
  const nowLocal = new Date();
  const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const todayYmd = ymd(nowLocal);
  const day = (n: number) => new Date(new Date(`${todayYmd}T00:00:00.000Z`).getTime() + n * 86400000);
  const userIds: string[] = [];
  const activityIds: string[] = [];
  const projectIds: string[] = [];
  const deptA = await createDepartment({ name: `BVOB A ${RUN}`, slug: `bvob-a-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const mk = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `bvob-${tag.toLowerCase().replace(/\s+/g, "-")}-${RUN}@kinsen.gr`, name: `BVOB ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  // Names sort A < B < C < D, so the drag rows are predictable.
  const ownerA = await mk("A Owner");
  const ownerB = await mk("B Owner");
  const relatedC = await mk("C Related");
  const absentD = await mk("D Absent");
  // Read-only on this board: global DIRECTOR (resourcePlanning.view + activity.view, no activity.edit).
  const readOnly = await mk("Z ReadOnly", Role.DIRECTOR);
  for (const u of [ownerA, ownerB, relatedC, absentD]) await membershipFixture.create({ data: { userId: u.id, departmentId: deptA.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  await prisma.outOfOfficeEntry.create({ data: { userId: absentD.id, startDate: day(0), endDate: day(6) } });
  const project = await fixtureCreateProject(prisma, { data: { title: `BVOB Project ${RUN}`, departmentId: deptA.id, ownerId: ownerA.id, status: ProjectStatus.IN_PROGRESS } });
  await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
  projectIds.push(project.id);
  const act = async (title: string, data: Record<string, unknown>, len = 1) => {
    const a = await fixtureCreateActivity(prisma, {
      data: { title: `BVOB ${title} ${RUN}`, projectId: project.id, departmentId: deptA.id, status: ActivityStatus.IN_PROGRESS,
        startDate: day(0), dueDate: day(len), expectedStartDate: day(0), expectedFinishDate: day(len), ...data } as any,
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [a.id] });
    activityIds.push(a.id);
    return a.id;
  };
  const rel = (...us: { id: string }[]) => ({ assignedUsers: { connect: us.map((u) => ({ id: u.id })) } });
  const ownerOnly = await act("OwnerOnly", { ownerId: ownerA.id });
  const ownerPlusRelated = await act("OwnerPlusRelated", { ownerId: ownerA.id, ...rel(relatedC, ownerB) });
  const relatedOnly = await act("RelatedOnly", { ...rel(relatedC) });
  const combined = await act("Combined", { ownerId: ownerA.id, ...rel(relatedC) });
  const toAbsent = await act("ToAbsent", { ownerId: ownerB.id, ...rel(relatedC) }, 0);
  const N = { A: ownerA.name!, B: ownerB.name!, C: relatedC.name!, D: absentD.name! };
  const T = (k: string) => `BVOB ${k} ${RUN}`;
  const dbRow = (id: string) => prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { ownerId: true, startDate: true, dueDate: true, assignedUsers: { select: { id: true }, orderBy: { id: "asc" } } } });
  const relOf = async (id: string) => (await dbRow(id)).assignedUsers.map((u) => u.id).sort().join();

  const browser = await chromium.launch();
  try {
    const login = async (email: string, password: string, width = 1500) => {
      const page = await (await browser.newContext({ viewport: { width, height: 1000 } })).newPage();
      await page.goto(`${BASE}/login`);
      await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", password);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
      return page;
    };
    const page = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
    const patches: { id: string; status: number; body: any }[] = [];
    page.on("response", (r) => {
      const m = r.url().match(/\/api\/activities\/([^/?]+)$/);
      if (r.request().method() === "PATCH" && m) patches.push({ id: m[1], status: r.status(), body: JSON.parse(r.request().postData() ?? "{}") });
    });
    const boardUrl = (mode: "actual" | "expected" = "actual") => `${BASE}/projects/resource-planning?departmentId=${deptA.id}&view=week&from=${todayYmd}&timeline=${mode}`;
    const waitReady = async (p: Page) => {
      await p.getByText(T("OwnerOnly"), { exact: false }).first().waitFor({ state: "visible", timeout: 120000 });
      await p.locator("div.font-semibold.bg-primary\\/5").first().waitFor({ state: "attached", timeout: 60000 });
    };
    const rowNames = (p: Page) => p.locator("p.text-xs.font-medium.truncate").allInnerTexts();
    const rowContainer = (p: Page, name: string) => p.locator("p.text-xs.font-medium.truncate", { hasText: name }).first().locator("xpath=ancestor::div[contains(@class,'flex border-b')][1]");
    const barsInRow = (p: Page, name: string, title: string) => rowContainer(p, name).getByText(title, { exact: false }).count();
    const drag = async (p: Page, title: string, toName: string | null, dxDays: number) => {
      const bar = p.getByText(title, { exact: false }).first();
      await bar.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
      const box = await bar.boundingBox();
      const header = await p.locator("div.font-semibold.bg-primary\\/5").first().boundingBox(); // today's column = one day wide
      if (!box || !header) throw new Error("drag geometry not found");
      let dy = 0;
      if (toName) {
        const from = await bar.locator("xpath=ancestor::div[contains(@class,'flex border-b')][1]").boundingBox();
        const to = await rowContainer(p, toName).boundingBox();
        if (!from || !to) throw new Error("row geometry not found");
        dy = to.y + to.height / 2 - (box.y + box.height / 2);
      }
      const sx = box.x + Math.min(20, box.width / 2), sy = box.y + box.height / 2, dx = dxDays * header.width;
      await p.mouse.move(sx, sy);
      await p.mouse.down();
      for (let i = 1; i <= 12; i++) await p.mouse.move(sx + (dx * i) / 12, sy + (dy * i) / 12);
      await p.mouse.up();
    };
    const waitPatch = (id: string) => page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().endsWith(`/api/activities/${id}`), { timeout: 30000 });

    for (const mode of ["actual", "expected"] as const) {
      console.log(`\n=== 1–3. Rows, placement, Unscheduled (${mode}) ===\n`);
      await page.goto(boardUrl(mode));
      await waitReady(page);
      const names = await rowNames(page);
      check(`[${mode}] Owners A and B have rows; C (only a Related User) has none`, names.includes(N.A) && names.includes(N.B) && !names.includes(N.C), names);
      check(`[${mode}] Owner + Related Users Activity renders exactly once, on its Owner's row`, (await page.getByText(T("OwnerPlusRelated"), { exact: false }).count()) === 1 && (await barsInRow(page, N.A, T("OwnerPlusRelated"))) === 1);
      const unscheduled = page.getByRole("link", { name: new RegExp(T("RelatedOnly")) });
      check(`[${mode}] Related-Users-only Activity is in Unscheduled with "No Owner"`, (await unscheduled.count()) >= 1 && /No Owner/.test(await unscheduled.first().innerText()), await unscheduled.first().innerText().catch(() => ""));
      check(`[${mode}] the obsolete "No assignee" copy is gone`, (await page.getByText(/no assignee/i).count()) === 0);
    }
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/rp-owner-based-board.png` });

    console.log("\n=== 4. Horizontal drag ===\n");
    await page.goto(boardUrl("actual"));
    await waitReady(page);
    let relBefore = await relOf(ownerOnly);
    let pc = patches.length;
    let resp = waitPatch(ownerOnly);
    await drag(page, T("OwnerOnly"), null, 1);
    await resp;
    let mine = patches.slice(pc);
    let db = await dbRow(ownerOnly);
    check("4a. one PATCH, 200, dates only (no ownerId, no Related Users)", mine.length === 1 && mine[0].status === 200 && !("ownerId" in mine[0].body) && !("assignedUserIds" in mine[0].body) && !!mine[0].body.startDate, mine);
    check("4b. DB: dates shifted +1 day; Owner and Related Users unchanged", +db.startDate! === +day(1) && db.ownerId === ownerA.id && (await relOf(ownerOnly)) === relBefore, db);

    console.log("\n=== 5. Vertical drag (Owner change) ===\n");
    relBefore = await relOf(ownerPlusRelated);
    pc = patches.length;
    resp = waitPatch(ownerPlusRelated);
    await drag(page, T("OwnerPlusRelated"), N.B, 0);
    await resp;
    mine = patches.slice(pc);
    db = await dbRow(ownerPlusRelated);
    check("5a. one PATCH, 200, ownerId = B, no Related Users sent", mine.length === 1 && mine[0].status === 200 && mine[0].body.ownerId === ownerB.id && !("assignedUserIds" in mine[0].body), mine);
    check("5b. DB: Owner = B; Related Users exactly as stored (C + B); dates unchanged", db.ownerId === ownerB.id && (await relOf(ownerPlusRelated)) === relBefore && +db.startDate! === +day(0), db);
    await page.goto(boardUrl("actual"));
    await waitReady(page);
    check("5c. after refresh the bar is on B's row only", (await barsInRow(page, N.B, T("OwnerPlusRelated"))) === 1 && (await barsInRow(page, N.A, T("OwnerPlusRelated"))) === 0);

    console.log("\n=== 6. Combined drag ===\n");
    relBefore = await relOf(combined);
    pc = patches.length;
    resp = waitPatch(combined);
    await drag(page, T("Combined"), N.B, 1);
    await resp;
    mine = patches.slice(pc);
    db = await dbRow(combined);
    check("6a. one PATCH carrying both ownerId and the shifted dates", mine.length === 1 && mine[0].status === 200 && mine[0].body.ownerId === ownerB.id && !!mine[0].body.startDate, mine);
    check("6b. DB: Owner B and dates +1 day, committed together; Related Users unchanged", db.ownerId === ownerB.id && +db.startDate! === +day(1) && (await relOf(combined)) === relBefore, db);

    console.log("\n=== 7. Failed drag rolls back ===\n");
    await page.goto(boardUrl("actual"));
    await waitReady(page);
    const before7 = JSON.stringify(await dbRow(toAbsent));
    pc = patches.length;
    resp = waitPatch(toAbsent);
    await drag(page, T("ToAbsent"), N.D, 0);
    await resp;
    mine = patches.slice(pc);
    check("7a. target Owner Out of Office → PATCH 409", mine.length === 1 && mine[0].status === 409 && mine[0].body.ownerId === absentD.id, mine);
    await page.getByText(/Out of Office/).first().waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
    check("7b. an error toast explains the conflict", (await page.getByText(new RegExp(`${N.D}.*Out of Office`)).count()) >= 1);
    await page.waitForTimeout(300); // let React commit the rollback render (no network wait involved)
    check("7c. without a reload the bar is back on B's row, not on D's", (await barsInRow(page, N.B, T("ToAbsent"))) === 1 && (await barsInRow(page, N.D, T("ToAbsent"))) === 0);
    check("7d. DB unchanged", JSON.stringify(await dbRow(toAbsent)) === before7);

    console.log("\n=== 8. Read-only member ===\n");
    const ro = await login(readOnly.email, PASSWORD);
    const roPatches: string[] = [];
    ro.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes("/api/activities/")) roPatches.push(r.url()); });
    await ro.goto(boardUrl("actual"));
    await waitReady(ro);
    const before8 = JSON.stringify(await dbRow(ownerOnly));
    await drag(ro, T("OwnerOnly"), N.B, 1).catch(() => {});
    await ro.waitForTimeout(800);
    check("8a. read-only viewer sees the board but a drag fires no PATCH", roPatches.length === 0, roPatches);
    check("8b. DB unchanged", JSON.stringify(await dbRow(ownerOnly)) === before8);
    await ro.context().close();

    console.log("\n=== 9. Mobile ===\n");
    const m = await login(ADMIN_EMAIL, ADMIN_PASSWORD, 390);
    await m.goto(boardUrl("actual"));
    await m.getByText(T("OwnerOnly"), { exact: false }).first().waitFor({ state: "attached", timeout: 120000 });
    const overflow = await m.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("9a. 390px: no horizontal page overflow (the timeline scrolls inside its own container)", overflow <= 1, overflow);
    if (SHOTS) await m.screenshot({ path: `${SHOTS}/rp-owner-based-390.png` });
    await m.context().close();
  } finally {
    await browser.close();
    await prisma.outOfOfficeEntry.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: [...activityIds, ...projectIds] } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "subDepartment"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: deptA.id } }).catch(() => {});
    await prisma.department.delete({ where: { id: deptA.id } }).catch((e) => console.warn("cleanup department", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
