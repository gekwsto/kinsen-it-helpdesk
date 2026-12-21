/**
 * Browser verification — Shared Tickets (/tickets/shared) and the temporarily
 * hidden "Share with my sub-department" checkbox. Runs against a production
 * build (`next start`) with synthetic, run-id tagged users / departments /
 * tickets created here and removed in `finally`.
 *
 *  1. Navigation: Tickets menu order, active state, mobile drawer.
 *  2. REQUESTER-tier list: exactly the department-shared tickets of all eligible
 *     departments, any status (Open / Closed / Cancelled / Merged / custom);
 *     Requester + Department columns.
 *  3. Every listed ticket opens (detail page).
 *  4. Header Department selector has no effect on the list.
 *  5. Custom ticket.view role user; user with no membership (empty state);
 *     filtered no-results state.
 *  6. Filters (Department / Status / search), sort, pagination, Reset;
 *     manipulated ?departmentId cannot widen the scope.
 *  7. Live refresh: sharing / unsharing appears / disappears without reload.
 *  8. Hidden sub-department checkbox for every role (Ticket Details + Create
 *     Ticket); "Share with my department" still visible and working.
 *  9. API: hidden flag still settable by authorized callers, blocked for others,
 *     untouched by unrelated edits, still cleared by the existing rule.
 * 10. Responsive: no horizontal page overflow at 390 / 768 / 1440.
 *
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --experimental-test-module-mocks \
 *   --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-shared-tickets.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { createSubDepartment } from "@/lib/services/sub-department-service";
import { grantSubDepartmentMembership } from "@/lib/services/sub-department-membership-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVST ${RUN_ID}`;
const PASSWORD = `St-${RUN_ID}-Pw!`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000); // no unbounded waits on any action
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 60000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60000 }), page.click('button:has-text("Sign in as Admin")')]);
  return { ctx, page };
}
// The live-refresh SSE stream keeps a request open, so "networkidle" is never reached — cap the wait; assertions wait on concrete content.
const settle = (page: Page) => page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined).then(() => page.waitForTimeout(400));
/** Titles of the ticket rows currently rendered (fixture-tagged only). */
async function rowTitles(page: Page): Promise<string[]> {
  const texts = await page.locator("table tbody tr").allInnerTexts();
  const out: string[] = [];
  for (const t of texts) {
    const m = t.match(new RegExp(`${T} ([^\\n\\t]+)`));
    if (m) out.push(m[1].trim());
  }
  return out.sort();
}
async function openShared(page: Page, query = "") {
  await page.goto(`${BASE}/tickets/shared${query}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Shared Tickets", exact: true }).waitFor({ timeout: 60000 });
  await settle(page);
}
const sameSet = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], roles: [] as { id: string; key: string }[], tickets: [] as string[], subDepts: [] as string[], statuses: [] as string[] };
  const browser = await chromium.launch();
  try {
    // ── Fixtures ──────────────────────────────────────────────────────────
    const mkDept = async (tag: string) => {
      const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvst-${tag.toLowerCase()}-${RUN_ID}` });
      ids.depts.push(d.id);
      return d;
    };
    const A = await mkDept("A");
    const B = await mkDept("B");
    const C = await mkDept("C");
    const subA = await createSubDepartment({ departmentId: A.id, name: `${T} SubA` });
    ids.subDepts.push(subA.id);
    const st = async (deptId: string, name: string) => (await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: deptId, name } })).id;
    const sA = { open: await st(A.id, "Open"), closed: await st(A.id, "Closed"), cancelled: await st(A.id, "Cancelled"), resolved: await st(A.id, "Resolved") };
    const custom = await prisma.ticketStatus.create({ data: { name: `Vendor Wait ${RUN_ID}`, color: "#123456", departmentId: A.id, order: 20 } });
    const merged = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: A.id, systemKey: "MERGED" } }); // created with the department
    ids.statuses.push(custom.id);

    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role = Role.USER, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({ data: { email: `bvst-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, ...extra } });
      ids.users.push(u.id);
      return u;
    };
    const perm = async (key: string) => prisma.permission.findUniqueOrThrow({ where: { key } });
    const mkRole = async (key: string, scope: RoleScope, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `${key}_${RUN_ID}`, name: `${T} ${key}`, isBuiltIn: false, scope, isActive: true } });
      ids.roles.push({ id: r.id, key: r.key });
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await perm(k)).id } });
      return r;
    };
    const viewRole = await mkRole("BVST_VIEW", RoleScope.DEPARTMENT, ["ticket.view"]);
    const subShareGlobal = await mkRole("BVST_SUBSHARE", RoleScope.GLOBAL, ["ticket.view", "ticket.share.subdepartment"]);
    // Create-only: a GLOBAL custom role replaces the base role's grants, and the membership's role has no ticket.view either.
    const createOnlyGlobal = await mkRole("BVST_GCREATE", RoleScope.GLOBAL, ["ticket.create"]);
    const createOnlyDept = await mkRole("BVST_DCREATE", RoleScope.DEPARTMENT, ["ticket.create"]);

    const viewer = await mkUser("viewer");           // REQUESTER in A + B, member of Sub A
    const owner = await mkUser("owner");             // requester (owner) of the fixture tickets
    const customUser = await mkUser("custom");       // custom DEPARTMENT role, ticket.view only, in A
    const noMember = await mkUser("nomember");       // no memberships
    const agent = await mkUser("agent");             // AGENT_ASSIGNEE in A (full view, no global share perms)
    const manager = await mkUser("manager");         // DEPARTMENT_MANAGER in A
    const subShareUser = await mkUser("subshare", Role.USER, { customRoleId: subShareGlobal.id }); // global sub-share only
    const createOnly = await mkUser("createonly", Role.USER, { customRoleId: createOnlyGlobal.id });
    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const member = (userId: string, departmentId: string, role: DepartmentRole, extra: Record<string, unknown> = {}) =>
      membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isActive: true, ...extra } });
    await member(viewer.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(viewer.id, B.id, DepartmentRole.REQUESTER);
    await member(owner.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(owner.id, B.id, DepartmentRole.REQUESTER);
    await member(owner.id, C.id, DepartmentRole.REQUESTER);
    await member(customUser.id, A.id, DepartmentRole.VIEWER, { customRoleId: viewRole.id, isPrimary: true });
    await member(agent.id, A.id, DepartmentRole.AGENT_ASSIGNEE, { isPrimary: true });
    await member(manager.id, A.id, DepartmentRole.DEPARTMENT_MANAGER, { isPrimary: true });
    await member(subShareUser.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(admin.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(director.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(createOnly.id, A.id, DepartmentRole.VIEWER, { customRoleId: createOnlyDept.id, isPrimary: true });
    await grantSubDepartmentMembership(viewer.id, subA.id);

    const mkTicket = async (tag: string, departmentId: string, data: Record<string, unknown> = {}) => {
      const t = await prisma.ticket.create({ data: { title: `${T} ${tag}`, description: "fixture ticket body", requesterId: owner.id, departmentId, statusId: sA.open, ...data } });
      ids.tickets.push(t.id);
      return t;
    };
    const tOpen = await mkTicket("A open", A.id, { shareWithDepartment: true });
    const tClosed = await mkTicket("A closed", A.id, { shareWithDepartment: true, statusId: sA.closed, closedAt: new Date() });
    const tCancelled = await mkTicket("A cancelled", A.id, { shareWithDepartment: true, statusId: sA.cancelled });
    const tCustom = await mkTicket("A custom status", A.id, { shareWithDepartment: true, statusId: custom.id });
    const tMerged = await mkTicket("A merged child", A.id, { shareWithDepartment: true, statusId: merged.id, mergedIntoId: tOpen.id, mergedAt: new Date() });
    const tUnshared = await mkTicket("A unshared", A.id);
    const tSubOnly = await mkTicket("A sub only", A.id, { subDepartmentId: subA.id, shareWithSubDepartment: true });
    const tSubNone = await mkTicket("A sub flag false", A.id, { subDepartmentId: subA.id });
    const tNoSub = await mkTicket("A no subdepartment", A.id);
    const tRealtime = await mkTicket("A realtime", A.id);
    const tB = await mkTicket("B shared", B.id, { shareWithDepartment: true, statusId: await st(B.id, "Open") });
    const tC = await mkTicket("C shared", C.id, { shareWithDepartment: true, statusId: await st(C.id, "Open") });
    const baseShared = ["A open", "A closed", "A cancelled", "A custom status", "A merged child", "B shared"];

    // ── 1. Navigation ─────────────────────────────────────────────────────
    console.log("\n=== 1. Navigation ===\n");
    const adm = await login(browser, admin.email);
    await openShared(adm.page);
    const ticketNav = async (p: Page, scope = p.locator("aside nav").first()) => {
      if ((await scope.locator('a[href="/tickets/shared"]').count()) === 0) await scope.getByRole("button", { name: "Tickets", exact: true }).click();
      await scope.locator('a[href="/tickets/shared"]').waitFor({ timeout: 10000 });
      return (await scope.locator('a[href^="/tickets"]').allInnerTexts()).map((t) => t.trim()).filter(Boolean);
    };
    const adminOrder = await ticketNav(adm.page);
    check("1a. Tickets menu order (Administrator sees every item)",
      JSON.stringify(adminOrder) === JSON.stringify(["All Tickets", "Assigned to Me", "Created by Me", "Shared Tickets", "Create Ticket", "Pending Tickets", "Rejected Tickets", "Open Tickets", "Closed Tickets"]), adminOrder);
    const navShared = adm.page.locator('aside nav a[href="/tickets/shared"]');
    check("1b. Shared Tickets is the highlighted item on its page (and All Tickets is not)",
      ((await navShared.getAttribute("class")) ?? "").includes("bg-sidebar-primary") &&
      !(((await adm.page.locator('aside nav a[href="/tickets"]').first().getAttribute("class")) ?? "").includes("bg-sidebar-primary")));

    const vw = await login(browser, viewer.email);
    await openShared(vw.page);
    const viewerOrder = await ticketNav(vw.page);
    const iCreated = viewerOrder.indexOf("Created by Me");
    check("1c. REQUESTER-tier user (no ticket.view.all) sees Shared Tickets right after Created by Me",
      iCreated >= 0 && viewerOrder[iCreated + 1] === "Shared Tickets" && !viewerOrder.includes("All Tickets"), viewerOrder);

    const mob = await login(browser, viewer.email, { width: 390, height: 844 });
    await openShared(mob.page);
    await mob.page.getByRole("button", { name: "Open navigation menu" }).click();
    const drawer = mob.page.getByRole("dialog");
    await drawer.waitFor({ timeout: 10000 });
    await ticketNav(mob.page, drawer.locator("nav").first());
    const dLink = drawer.locator('a[href="/tickets/shared"]');
    check("1d. mobile drawer: Shared Tickets present and active", (await dLink.count()) === 1 && ((await dLink.getAttribute("class")) ?? "").includes("bg-sidebar-primary"));
    await mob.page.keyboard.press("Escape");
    await mob.ctx.close();

    const co = await login(browser, createOnly.email);
    await co.page.goto(`${BASE}/dashboard`, { waitUntil: "domcontentloaded" });
    await co.page.locator("aside nav").first().waitFor({ timeout: 30000 });
    const coNav = co.page.locator("aside nav").first();
    if ((await coNav.locator('a[href="/tickets/new"]').count()) === 0) await coNav.getByRole("button", { name: "Tickets", exact: true }).click();
    await coNav.locator('a[href="/tickets/new"]').waitFor({ timeout: 10000 });
    const coLinks = (await coNav.locator('a[href^="/tickets"]').allInnerTexts()).map((t) => t.trim());
    check("1e. create-only user (no ticket.view): Create Ticket shown, Shared Tickets NOT shown", coLinks.includes("Create Ticket") && !coLinks.includes("Shared Tickets"), coLinks);
    await co.page.goto(`${BASE}/tickets/shared`, { waitUntil: "domcontentloaded" });
    await co.page.getByText("No access to tickets").waitFor({ timeout: 30000 }).catch(() => undefined);
    check("1f. ...and opening /tickets/shared directly is refused (same check as the menu)",
      (await co.page.getByText("No access to tickets").isVisible()) && (await co.page.locator("table tbody tr").count()) === 0);
    await co.ctx.close();

    // ── 2. List ───────────────────────────────────────────────────────────
    console.log("\n=== 2. REQUESTER-tier list ===\n");
    const viewerRows = await rowTitles(vw.page);
    check("2a. exactly the department-shared tickets of A and B (any status)", sameSet(viewerRows, baseShared), viewerRows);
    check("2b. excludes unshared, sub-department-only and other-department tickets",
      !viewerRows.includes("A unshared") && !viewerRows.includes("A sub only") && !viewerRows.includes("C shared"));
    const headers = (await vw.page.locator("table thead th").allInnerTexts()).map((h) => h.trim());
    check("2c. Requester and Department columns are shown", headers.some((h) => /^Requester/.test(h)) && headers.some((h) => /^Department/.test(h)), headers);
    check("2d. subtitle", await vw.page.getByText("Tickets shared with your departments", { exact: true }).isVisible());

    // ── 3. Detail access ──────────────────────────────────────────────────
    console.log("\n=== 3. Detail access ===\n");
    await vw.page.locator("table tbody tr", { hasText: `${T} A closed` }).first().locator("a").first().click();
    await vw.page.waitForURL((u) => u.pathname === `/tickets/${tClosed.id}`, { timeout: 30000 }).catch(() => undefined);
    check("3a. clicking a shared Closed ticket opens its detail page", new URL(vw.page.url()).pathname === `/tickets/${tClosed.id}`, vw.page.url());
    let allOpen = true;
    for (const t of [tOpen, tCancelled, tCustom, tMerged, tB]) {
      await vw.page.goto(`${BASE}/tickets/${t.id}`, { waitUntil: "domcontentloaded" });
      await vw.page.getByText(t.title).first().waitFor({ timeout: 30000 }).catch(() => undefined);
      if (new URL(vw.page.url()).pathname !== `/tickets/${t.id}` || !(await vw.page.getByText(t.title).first().isVisible().catch(() => false))) allOpen = false;
    }
    check("3b. every listed ticket (Open, Cancelled, custom, Merged, other department) opens", allOpen);
    await vw.page.goto(`${BASE}/tickets/${tC.id}`, { waitUntil: "domcontentloaded" });
    await vw.page.waitForURL((u) => u.pathname !== `/tickets/${tC.id}`, { timeout: 30000 }).catch(() => undefined);
    check("3c. a shared ticket of a department the user is not in still does not open", new URL(vw.page.url()).pathname !== `/tickets/${tC.id}`);

    // ── 4. Header Department selector ─────────────────────────────────────
    console.log("\n=== 4. Independence from the header Department ===\n");
    const setActive = async (p: Page, departmentId: string) => (await p.request.post(`${BASE}/api/workspace/active`, { data: { departmentId } })).status();
    const sA1 = await setActive(vw.page, A.id);
    await openShared(vw.page);
    const withA = await rowTitles(vw.page);
    const sB1 = await setActive(vw.page, B.id);
    await openShared(vw.page);
    const withB = await rowTitles(vw.page);
    check("4a. same list with header Department A and with B", sA1 < 300 && sB1 < 300 && sameSet(withA, baseShared) && sameSet(withB, baseShared), { sA1, sB1, withA, withB });

    // ── 5. Custom role, empty states ──────────────────────────────────────
    console.log("\n=== 5. Custom role and empty states ===\n");
    const cu = await login(browser, customUser.email);
    await openShared(cu.page);
    check("5a. custom DEPARTMENT role (ticket.view only) sees A's shared tickets", sameSet(await rowTitles(cu.page), baseShared.filter((n) => n !== "B shared")));
    const nm = await login(browser, noMember.email);
    await openShared(nm.page);
    check("5b. user without memberships: 'No tickets have been shared with your departments yet.'",
      await nm.page.getByText("No tickets have been shared with your departments yet.").isVisible());
    await openShared(vw.page, `?search=${encodeURIComponent("zz-no-such-ticket")}`);
    check("5c. filters with no match: 'No shared tickets match your filters.' (not the nothing-shared message)",
      (await vw.page.getByText("No shared tickets match your filters.").isVisible()) && !(await vw.page.getByText("No tickets have been shared with your departments yet.").isVisible()));

    // ── 6. Filters, sort, pagination, manipulated URLs ────────────────────
    console.log("\n=== 6. Filters / sort / pagination / URL ===\n");
    await openShared(vw.page, `?statusId=${sA.closed}`);
    check("6a. Status filter (Closed) narrows within scope", sameSet(await rowTitles(vw.page), ["A closed"]));
    await openShared(vw.page, `?departmentId=${B.id}`);
    check("6b. Department filter B -> only B's shared ticket", sameSet(await rowTitles(vw.page), ["B shared"]));
    await openShared(vw.page, `?departmentId=${C.id}`);
    check("6c. manipulated ?departmentId=C (not a member) -> nothing from C, empty state",
      (await rowTitles(vw.page)).length === 0 && (await vw.page.getByText("No shared tickets match your filters.").isVisible()));
    await openShared(vw.page, `?search=${encodeURIComponent("cancelled")}`);
    check("6d. search narrows within scope", sameSet(await rowTitles(vw.page), ["A cancelled"]));
    await openShared(vw.page, `?sortBy=createdAt&sortOrder=asc`);
    const asc = await vw.page.locator("table tbody tr").allInnerTexts();
    await openShared(vw.page, `?sortBy=createdAt&sortOrder=desc`);
    const desc = await vw.page.locator("table tbody tr").allInnerTexts();
    check("6e. sort by Created asc/desc reverses the order", asc.length === desc.length && asc.length > 1 && JSON.stringify(asc) === JSON.stringify([...desc].reverse()));
    // Department filter (under "More filters"): only eligible departments; selecting one narrows via the URL.
    await openShared(vw.page);
    const deptTrigger = vw.page.getByRole("combobox").filter({ hasText: "Any department" });
    if ((await deptTrigger.count()) === 0) await vw.page.getByRole("button", { name: /More filters/ }).click();
    await deptTrigger.first().click();
    const deptOptions = (await vw.page.getByRole("option").allInnerTexts()).map((o) => o.trim());
    check("6f. Department filter options = eligible departments only (A, B — not C)",
      deptOptions.includes(`${T} A`) && deptOptions.includes(`${T} B`) && !deptOptions.includes(`${T} C`), deptOptions);
    await vw.page.getByRole("option", { name: `${T} B`, exact: true }).click();
    await vw.page.waitForURL((u) => u.searchParams.get("departmentId") === B.id, { timeout: 15000 }).catch(() => undefined);
    await settle(vw.page);
    check("6f. selecting Department B in the UI writes ?departmentId and narrows the list", sameSet(await rowTitles(vw.page), ["B shared"]), vw.page.url());
    // Pagination: 22 more shared tickets in A -> 28 in scope, page size 20.
    for (let i = 0; i < 22; i++) await mkTicket(`A bulk ${String(i).padStart(2, "0")}`, A.id, { shareWithDepartment: true });
    await openShared(vw.page);
    const p1 = (await rowTitles(vw.page)).length;
    await openShared(vw.page, "?page=2");
    const p2 = (await rowTitles(vw.page)).length;
    check("6g. pagination: 28 shared tickets -> 20 on page 1, 8 on page 2", p1 === 20 && p2 === 8, { p1, p2 });
    await openShared(vw.page, "?page=9");
    check("6h. out-of-range page redirects to the last page", new URL(vw.page.url()).searchParams.get("page") === "2", vw.page.url());
    await openShared(vw.page, `?statusId=${sA.closed}&departmentId=${A.id}`);
    await vw.page.getByRole("button", { name: "Reset", exact: true }).click();
    await vw.page.waitForURL((u) => !u.search.includes("statusId"), { timeout: 15000 }).catch(() => undefined);
    await settle(vw.page);
    check("6i. Reset clears the filters (back to the full shared list)", !vw.page.url().includes("statusId") && (await rowTitles(vw.page)).length === 20, vw.page.url());

    // ── 6b. Inactive statuses in the Status filter ────────────────────────
    console.log("\n=== 6b. Inactive statuses ===\n");
    // A's custom status goes inactive while a shared ticket still uses it; C gets an inactive status used by C's shared ticket.
    await prisma.ticketStatus.update({ where: { id: custom.id }, data: { isActive: false } });
    const cInactive = await prisma.ticketStatus.create({ data: { name: `C Retired ${RUN_ID}`, color: "#654321", departmentId: C.id, order: 30 } });
    await prisma.ticket.update({ where: { id: tC.id }, data: { statusId: cInactive.id } });
    await prisma.ticketStatus.update({ where: { id: cInactive.id }, data: { isActive: false } });
    const statusOptions = async (p: Page) => {
      const trigger = p.getByRole("combobox").filter({ hasText: /All statuses|Status/ }).first();
      await trigger.click();
      const opts = (await p.getByRole("option").allInnerTexts()).map((o) => o.trim());
      await p.keyboard.press("Escape");
      return opts;
    };
    await openShared(vw.page);
    const sharedStatusOpts = await statusOptions(vw.page);
    check("6j. inactive status still used by an in-scope shared ticket is offered, marked '(inactive)'", sharedStatusOpts.includes(`Vendor Wait ${RUN_ID} (inactive)`), sharedStatusOpts);
    check("6k. an inactive status of a Department outside the scope is NOT offered", !sharedStatusOpts.some((o) => o.includes(`C Retired ${RUN_ID}`)));
    const trig = vw.page.getByRole("combobox").filter({ hasText: /All statuses|Status/ }).first();
    await trig.click();
    await vw.page.getByRole("option", { name: `Vendor Wait ${RUN_ID} (inactive)` }).click();
    await vw.page.waitForURL((u) => u.searchParams.get("statusId") === custom.id, { timeout: 15000 }).catch(() => undefined);
    await settle(vw.page);
    check("6l. filtering by the inactive status shows exactly the ticket that uses it", sameSet(await rowTitles(vw.page), ["A custom status"]), vw.page.url());
    await vw.page.goto(`${BASE}/tickets/created-by-me`, { waitUntil: "domcontentloaded" });
    await vw.page.getByRole("heading", { name: "Created by Me" }).waitFor({ timeout: 30000 });
    const otherListOpts = await statusOptions(vw.page);
    check("6m. other Ticket lists are unchanged (Created by Me offers no inactive status)", !otherListOpts.some((o) => o.includes("(inactive)") || o.includes(`Vendor Wait ${RUN_ID}`)), otherListOpts);
    check("6n. status definitions were not reactivated by the page", !(await prisma.ticketStatus.findUniqueOrThrow({ where: { id: custom.id } })).isActive);

    // ── 7. Live refresh ───────────────────────────────────────────────────
    console.log("\n=== 7. Live refresh ===\n");
    const ow = await login(browser, owner.email);
    await openShared(vw.page, `?search=${encodeURIComponent("realtime")}`);
    check("7a. not shared yet -> not listed", (await rowTitles(vw.page)).length === 0);
    const urlBefore = vw.page.url();
    const on = await ow.page.request.patch(`${BASE}/api/tickets/${tRealtime.id}`, { data: { shareWithDepartment: true } });
    const appeared = await vw.page.locator("table tbody tr", { hasText: `${T} A realtime` }).waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
    check("7b. owner shares it -> appears in the open Shared Tickets page without reload", on.status() === 200 && appeared && vw.page.url() === urlBefore, on.status());
    const off = await ow.page.request.patch(`${BASE}/api/tickets/${tRealtime.id}`, { data: { shareWithDepartment: false } });
    const gone = await vw.page.locator("table tbody tr", { hasText: `${T} A realtime` }).waitFor({ state: "detached", timeout: 30000 }).then(() => true).catch(() => false);
    check("7c. owner unshares it -> disappears without reload", off.status() === 200 && gone);

    // ── 8. Hidden sub-department checkbox ─────────────────────────────────
    console.log("\n=== 8. 'Share with my sub-department' hidden for every role ===\n");
    const roleUsers: [string, typeof owner, boolean][] = [
      ["ticket owner (requester)", owner, true],
      ["Administrator", admin, true],
      ["Director", director, false],
      // ticket.share.* is checked against the GLOBAL role (unchanged behaviour), so a Department Manager membership alone shows no share checkbox on someone else's ticket.
      ["Department Manager", manager, false],
      ["Agent", agent, false],
      ["REQUESTER-tier viewer", viewer, false],
      ["custom DEPARTMENT role", customUser, false],
      ["custom GLOBAL role with ticket.share.subdepartment only", subShareUser, false],
    ];
    const hiddenText = /Share with my sub-department|Select a subdepartment before sharing with it/i;
    // A ticket every role here can open (department-shared) that has a Sub-Department and the hidden flag set.
    const tRoles = await mkTicket("A roles check", A.id, { subDepartmentId: subA.id, shareWithDepartment: true, shareWithSubDepartment: true });
    for (const [label, u, expectDeptCheckbox] of roleUsers) {
      const s = u.id === viewer.id ? vw : u.id === admin.id ? adm : u.id === owner.id ? ow : u.id === customUser.id ? cu : await login(browser, u.email);
      await s.page.goto(`${BASE}/tickets/${tRoles.id}`, { waitUntil: "domcontentloaded" });
      await s.page.getByText(tRoles.title).first().waitFor({ timeout: 30000 });
      await settle(s.page);
      const body = await s.page.locator("main").innerText();
      const deptBox = await s.page.getByText("Share with my department", { exact: true }).count();
      check(`8. ${label}: no sub-department checkbox / helper text; department checkbox ${expectDeptCheckbox ? "shown" : "not shown"}`,
        !hiddenText.test(body) && (deptBox > 0) === expectDeptCheckbox, { deptBox });
      if (![viewer.id, admin.id, owner.id, customUser.id].includes(u.id)) await s.ctx.close();
    }
    await ow.page.goto(`${BASE}/tickets/new`, { waitUntil: "domcontentloaded" });
    await ow.page.getByText("Share with my department", { exact: true }).waitFor({ timeout: 60000 }).catch(() => undefined);
    const newBody = await ow.page.locator("main").innerText();
    check("8. Create Ticket: department checkbox shown, sub-department checkbox and helper hidden",
      newBody.includes("Share with my department") && !hiddenText.test(newBody));
    await ow.page.goto(`${BASE}/tickets/${tUnshared.id}`, { waitUntil: "domcontentloaded" });
    const deptCb = ow.page.getByRole("checkbox", { name: "Share with my department" });
    await deptCb.waitFor({ timeout: 30000 });
    const [shareResp] = await Promise.all([
      ow.page.waitForResponse((r) => r.url().includes(`/api/tickets/${tUnshared.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      deptCb.click(), // controlled checkbox: it ticks only after the PATCH succeeds, so click (not check) and wait for the save
    ]);
    await ow.page.waitForFunction(() => (document.querySelector('input[type="checkbox"]:checked') !== null), undefined, { timeout: 15000 }).catch(() => undefined);
    await settle(ow.page);
    const afterShare = await prisma.ticket.findUniqueOrThrow({ where: { id: tUnshared.id } });
    check("8. 'Share with my department' still works (PATCH 200, flag saved, sub flag untouched)",
      shareResp.status() === 200 && (await deptCb.isChecked()) && afterShare.shareWithDepartment === true && afterShare.shareWithSubDepartment === false);

    // ── 9. API: hidden flag still fully functional ────────────────────────
    console.log("\n=== 9. shareWithSubDepartment API ===\n");
    const flag = async (id: string) => (await prisma.ticket.findUniqueOrThrow({ where: { id } })).shareWithSubDepartment;
    check("9a. existing true / false values unchanged after all the page views above",
      (await flag(tSubOnly.id)) === true && (await flag(tRoles.id)) === true && (await flag(tSubNone.id)) === false);
    const titleTrue = await ow.page.request.patch(`${BASE}/api/tickets/${tSubOnly.id}`, { data: { title: `${T} A sub only (renamed)` } });
    const titleFalse = await ow.page.request.patch(`${BASE}/api/tickets/${tSubNone.id}`, { data: { title: `${T} A sub flag false (renamed)` } });
    check("9b. editing an unrelated field leaves the hidden flag as it was (true stays true, false stays false)",
      titleTrue.status() === 200 && titleFalse.status() === 200 && (await flag(tSubOnly.id)) === true && (await flag(tSubNone.id)) === false, [titleTrue.status(), titleFalse.status()]);
    const ownerSet = await ow.page.request.patch(`${BASE}/api/tickets/${tSubNone.id}`, { data: { shareWithSubDepartment: true } });
    check("9c. authorized caller (ticket owner) can still set shareWithSubDepartment via the API", ownerSet.status() === 200 && (await flag(tSubNone.id)) === true, ownerSet.status());
    const adminUnset = await adm.page.request.patch(`${BASE}/api/tickets/${tSubNone.id}`, { data: { shareWithSubDepartment: false } });
    check("9d. authorized caller (Administrator) can still clear it via the API", adminUnset.status() === 200 && (await flag(tSubNone.id)) === false, adminUnset.status());
    const ag = await login(browser, agent.email);
    const agentTry = await ag.page.request.patch(`${BASE}/api/tickets/${tSubNone.id}`, { data: { shareWithSubDepartment: true } });
    const viewerTry = await vw.page.request.patch(`${BASE}/api/tickets/${tSubNone.id}`, { data: { shareWithSubDepartment: true } });
    check("9e. unauthorized callers are still rejected (agent without the share permission, REQUESTER-tier viewer)",
      agentTry.status() === 403 && viewerTry.status() === 403 && (await flag(tSubNone.id)) === false, [agentTry.status(), viewerTry.status()]);
    await ag.ctx.close();
    const noSubTry = await ow.page.request.patch(`${BASE}/api/tickets/${tNoSub.id}`, { data: { shareWithSubDepartment: true } });
    check("9f. existing validation still applies (no Sub-Department -> 400)", noSubTry.status() === 400 && (await flag(tNoSub.id)) === false, noSubTry.status());
    check("9g. existing Sub-Department sharing still grants the sub-department member access",
      await (async () => { await vw.page.goto(`${BASE}/tickets/${tSubOnly.id}`, { waitUntil: "domcontentloaded" }); return new URL(vw.page.url()).pathname === `/tickets/${tSubOnly.id}`; })());
    const clear = await adm.page.request.patch(`${BASE}/api/tickets/${tSubOnly.id}/department`, { data: { departmentId: A.id, subDepartmentId: null } });
    const cleared = await prisma.ticket.findUniqueOrThrow({ where: { id: tSubOnly.id } });
    check("9h. existing rule still clears the flag when the Sub-Department is removed", clear.status() === 200 && cleared.subDepartmentId === null && cleared.shareWithSubDepartment === false, clear.status());

    // ── 10. Responsive ────────────────────────────────────────────────────
    console.log("\n=== 10. Responsive ===\n");
    for (const width of [390, 768, 1440]) {
      await vw.page.setViewportSize({ width, height: 900 });
      await openShared(vw.page);
      const overflow = await vw.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`10. ${width}px: no horizontal page overflow`, overflow <= 1, overflow);
    }
  } finally {
    await browser.close();
    // Merged children first (a merge can't be undone; the parent is onDelete: Restrict).
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.warn("cleanup merged", e.message));
    const allTickets = await prisma.ticket.findMany({ where: { OR: [{ id: { in: ids.tickets } }, { title: { startsWith: T } }] }, select: { id: true } });
    const tIds = allTickets.map((t) => t.id);
    await prisma.ticketHistory.deleteMany({ where: { ticketId: { in: tIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: tIds } } }).catch((e) => console.warn("cleanup tickets", e.message));
    await prisma.subDepartmentMembership.deleteMany({ where: { subDepartmentId: { in: ids.subDepts } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.warn("cleanup memberships", e.message));
    await prisma.subDepartment.deleteMany({ where: { id: { in: ids.subDepts } } }).catch((e) => console.warn("cleanup subdepts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const r of ids.roles) {
      await prisma.rolePermission.deleteMany({ where: { roleKey: r.key } }).catch(() => {});
      await prisma.customRole.delete({ where: { id: r.id } }).catch((e) => console.warn("cleanup role", e.message));
    }
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"] as const) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch((e: Error) => console.warn(`cleanup ${t}`, e.message));
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.warn("cleanup depts", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("crashed:", e); process.exit(1); });
