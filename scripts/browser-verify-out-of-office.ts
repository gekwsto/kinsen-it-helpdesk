/**
 * Real-browser acceptance for Out of Office (own BVOOO<run> fixtures only).
 *
 *  M. Management page (department user): profile-menu entry; create (range +
 *     single day); edit; client and server validation (End < Start, overlap);
 *     delete with confirmation; desktop + mobile screenshots.
 *  R. Resource Planning (Administrator), next UTC week:
 *     - Out of Office bars + shaded range, exact #779801, legend (4 entries);
 *     - identical dates in Expected (default) and Actual, still shown after
 *       switching with the toggle;
 *     - member without Activities shown; Activity filters don't hide absences;
 *     - tooltip: employee + range (+ notes for an Administrator);
 *     - existing conflict marked, Activity unchanged;
 *     - drag onto an absence / reassignment to an absent employee / deeper
 *       into an existing conflict → rejected with the server's message,
 *       nothing written;
 *     - Out of Office bars cannot be dragged / resized / reassigned;
 *     - desktop + mobile screenshots.
 *  V. Notes privacy: another department member's tooltip has no notes.
 *  G. Project Gantt / Activity Gantt show no Out of Office.
 *
 * Usage: BASE_URL=http://localhost:3001 SHOT_DIR=… npx tsx scripts/browser-verify-out-of-office.ts
 */
import { browserScreenshotDir } from "./browser-artifacts";
import os from "os";
import path from "path";
import bcrypt from "bcryptjs";
import { chromium, type Locator, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateActivity, fixtureCreateProject } from "./workspace-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOT_DIR = browserScreenshotDir("out-of-office", process.env.SHOT_DIR);
const RUN = Date.now();
const T = `BVOOO ${RUN}`;
const PASSWORD = `Bvooo-${RUN}-Pw!`;
const OOO_RGB = "rgb(119, 152, 1)";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOT_DIR, `ooo-${name}.png`), fullPage: true });

