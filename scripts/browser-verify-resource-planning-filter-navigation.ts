/**
 * Browser verification — Resource Planning filter navigation (shared
 * hooks/use-url-filter-navigation.ts, same mechanism as Project Gantt).
 *
 *  R0  While a filter navigation is pending: no full-screen loader, the board
 *      stays visible, the filter card shows "Updating…" (aria-busy).
 *  R1  A 2nd filter chosen while the 1st navigation is still pending → BOTH
 *      kept in the final URL (previously the 2nd push was built from the
 *      stale URL); the Selects show both choices while pending (no snap-back).
 *  R2  A 3rd change (Show eligible users) composes with both as well.
 *  R3  The final board reflects the filters (server-side narrowing).
 *  R4  Reset filters clears the data filters, keeps the department and the
 *      "Show eligible users" view option (unchanged contract).
 *
 * The race is made deterministic test-side only: board RSC responses are
 * held ~4s (a slow network) so the later changes land while the first
 * navigation is pending.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-resource-planning-filter-navigation.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, ActivityPriority, DepartmentRole } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Rf-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const dept = await createDepartment({ name: `BVRF ${RUN}`, slug: `bvrf-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const userIds: string[] = [];
  const mk = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `bvrf-${tag}-${RUN}@kinsen.gr`, name: `BVRF ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  const admin = await mk("admin", Role.ADMIN);
  const todoHigh = await mk("todohigh"), progLow = await mk("proglow");
  for (const u of [todoHigh, progLow]) await membershipFixture.create({ data: { userId: u.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  const nowLocal = new Date();
  const ymd = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, "0")}-${String(nowLocal.getDate()).padStart(2, "0")}`;
  const today = new Date(`${ymd}T00:00:00.000Z`);
  const project = await fixtureCreateProject(prisma, { data: { title: `BVRF Project ${RUN}`, departmentId: dept.id, ownerId: admin.id } });
  await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
  await attachOwnDepartmentWorkspaces({ activityIds: [(await fixtureCreateActivity(prisma, { data: { title: `BVRF TodoHigh ${RUN}`, projectId: project.id, departmentId: dept.id, status: ActivityStatus.TODO, priority: ActivityPriority.HIGH, startDate: today, dueDate: today, assignedUsers: { connect: [{ id: todoHigh.id }] } } })).id] });
  await attachOwnDepartmentWorkspaces({ activityIds: [(await fixtureCreateActivity(prisma, { data: { title: `BVRF ProgLow ${RUN}`, projectId: project.id, departmentId: dept.id, status: ActivityStatus.IN_PROGRESS, priority: ActivityPriority.LOW, startDate: today, dueDate: today, assignedUsers: { connect: [{ id: progLow.id }] } } })).id] });
  const boardUrl = `${BASE}/projects/resource-planning?departmentId=${dept.id}&view=week&from=${ymd}`;

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    const ready = () =>
      page.waitForFunction(() => {
        const f = document.querySelector('[data-testid="rp-filters"]');
        return f?.getAttribute("data-hydrated") === "true" && f.getAttribute("aria-busy") !== "true";
      }, null, { timeout: 120000 });
    await page.goto(boardUrl);
    await page.getByText(`BVRF TodoHigh ${RUN}`).first().waitFor({ timeout: 120000 });
    await ready();

    const pick = async (testId: string, name: string) => {
      await page.getByTestId(testId).click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    const trig = async (testId: string) => (await page.getByTestId(testId).innerText()).trim();
    await page.route("**/projects/resource-planning?**", async (route) => {
      if (route.request().headers()["rsc"] === "1") await new Promise((r) => setTimeout(r, 4000));
      // A superseded navigation's request is cancelled by the browser while
      // held here; continuing it then fails with "already handled" — expected.
      await route.continue().catch((e: Error) => { if (!/already handled/i.test(e.message)) throw e; });
    });

    console.log("\n=== R. Rapid filter changes ===\n");
    await pick("rp-filter-status", "To Do");
    // Wait for the first Select to finish closing (its modal layer), not a fixed time.
    await page.waitForFunction(() => !document.querySelector('[role="listbox"]') && getComputedStyle(document.body).pointerEvents !== "none");
    const overlayOpacity = await page.locator('div[role="status"].fixed.inset-0').evaluate((el) => getComputedStyle(el).opacity);
    const updating = await page.getByTestId("rp-filters-updating").isVisible();
    const boardVisible = await page.getByText(`BVRF TodoHigh ${RUN}`).first().isVisible();
    const committedEarly = new URL(page.url()).searchParams.has("status");
    check("R0. pending: no full-screen loader, board visible, filter card shows 'Updating…'", overlayOpacity === "0" && updating && boardVisible, { overlayOpacity, updating, boardVisible });
    await pick("rp-filter-priority", "High");
    await page.waitForFunction(() => !document.querySelector('[role="listbox"]') && getComputedStyle(document.body).pointerEvents !== "none");
    await page.getByTestId("rp-show-eligible").click();
    const shownWhilePending = { status: await trig("rp-filter-status"), priority: await trig("rp-filter-priority"), eligible: await page.getByTestId("rp-show-eligible").getAttribute("aria-checked") };
    check("R1a. while pending, every control shows its chosen value (no snap-back)", shownWhilePending.status === "To Do" && shownWhilePending.priority === "High" && shownWhilePending.eligible === "true", shownWhilePending);
    const allKept = await page
      .waitForURL((u) => u.searchParams.get("status") === "TODO" && u.searchParams.get("priority") === "HIGH" && u.searchParams.get("eligible") === "1", { timeout: 30000 })
      .then(() => true)
      .catch(() => false);
    // In-flight handlers may hold a request the browser has since cancelled
    // (superseded navigation): drop the routes without waiting on them and
    // without letting their "already handled" error crash the run.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    check("R1b/R2. changes made while the first navigation was pending ALL reach the final URL", allKept && !committedEarly, { url: page.url(), committedEarly });
    await ready();
    // The moment the filter card reports settled, every control must still
    // show the chosen value — never the older navigation's server values.
    const shownSettled = { status: await trig("rp-filter-status"), priority: await trig("rp-filter-priority"), eligible: await page.getByTestId("rp-show-eligible").getAttribute("aria-checked"), url: page.url() };
    check("R1c. once settled, every control shows its chosen value (no stale snap-back)", shownSettled.status === "To Do" && shownSettled.priority === "High" && shownSettled.eligible === "true", shownSettled);
    const body = await page.locator("main").innerText();
    check("R3. final board narrowed server-side (TODO+HIGH activity shown, IN_PROGRESS+LOW not)", body.includes(`BVRF TodoHigh ${RUN}`) && !body.includes(`BVRF ProgLow ${RUN}`));

    console.log("\n=== Reset ===\n");
    await page.getByRole("button", { name: "Reset filters" }).click();
    await page.waitForURL((u) => !u.searchParams.has("status") && !u.searchParams.has("priority"), { timeout: 30000 });
    await ready();
    const u = new URL(page.url());
    check("R4. Reset filters clears status/priority, keeps department and 'Show eligible users'", u.searchParams.get("departmentId") === dept.id && u.searchParams.get("eligible") === "1" &&
      (await trig("rp-filter-status")) === "Any status" && (await trig("rp-filter-priority")) === "Any priority", { search: u.search, status: await trig("rp-filter-status"), priority: await trig("rp-filter-priority") });
  } finally {
    await browser.close();
    await prisma.projectActivity.deleteMany({ where: { projectId: project.id } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: project.id } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: dept.id } }).catch(() => {});
    await prisma.department.delete({ where: { id: dept.id } }).catch((e) => console.warn("cleanup department", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
