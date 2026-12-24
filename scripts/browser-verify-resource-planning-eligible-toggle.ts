/**
 * Browser verification — Resource Planning "Show eligible users" toggle.
 *
 *  T1. Default OFF: switch unchecked, no ?eligible, participants only — the
 *      eligible non-participant has no row, no "Eligible" marker anywhere.
 *  T2. Toggle ON: URL gains eligible=1; the eligible non-participant appears
 *      exactly once with the "Eligible" marker; participants are unmarked
 *      and not duplicated; another department's eligible member is absent.
 *  T3. Drag the activity onto the previously non-participating eligible
 *      user: one PATCH, 200, ownerId = that user (Owner-based board,
 *      owner-approved 2026-12-24); Related Users untouched; DB updated.
 *  T4. After the move they OWN it: with the toggle OFF they keep a row
 *      (unmarked) and the bar sits on it; the former Owner — still a Related
 *      User of the Activity — has no row (Related Users never qualify).
 *  T5. Scope isolation: department B's board (ON) shows its own eligible
 *      member and none of department A's people.
 *  T6. Reset filters keeps the toggle (it's a view preference, not a filter).
 *
 * Readiness is deterministic (no networkidle — the realtime EventSource keeps
 * the network busy): fixture text visible + the client-only today column
 * attached (= hydrated). The board is pinned to the browser's current week.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-resource-planning-eligible-toggle.ts [screenshotDir]
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, DepartmentRole, ProjectStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.argv[2];
const RUN = Date.now();
const PASSWORD = `Et-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const nowLocal = new Date();
  const todayYmd = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, "0")}-${String(nowLocal.getDate()).padStart(2, "0")}`;
  const today = new Date(`${todayYmd}T00:00:00.000Z`);
  const userIds: string[] = [];
  const deptA = await createDepartment({ name: `BVET A ${RUN}`, slug: `bvet-a-${RUN}` });
  const deptB = await createDepartment({ name: `BVET B ${RUN}`, slug: `bvet-b-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const mk = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `bvet-${tag.toLowerCase()}-${RUN}@kinsen.gr`, name: `BVET ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  const member = (userId: string, departmentId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  // Names sort Owner < X1 Assignee < X2 Eligible, so the two drag rows are adjacent.
  const viewer = await mk("Viewer", Role.ADMIN);
  const owner = await mk("Owner");
  const assignee = await mk("X1 Assignee");
  const eligible = await mk("X2 Eligible");
  const otherDept = await mk("OtherDept");
  await member(assignee.id, deptA.id);
  await member(eligible.id, deptA.id);
  await member(otherDept.id, deptB.id);
  const project = await fixtureCreateProject(prisma, { data: { title: `BVET Project ${RUN}`, departmentId: deptA.id, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS } });
  await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
  const activity = await fixtureCreateActivity(prisma, {
    data: { title: `BVET Bar ${RUN}`, projectId: project.id, departmentId: deptA.id, status: ActivityStatus.IN_PROGRESS,
      startDate: today, dueDate: today, ownerId: assignee.id, assignedUsers: { connect: [{ id: assignee.id }] } },
  });
  await attachOwnDepartmentWorkspaces({ activityIds: [activity.id] });
  const N = { owner: owner.name!, assignee: assignee.name!, eligible: eligible.name!, otherDept: otherDept.name! };

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
    const patches: { status: number; body: string }[] = [];
    page.on("response", (r) => {
      if (r.request().method() === "PATCH" && r.url().includes(`/api/activities/${activity.id}`)) patches.push({ status: r.status(), body: r.request().postData() ?? "" });
    });
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", viewer.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const boardUrl = (deptId: string, eligibleOn: boolean) =>
      `${BASE}/projects/resource-planning?departmentId=${deptId}&view=week&from=${todayYmd}${eligibleOn ? "&eligible=1" : ""}&timeline=actual`;
    const waitReady = async (text: string) => {
      await page.getByText(text, { exact: false }).first().waitFor({ state: "visible", timeout: 120000 });
      await page.locator("div.font-semibold.bg-primary\\/5").first().waitFor({ state: "attached", timeout: 60000 });
    };
    const rowNames = () => page.locator("p.text-xs.font-medium.truncate").allInnerTexts();
    const rowOf = (name: string) => page.locator("p.text-xs.font-medium.truncate", { hasText: name }).first();
    /** The "Eligible" marker inside the row-label block of `name`. */
    const markerCount = (name: string) =>
      page.locator("div", { has: page.locator("p.text-xs.font-medium.truncate", { hasText: name }) }).last().getByTestId("rp-eligible-marker").count();
    const switchState = () => page.getByTestId("rp-show-eligible").getAttribute("aria-checked");

    console.log("\n=== T1. Default OFF ===\n");
    await page.goto(boardUrl(deptA.id, false));
    await waitReady(`BVET Bar ${RUN}`);
    let names = await rowNames();
    check("T1a. switch is OFF by default", (await switchState()) === "false");
    // Strict rule: department membership AND Activity participation — the non-member Project owner never qualifies.
    check("T1b. the member Activity Owner has a row; the non-member Project owner has none", names.includes(N.assignee) && !names.includes(N.owner), names);
    check("T1c. eligible non-participant has NO row", !names.includes(N.eligible), names);
    check("T1d. no 'Eligible' marker anywhere", (await page.getByTestId("rp-eligible-marker").count()) === 0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/rp-eligible-off.png` });

    console.log("\n=== T2. Toggle ON ===\n");
    await Promise.all([page.waitForURL((u) => u.searchParams.get("eligible") === "1", { timeout: 60000 }), page.getByTestId("rp-show-eligible").click()]);
    await rowOf(N.eligible).waitFor({ state: "visible", timeout: 60000 });
    await waitReady(`BVET Bar ${RUN}`);
    names = await rowNames();
    check("T2a. URL has eligible=1 and the switch is ON", (await switchState()) === "true");
    check("T2b. eligible non-participant appears exactly once", names.filter((n) => n === N.eligible).length === 1, names);
    check("T2c. ...with the 'Eligible' marker", (await markerCount(N.eligible)) === 1);
    check("T2d. participant unmarked and not duplicated; the non-member Project owner still absent (ON never adds non-members)", (await markerCount(N.assignee)) === 0 &&
      names.filter((n) => n === N.assignee).length === 1 && !names.includes(N.owner), names);
    check("T2e. other department's eligible member absent", !names.includes(N.otherDept));
    const knobShift = await page.getByTestId("rp-show-eligible").evaluate(async (el) => {
      await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished));
      return new DOMMatrix(getComputedStyle(el.firstElementChild as Element).transform).m41;
    });
    check("T2f. the switch is visibly ON (knob moved)", knobShift > 0, knobShift);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/rp-eligible-on.png` });

    console.log("\n=== T3. Drag-reassign onto the eligible non-participant ===\n");
    const bar = page.getByText(`BVET Bar ${RUN}`, { exact: false }).first();
    await bar.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
    const [box, fromRow, toRow] = await Promise.all([bar.boundingBox(), rowOf(N.assignee).boundingBox(), rowOf(N.eligible).boundingBox()]);
    if (!box || !fromRow || !toRow) throw new Error("drag geometry not found");
    const sx = box.x + box.width / 2, sy = box.y + box.height / 2, dy = toRow.y - fromRow.y;
    const response = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().includes(`/api/activities/${activity.id}`), { timeout: 30000 });
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    for (let i = 1; i <= 10; i++) await page.mouse.move(sx, sy + (dy * i) / 10);
    await page.mouse.up();
    await response;
    check("T3a. exactly one PATCH, 200", patches.length === 1 && patches[0].status === 200, patches);
    const body = patches[0] ? JSON.parse(patches[0].body) : {};
    check("T3b. PATCH changes the Owner to the eligible user (ownerId), never sends Related Users; dates unchanged", body.ownerId === eligible.id && !("assignedUserIds" in body) && body.startDate === today.toISOString(), body);
    const db = await prisma.projectActivity.findUnique({ where: { id: activity.id }, select: { ownerId: true, assignedUsers: { select: { id: true } }, startDate: true } });
    check("T3c. DB: Owner = the eligible user; Related Users unchanged (still the former Owner only)", db?.ownerId === eligible.id && JSON.stringify(db?.assignedUsers.map((u) => u.id)) === JSON.stringify([assignee.id]) && db?.startDate?.getTime() === today.getTime(), db);

    console.log("\n=== T4. Now a participant — toggle OFF ===\n");
    await page.goto(boardUrl(deptA.id, false));
    await waitReady(`BVET Bar ${RUN}`);
    names = await rowNames();
    check("T4a. previously eligible user (now the Owner) keeps a row with the toggle OFF", names.includes(N.eligible), names);
    check("T4b. ...unmarked (Owner now)", (await markerCount(N.eligible)) === 0 && (await page.getByTestId("rp-eligible-marker").count()) === 0);
    check("T4c. former Owner — still a Related User — has no row", !names.includes(N.assignee), names);
    const [barBox, eligRow] = await Promise.all([page.getByText(`BVET Bar ${RUN}`, { exact: false }).first().boundingBox(), rowOf(N.eligible).boundingBox()]);
    check("T4d. the bar sits on the new Owner's row", !!barBox && !!eligRow && Math.abs(barBox.y + barBox.height / 2 - (eligRow.y + eligRow.height / 2)) < 40, { barBox, eligRow });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/rp-eligible-after.png` });

    console.log("\n=== T5. Scope isolation (department B, ON) ===\n");
    await page.goto(boardUrl(deptB.id, true));
    await rowOf(N.otherDept).waitFor({ state: "visible", timeout: 120000 });
    names = await rowNames();
    check("T5a. B's eligible member listed with the marker", names.includes(N.otherDept) && (await markerCount(N.otherDept)) === 1);
    check("T5b. none of department A's people appear", ![N.owner, N.assignee, N.eligible].some((n) => names.includes(n)), names);
    check("T5c. A's activity is not on B's board", (await page.getByText(`BVET Bar ${RUN}`, { exact: false }).count()) === 0);

    console.log("\n=== T6. Reset filters keeps the toggle ===\n");
    await page.goto(`${boardUrl(deptA.id, true)}&projectId=${project.id}`);
    await waitReady(`BVET Bar ${RUN}`);
    const reset = page.getByRole("button", { name: /reset filters/i }).first();
    if (await reset.count()) {
      await Promise.all([page.waitForURL((u) => !u.searchParams.has("projectId"), { timeout: 60000 }), reset.click()]);
      await page.getByTestId("rp-show-eligible").waitFor();
      check("T6. after Reset filters: projectId cleared, eligible=1 and switch still ON",
        new URL(page.url()).searchParams.get("eligible") === "1" && (await switchState()) === "true", page.url());
    } else {
      check("T6. Reset filters button present", false);
    }
  } finally {
    await browser.close();
    await prisma.projectActivity.deleteMany({ where: { id: activity.id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: project.id } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const d of [deptA.id, deptB.id]) {
      for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: d } }).catch(() => {});
      await prisma.department.delete({ where: { id: d } }).catch((e) => console.warn("cleanup department", e.message));
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