// Next UTC week (Mon…Sun) — always in the future, independent of today.
const now = new Date();
const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
const MON = new Date(todayUtc - ((now.getUTCDay() + 6) % 7) * 86400000 + 7 * 86400000);
const day = (n: number) => new Date(MON.getTime() + n * 86400000);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const dmy = (d: Date) => `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;

async function login(page: Page, email: string) {
  await page.goto(`${BASE}/login`);
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
}

/** Pointer drag of a bar by dx/dy px; resolves on the PATCH response (or after a window in which none may occur). */
async function drag(page: Page, el: Locator, dx: number, dy: number, expectPatch: boolean) {
  const isPatch = (r: { url(): string; request(): { method(): string } }) => r.url().includes("/api/activities/") && r.request().method() === "PATCH";
  const done = page.waitForResponse(isPatch, { timeout: expectPatch ? 15000 : 1500 }).catch(() => null);
  await el.evaluate((n) => n.scrollIntoView({ block: "center", inline: "nearest" }));
  const box = (await el.boundingBox())!;
  const x = box.x + Math.min(box.width / 2, 20);
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x + (dx * i) / 10, y + (dy * i) / 10);
  await page.mouse.up();
  return done;
}

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const mkUser = (key: string, role: Role) =>
    prisma.user.create({ data: { email: `bvooo-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const admin = await mkUser("admin", Role.ADMIN);
  const mgr = await mkUser("mgr", Role.USER);
  const bob = await mkUser("bob", Role.USER);
  const carol = await mkUser("carol", Role.USER);
  const userIds = [admin.id, mgr.id, bob.id, carol.id];
  const D = await createDepartment({ name: `${T} Dept`, slug: `bvooo-${RUN}` });
  for (const u of [mgr, bob, carol]) await membershipFixture.create({ data: { userId: u.id, departmentId: D.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isActive: true } });
  const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, ownerId: admin.id, departmentId: D.id, status: ProjectStatus.IN_PROGRESS } });
  const other = await fixtureCreateProject(prisma, { data: { title: `${T} Other`, ownerId: admin.id, departmentId: D.id, status: ProjectStatus.IN_PROGRESS } });
  const act = async (title: string, user: string, s: Date, e: Date, projectId = project.id) =>
    (await fixtureCreateActivity(prisma, { data: { title: `${T} ${title}`, departmentId: D.id, projectId, status: "IN_PROGRESS", ownerId: admin.id, createdById: admin.id, startDate: s, dueDate: e, expectedStartDate: s, expectedFinishDate: e, expectedDays: 1, assignedUsers: { connect: [{ id: user }] } } })).id;
  const a1 = await act("Existing conflict", bob.id, day(0), day(1)); // Mon–Tue, bob absent Tue–Wed
  const a2 = await act("Friday task", bob.id, day(4), day(4)); // Fri
  // Absences (admin-created fixtures): bob Tue–Wed with notes, carol Thu–Sun (no Activities).
  const bobOoo = await prisma.outOfOfficeEntry.create({ data: { userId: bob.id, startDate: day(1), endDate: day(2), notes: "Private medical note" } });
  await prisma.outOfOfficeEntry.create({ data: { userId: carol.id, startDate: day(3), endDate: day(6) } });
  const snap = async (id: string) => JSON.stringify(await prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { startDate: true, dueDate: true, expectedStartDate: true, expectedFinishDate: true, updatedAt: true, assignedUsers: { select: { id: true } } } }));
  const a1Before = await snap(a1);

  const browser = await chromium.launch();
  try {
    // ── M. Management page ──
    console.log("\n=== M. Management page (department user) ===\n");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await login(page, mgr.email);
    await page.goto(`${BASE}/dashboard`);
    await page.locator("header").getByRole("button").filter({ hasText: mgr.name! }).click();
    const menuItem = page.getByRole("menuitem", { name: "Out of Office" });
    check("M1. Profile menu has an 'Out of Office' entry", await menuItem.isVisible());
    await Promise.all([page.waitForURL(/\/out-of-office$/), menuItem.click()]);
    await page.getByTestId("ooo-form").waitFor();
    check("M2. Management page opens with an empty list", await page.getByTestId("ooo-empty").isVisible());

    const fillDates = async (start: Date, end: Date) => {
      await page.locator("#ooo-start").fill(dmy(start));
      await page.locator("#ooo-start").blur();
      await page.locator("#ooo-end").fill(dmy(end));
      await page.locator("#ooo-end").blur();
    };
    const submit = async () => {
      const resp = page.waitForResponse((r) => r.url().includes("/api/out-of-office") && r.request().method() !== "GET", { timeout: 5000 }).catch(() => null);
      await page.getByTestId("ooo-submit").click();
      return resp;
    };
    const mgrStart = new Date(MON.getTime() + 21 * 86400000);
    await fillDates(mgrStart, new Date(mgrStart.getTime() + 2 * 86400000));
    await page.locator("#ooo-notes").fill("Family trip");
    const created = await submit();
    await page.getByTestId("ooo-entry").first().waitFor();
    const firstRange = await page.getByTestId("ooo-entry-range").first().innerText();
    check("M3. Create a range → 201 and listed with inclusive dates", created?.status() === 201 && firstRange.includes(`${dmy(mgrStart)} – ${dmy(new Date(mgrStart.getTime() + 2 * 86400000))}`), firstRange);
    const single = new Date(mgrStart.getTime() + 7 * 86400000);
    await fillDates(single, single);
    const createdSingle = await submit();
    await page.getByTestId("ooo-entry").nth(1).waitFor();
    const listText = await page.getByTestId("ooo-list").innerText();
    check("M4. Single-day entry → 201, shown as 'Single day'", createdSingle?.status() === 201 && listText.includes("Single day"));
    await fillDates(new Date(mgrStart.getTime() + 2 * 86400000), new Date(mgrStart.getTime() + 1 * 86400000));
    const noRequest = await submit();
    check("M5. End before Start → inline error, no request sent", noRequest === null && (await page.getByTestId("ooo-error").innerText()).includes("End Date cannot be before Start Date"));
    await fillDates(new Date(mgrStart.getTime() + 1 * 86400000), new Date(mgrStart.getTime() + 4 * 86400000));
    const overlap = await submit();
    await page.getByTestId("ooo-error").waitFor();
    check("M6. Overlap → server 409 message shown, nothing added", overlap?.status() === 409 && (await page.getByTestId("ooo-error").innerText()).includes("overlaps an existing Out of Office entry") && (await prisma.outOfOfficeEntry.count({ where: { userId: mgr.id } })) === 2);
    await page.locator("#ooo-start").fill("");
    await page.locator("#ooo-end").fill("");
    // Edit the range entry (listed newest first → the single day is first).
    const rangeRow = page.getByTestId("ooo-entry").filter({ hasText: "Family trip" });
    await rangeRow.getByRole("button", { name: /^Edit/ }).click();
    await page.locator("#ooo-end").fill(dmy(new Date(mgrStart.getTime() + 3 * 86400000)));
    await page.locator("#ooo-end").blur();
    const edited = await submit();
    await page.waitForFunction((t) => document.body.innerText.includes(t), `${dmy(mgrStart)} – ${dmy(new Date(mgrStart.getTime() + 3 * 86400000))}`, { timeout: 5000 }).catch(() => {});
    check("M7. Edit → 200, list shows the new End Date", edited?.status() === 200 && (await page.getByTestId("ooo-list").innerText()).includes(dmy(new Date(mgrStart.getTime() + 3 * 86400000))));
    await shot(page, "management-desktop");
    await page.getByTestId("ooo-entry").filter({ hasText: "Single day" }).getByRole("button", { name: /^Delete/ }).click();
    const delResp = page.waitForResponse((r) => r.url().includes("/api/out-of-office/") && r.request().method() === "DELETE");
    await page.getByTestId("ooo-confirm-delete").click();
    check("M8. Delete with confirmation → 204, entry removed", (await delResp).status() === 204 && (await prisma.outOfOfficeEntry.count({ where: { userId: mgr.id } })) === 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await page.getByTestId("ooo-form").waitFor();
    check("M9. Mobile 390: no horizontal overflow", await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
    await shot(page, "management-mobile");

    // ── V. Notes privacy (mgr views the board) ──
    console.log("\n=== V. Notes privacy ===\n");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/projects/resource-planning?departmentId=${D.id}&from=${ymd(MON)}`);
    const bobBarMgr = page.locator(`[data-testid="rp-ooo-bar"][data-user-id="${bob.id}"]`);
    await bobBarMgr.waitFor({ timeout: 60000 });
    await bobBarMgr.hover();
    const tipMgr = page.getByRole("tooltip");
    await tipMgr.waitFor();
    const tipMgrText = await tipMgr.innerText();
    check("V1. Another member's tooltip shows employee + range but NOT the private notes", tipMgrText.includes(bob.name!) && tipMgrText.includes(`${dmy(day(1))} – ${dmy(day(2))}`) && !tipMgrText.includes("Private medical note"), tipMgrText);
    await ctx.close();

    // ── R. Resource Planning (Administrator) ──
    console.log("\n=== R. Resource Planning ===\n");
    const actx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ap = await actx.newPage();
    const patches: string[] = [];
    ap.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes("/api/activities/")) patches.push(r.url()); });
    await login(ap, admin.email);
    const rpUrl = `${BASE}/projects/resource-planning?departmentId=${D.id}&from=${ymd(MON)}`;
    await ap.goto(rpUrl);
    const oooBars = ap.getByTestId("rp-ooo-bar");
    await oooBars.first().waitFor({ timeout: 60000 });
    const readBars = () => oooBars.evaluateAll((els) => els.map((e) => `${e.getAttribute("data-user-id")}|${e.getAttribute("data-start")}|${e.getAttribute("data-end")}|${(e.textContent ?? "").trim()}`).sort());
    const expectedBars = await readBars();
    const mode0 = await ap.getByTestId("timeline-mode-toggle").getAttribute("data-mode");
    check("R1. Expected is the default mode; bars labelled 'Out of Office' for bob (Tue–Wed) and carol (Thu–Sun)", mode0 === "expected" && JSON.stringify(expectedBars) === JSON.stringify([`${bob.id}|${ymd(day(1))}|${ymd(day(2))}|Out of Office`, `${carol.id}|${ymd(day(3))}|${ymd(day(6))}|Out of Office`].sort()), expectedBars);
    const colors = await ap.evaluate(() => ({
      bar: getComputedStyle(document.querySelector('[data-testid="rp-ooo-bar"]')!).backgroundColor,
      shade: getComputedStyle(document.querySelector('[data-testid="rp-ooo-shade"]')!).backgroundColor,
      shadeOpacity: getComputedStyle(document.querySelector('[data-testid="rp-ooo-shade"]')!).opacity,
      shadePointer: getComputedStyle(document.querySelector('[data-testid="rp-ooo-shade"]')!).pointerEvents,
    }));
    check(`R2. Exact #779801 bar; shaded range #779801 at reduced opacity, pointer-transparent`, colors.bar === OOO_RGB && colors.shade === OOO_RGB && Number(colors.shadeOpacity) > 0 && Number(colors.shadeOpacity) < 0.5 && colors.shadePointer === "none", colors);
    const legend = await ap.getByTestId("rp-classification-legend").locator("span.flex").evaluateAll((els) => els.map((el) => `${(el.textContent ?? "").trim()}|${getComputedStyle(el.querySelector("span")!).backgroundColor}`));
    check("R3. Legend: the three classifications (unchanged) + Out of Office #779801", JSON.stringify(legend) === JSON.stringify(["Day-to-Day Task|rgb(121, 36, 138)", "Extra Requirement|rgb(11, 85, 188)", "Originally Planned|rgb(148, 163, 184)", `Out of Office|${OOO_RGB}`]), legend);
    const carolRow = await ap.evaluate((name) => [...document.querySelectorAll("p")].some((p) => p.textContent === name), carol.name);
    const carolEligibleMarker = await ap.evaluate((name) => {
      const p = [...document.querySelectorAll("p")].find((el) => el.textContent === name);
      return !!p?.parentElement?.querySelector('[data-testid="rp-eligible-marker"]');
    }, carol.name);
    check("R4. Member with an absence but no Activities (carol) has a row — not mislabelled 'Eligible'", carolRow && !carolEligibleMarker);
    await shot(ap, "rp-expected-desktop");
    const conflictBar = ap.getByTestId("rp-activity-bar").filter({ hasText: "Existing conflict" });
    check("R5. Existing overlapping Activity shows a conflict indicator; Friday task does not", (await conflictBar.getByTestId("rp-ooo-conflict").count()) === 1 && (await ap.getByTestId("rp-activity-bar").filter({ hasText: "Friday task" }).getByTestId("rp-ooo-conflict").count()) === 0);
    await conflictBar.hover();
    await ap.getByRole("tooltip").filter({ hasText: "Conflicts with Out of Office" }).waitFor({ timeout: 5000 }).catch(() => {});
    check("R6. Conflict tooltip names the absence range", (await ap.getByRole("tooltip").innerText().catch(() => "")).includes(`Conflicts with Out of Office: ${dmy(day(1))} – ${dmy(day(2))}`));
    await ap.mouse.move(5, 5);
    const bobBar = ap.locator(`[data-testid="rp-ooo-bar"][data-user-id="${bob.id}"]`);
    await bobBar.hover();
    const adminTip = await ap.getByRole("tooltip").filter({ hasText: "Out of Office" }).innerText().catch(() => "");
    check("R7. Out of Office tooltip: employee, range and (Administrator) notes", adminTip.includes(bob.name!) && adminTip.includes(`${dmy(day(1))} – ${dmy(day(2))}`) && adminTip.includes("Private medical note"), adminTip);
    await ap.mouse.move(5, 5);
    // Bar geometry for drags.
    const pxPerDay = await bobBar.evaluate((el) => el.parentElement!.parentElement!.getBoundingClientRect().width / 7);

    // Out of Office bars are inert.
    const oooBefore = JSON.stringify(await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: bobOoo.id } }));
    const urlBefore = ap.url();
    const carolRowEl = ap.locator(`[data-testid="rp-ooo-bar"][data-user-id="${carol.id}"]`);
    const dy = (await carolRowEl.boundingBox())!.y - (await bobBar.boundingBox())!.y;
    await drag(ap, bobBar, pxPerDay * 2, 0, false);
    await drag(ap, bobBar, 0, dy, false);
    const box = (await bobBar.boundingBox())!;
    await ap.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
    await ap.mouse.down();
    await ap.mouse.move(box.x + box.width + pxPerDay, box.y + box.height / 2, { steps: 5 });
    await ap.mouse.up();
    await ap.waitForTimeout(500);
    check("R8. Out of Office bar cannot be dragged, resized (edge) or reassigned: no request, entry unchanged, no navigation", patches.length === 0 && JSON.stringify(await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: bobOoo.id } })) === oooBefore && ap.url() === urlBefore && (await ap.locator('[data-testid="rp-ooo-bar"][draggable="true"]').count()) === 0);

    // Drag the Friday task onto bob's absence (Fri → Wed, -2 days) → rejected.
    const a2Before = await snap(a2);
    const friBar = ap.getByTestId("rp-activity-bar").filter({ hasText: "Friday task" }).locator("xpath=..");
    const rejected = await drag(ap, friBar, -pxPerDay * 2, 0, true);
    const toast = await ap.locator("[data-sonner-toast]").filter({ hasText: "Out of Office" }).first().innerText({ timeout: 5000 }).catch(() => "");
    check("R9. Drag onto the employee's absence → 409 with the employee + range in the message; nothing written", rejected?.status() === 409 && toast.includes(bob.name!) && toast.includes(`${dmy(day(1))} – ${dmy(day(2))}`) && (await snap(a2)) === a2Before, { status: rejected?.status(), toast });
    await ap.waitForTimeout(300);
    const friBox = (await friBar.boundingBox())!;
    check("R10. Rejected bar snaps back to Friday", Math.abs(friBox.x - ((await bobBar.boundingBox())!.x + 3 * pxPerDay)) < pxPerDay / 2);
    // Reassign the Friday task to carol (absent Thu–Sun) → rejected.
    const dyCarol = (await carolRowEl.boundingBox())!.y - friBox.y;
    const reassign = await drag(ap, friBar, 0, dyCarol, true);
    const toast2 = await ap.locator("[data-sonner-toast]").filter({ hasText: carol.name! }).first().innerText({ timeout: 5000 }).catch(() => "");
    check("R11. Reassignment to an absent employee → 409 naming her; still assigned to bob", reassign?.status() === 409 && toast2.includes(`${dmy(day(3))} – ${dmy(day(6))}`) && (await snap(a2)) === a2Before, { status: reassign?.status(), toast2 });
    // The existing conflict (Mon–Tue, 1 day inside Tue–Wed) dragged +1 day → 2 days → increase → rejected.
    const growBar = ap.getByTestId("rp-activity-bar").filter({ hasText: "Existing conflict" }).locator("xpath=..");
    const grown = await drag(ap, growBar, pxPerDay, 0, true);
    const toast3 = await ap.locator("[data-sonner-toast]").filter({ hasText: "grow from 1 day to 2 days" }).first().innerText({ timeout: 5000 }).catch(() => "");
    check("R11b. Dragging an existing conflict deeper into the absence (1 → 2 days) → 409 explaining the growth", grown?.status() === 409 && toast3.includes(bob.name!), { status: grown?.status(), toast3 });
    check("R12. The existing conflict Activity was never modified", (await snap(a1)) === a1Before);

    // Switch to Actual via the toggle — same absences.
    await ap.getByTestId("timeline-mode-toggle").getByRole("button", { name: "Actual" }).click();
    await ap.waitForURL(/timeline=actual/);
    await ap.waitForFunction(() => document.querySelector('[data-testid="timeline-mode-toggle"]')?.getAttribute("data-mode") === "actual");
    await oooBars.first().waitFor();
    const actualBars = await readBars();
    check("R13. Actual mode: identical Out of Office bars (same users, same dates)", JSON.stringify(actualBars) === JSON.stringify(expectedBars), actualBars);
    check("R14. Actual mode: conflict indicator still shown", (await ap.getByTestId("rp-activity-bar").filter({ hasText: "Existing conflict" }).getByTestId("rp-ooo-conflict").count()) === 1);
    // Screenshot on a fresh load (the drags above scrolled the chart sideways).
    await ap.goto(`${rpUrl}&timeline=actual`);
    await oooBars.first().waitFor({ timeout: 60000 });
    await ap.mouse.move(5, 5);
    await shot(ap, "rp-actual-desktop");
    await ap.getByTestId("timeline-mode-toggle").getByRole("button", { name: "Expected" }).click();
    await ap.waitForFunction(() => document.querySelector('[data-testid="timeline-mode-toggle"]')?.getAttribute("data-mode") === "expected");
    check("R15. Back to Expected: still shown", JSON.stringify(await readBars()) === JSON.stringify(expectedBars));

    // Activity filter (another Project) does not hide absences.
    await ap.goto(`${rpUrl}&projectId=${other.id}`);
    await oooBars.first().waitFor({ timeout: 60000 });
    check("R16. Project filter with no matching Activities: absences and absent rows still shown", JSON.stringify(await readBars()) === JSON.stringify(expectedBars) && (await ap.getByTestId("rp-activity-bar").count()) === 0);

    await ap.setViewportSize({ width: 390, height: 844 });
    await ap.goto(rpUrl);
    await oooBars.first().waitFor({ timeout: 60000 });
    check("R17. Mobile 390: absences rendered; page has no horizontal overflow", (await oooBars.count()) === 2 && (await ap.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)));
    await shot(ap, "rp-mobile");

    // ── G. Gantt pages ──
    console.log("\n=== G. Project / Activity Gantt ===\n");
    await ap.setViewportSize({ width: 1440, height: 900 });
    for (const [label, url] of [["Project Gantt", `/projects/gantt?departmentId=${D.id}&from=${ymd(MON)}`], ["Activity Gantt", `/activities/gantt?from=${ymd(MON)}`]] as const) {
      await ap.goto(`${BASE}${url}`);
      await ap.waitForLoadState("networkidle").catch(() => {});
      const has = await ap.evaluate(() => ({ text: document.body.innerText.includes("Out of Office"), el: !!document.querySelector('[data-testid^="rp-ooo"]') }));
      check(`G. ${label}: no Out of Office text or elements`, !has.text && !has.el, has);
    }
    await actx.close();
  } finally {
    await browser.close();
    await prisma.outOfOfficeEntry.deleteMany({ where: { userId: { in: userIds } } }).catch((e) => console.warn("cleanup ooo", e.message));
    await prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.warn("cleanup activities", e.message));
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: [project.id, other.id, a1, a2] } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: D.id } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: D.id } }).catch((e) => console.warn("cleanup department", e.message));
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    const left = (await prisma.user.count({ where: { id: { in: userIds } } })) + (await prisma.department.count({ where: { id: D.id } })) + (await prisma.projectActivity.count({ where: { title: { startsWith: T } } })) + (await prisma.outOfOfficeEntry.count({ where: { userId: { in: userIds } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\nScreenshots: ${SHOT_DIR}/ooo-*.png`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
