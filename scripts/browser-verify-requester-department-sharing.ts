/**
 * Browser: "Share with my department" shares with the REQUESTER's Department.
 *
 *  1. Two Commercial Finance users create tickets addressed to IT through the
 *     Create Ticket form with sharing on; the form says who will see it.
 *  2. Each finds the other's ticket in Shared Tickets and can open it, read-only
 *     (no sharing toggle for a colleague).
 *  3. An HR user cannot find or open it; the IT agent (destination) can.
 *  4. The requester turns sharing off on the ticket page → the colleague loses it.
 *  5. A user in two Departments with no primary one must pick the Department
 *     (form refuses to submit without it); the pick is persisted. The ticket page
 *     toggle asks the same question before saving.
 *  6. Mobile width: the form with the picker has no horizontal page overflow.
 *
 * Synthetic BVRDS-tagged fixtures on the local safety-config server; removed in finally.
 */
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVRDS ${RUN_ID}`;
const PASSWORD = `Rd-${RUN_ID}-Pw!`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 60000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60000 }), page.click('button:has-text("Sign in as Admin")')]);
  return { ctx, page };
}

async function openNewTicket(page: Page, title: string, destination: string) {
  await page.goto(`${BASE}/tickets/new`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("ticket-destination-department").waitFor({ timeout: 60000 });
  await page.getByTestId("ticket-destination-department").click();
  await page.getByRole("option", { name: new RegExp(destination) }).first().click();
  await page.fill("#title", title);
  await page.fill("#description", "Created by the requester-department sharing browser test.");
}
const shareBox = (page: Page) => page.locator("label", { hasText: "Share with my department" }).locator('input[type="checkbox"]');

async function sharedTitles(page: Page): Promise<string> {
  await page.goto(`${BASE}/tickets/shared`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Shared Tickets", exact: true }).waitFor({ timeout: 60000 });
  await page.waitForTimeout(500);
  return page.locator("main").innerText();
}
async function canOpen(page: Page, id: string, title: string) {
  await page.goto(`${BASE}/tickets/${id}`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => undefined);
  return (await page.getByText(title, { exact: false }).count()) > 0;
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[] };
  const browser = await chromium.launch();
  try {
    const mkDept = async (tag: string) => {
      const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvrds-${tag.toLowerCase().replace(/[^a-z]/g, "")}-${RUN_ID}` });
      ids.depts.push(d.id);
      return d;
    };
    const CF = await mkDept("Commercial Finance");
    const IT = await mkDept("IT");
    const HR = await mkDept("HR");
    const OPS = await mkDept("Operations");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvrds-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, role: DepartmentRole, extra: Record<string, unknown> = {}) =>
      membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isActive: true, isPrimary: false, ...extra } });
    const cf1 = await mkUser("cf1");
    const cf2 = await mkUser("cf2");
    const hr1 = await mkUser("hr1");
    const itAgent = await mkUser("itagent");
    const multi = await mkUser("multi");
    await member(cf1.id, CF.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(cf2.id, CF.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(hr1.id, HR.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(itAgent.id, IT.id, DepartmentRole.AGENT_ASSIGNEE, { isPrimary: true });
    await member(multi.id, CF.id, DepartmentRole.REQUESTER);
    await member(multi.id, OPS.id, DepartmentRole.REQUESTER);

    // ── 1. Two CF users create IT tickets with sharing on ────────────────
    console.log("\n=== 1. Create Ticket form ===");
    const created: Record<string, { id: string; title: string }> = {};
    for (const [tag, u] of [["cf1", cf1], ["cf2", cf2]] as const) {
      const { ctx, page } = await login(browser, u.email);
      const title = `${T} printer issue from ${tag}`;
      await openNewTicket(page, title, `${T} IT`);
      await shareBox(page).check();
      const fixed = await page.getByTestId("share-department-fixed").innerText().catch(() => "");
      check(`1a. ${tag}: form says the ticket will be visible to Commercial Finance`, fixed.includes(`${T} Commercial Finance`), fixed);
      await Promise.all([page.waitForURL((url) => /\/tickets\/[a-z0-9]{20,}/i.test(url.pathname), { timeout: 60000 }), page.locator('button[type="submit"]').last().click()]);
      const t = await prisma.ticket.findFirstOrThrow({ where: { title } });
      created[tag] = { id: t.id, title };
      check(`1b. ${tag}: saved addressed to IT, shared with Commercial Finance`, t.departmentId === IT.id && t.shareWithDepartment && t.sharedWithDepartmentId === CF.id);
      const current = await page.getByTestId("share-department-current").innerText().catch(() => "");
      check(`1c. ${tag}: ticket page shows who it is shared with`, current.includes(`${T} Commercial Finance`), current);
      await ctx.close();
    }

    // ── 2. They see each other's tickets ───────────────────────────────────
    console.log("\n=== 2. Colleague access ===");
    {
      const { ctx, page } = await login(browser, cf2.email);
      const txt = await sharedTitles(page);
      check("2a. cf2's Shared Tickets lists cf1's and cf2's IT tickets", txt.includes(created.cf1.title) && txt.includes(created.cf2.title));
      check("2b. cf2 can open cf1's ticket", await canOpen(page, created.cf1.id, created.cf1.title));
      check("2c. ...read-only: no sharing toggle for a colleague", (await shareBox(page).count()) === 0);
      await ctx.close();
      const c1 = await login(browser, cf1.email);
      check("2d. cf1's Shared Tickets lists cf2's ticket", (await sharedTitles(c1.page)).includes(created.cf2.title));
      await c1.ctx.close();
    }

    // ── 3. Other Department / destination agent ───────────────────────────
    console.log("\n=== 3. Unauthorized user and destination agent ===");
    {
      const h = await login(browser, hr1.email);
      check("3a. HR user's Shared Tickets does not list it", !(await sharedTitles(h.page)).includes(created.cf1.title));
      check("3b. HR user cannot open it by URL", !(await canOpen(h.page, created.cf1.id, created.cf1.title)));
      await h.ctx.close();
      const a = await login(browser, itAgent.email);
      check("3c. IT agent (destination) opens it as before", await canOpen(a.page, created.cf1.id, created.cf1.title));
      await a.ctx.close();
    }

    // ── 4. Revocation ──────────────────────────────────────────────────────
    console.log("\n=== 4. Turning sharing off ===");
    {
      const { ctx, page } = await login(browser, cf1.email);
      await canOpen(page, created.cf1.id, created.cf1.title);
      const box = shareBox(page);
      check("4a. requester sees the toggle checked", await box.isChecked());
      await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/tickets/${created.cf1.id}`) && r.request().method() === "PATCH"), box.click()]);
      const t = await prisma.ticket.findUniqueOrThrow({ where: { id: created.cf1.id } });
      check("4b. sharing flag and sharing Department cleared", !t.shareWithDepartment && t.sharedWithDepartmentId === null);
      await ctx.close();
      const c2 = await login(browser, cf2.email);
      check("4c. colleague's Shared Tickets no longer lists it", !(await sharedTitles(c2.page)).includes(created.cf1.title));
      check("4d. colleague can no longer open it", !(await canOpen(c2.page, created.cf1.id, created.cf1.title)));
      await c2.ctx.close();
      const a = await login(browser, itAgent.email);
      check("4e. IT agent still opens it", await canOpen(a.page, created.cf1.id, created.cf1.title));
      await a.ctx.close();
    }

    // ── 5. Several Departments, no primary ─────────────────────────────────
    console.log("\n=== 5. Explicit Department choice ===");
    {
      const { ctx, page } = await login(browser, multi.email);
      // Existing behaviour for a user with several Departments and no primary: pick a
      // header workspace before creating tickets (unrelated to the sharing Department).
      const ws = await page.request.post(`${BASE}/api/workspace/active`, { data: { departmentId: CF.id } });
      check("5-pre. workspace chosen (existing step for users without a primary Department)", ws.ok(), ws.status());
      const title = `${T} multi share`;
      await openNewTicket(page, title, `${T} IT`);
      await shareBox(page).check();
      const select = page.getByTestId("share-department-select");
      await select.waitFor();
      const opts = await select.locator("option").allInnerTexts();
      check("5a. picker offers exactly the user's own Departments", opts.some((o) => o.includes(`${T} Commercial Finance`)) && opts.some((o) => o.includes(`${T} Operations`)) && !opts.some((o) => o.includes(`${T} IT`)), opts);
      await page.locator('button[type="submit"]').last().click();
      await page.getByTestId("share-department-error").waitFor({ timeout: 10000 }).catch(() => undefined);
      check("5b. submitting without a choice is refused with a message; nothing created", (await page.getByTestId("share-department-error").count()) === 1 && (await prisma.ticket.count({ where: { title } })) === 0);
      await select.selectOption({ label: `${T} Operations` });
      await Promise.all([page.waitForURL((url) => /\/tickets\/[a-z0-9]{20,}/i.test(url.pathname), { timeout: 60000 }), page.locator('button[type="submit"]').last().click()]);
      const t = await prisma.ticket.findFirstOrThrow({ where: { title } });
      check("5c. chosen Department (Operations) persisted", t.sharedWithDepartmentId === OPS.id && t.departmentId === IT.id);

      // Ticket page toggle asks the same question before saving.
      const title2 = `${T} multi later`;
      await openNewTicket(page, title2, `${T} IT`);
      await Promise.all([page.waitForURL((url) => /\/tickets\/[a-z0-9]{20,}/i.test(url.pathname), { timeout: 60000 }), page.locator('button[type="submit"]').last().click()]);
      const t2 = await prisma.ticket.findFirstOrThrow({ where: { title: title2 } });
      await shareBox(page).click();
      const pick = page.getByTestId("share-department-select");
      await pick.waitFor();
      check("5d. ticket page: turning sharing on asks which Department first (nothing saved yet)", !(await prisma.ticket.findUniqueOrThrow({ where: { id: t2.id } })).shareWithDepartment);
      await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/tickets/${t2.id}`) && r.request().method() === "PATCH"), pick.selectOption({ label: `${T} Commercial Finance` })]);
      const t2b = await prisma.ticket.findUniqueOrThrow({ where: { id: t2.id } });
      check("5e. ...the pick is saved and shown", t2b.shareWithDepartment && t2b.sharedWithDepartmentId === CF.id && (await page.getByTestId("share-department-current").innerText()).includes(`${T} Commercial Finance`));
      await ctx.close();
    }

    // ── 6. Mobile ──────────────────────────────────────────────────────────
    console.log("\n=== 6. Mobile ===");
    {
      const { ctx, page } = await login(browser, multi.email, { width: 390, height: 844 });
      await page.request.post(`${BASE}/api/workspace/active`, { data: { departmentId: CF.id } });
      await openNewTicket(page, `${T} mobile`, `${T} IT`);
      await shareBox(page).check();
      await page.getByTestId("share-department-select").waitFor();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check("6a. no horizontal page overflow with the picker open (390 px)", overflow <= 1, overflow);
      await ctx.close();
    }
  } finally {
    await browser.close();
    const tIds = (await prisma.ticket.findMany({ where: { OR: [{ title: { startsWith: T } }, { requesterId: { in: ids.users } }] }, select: { id: true } })).map((t) => t.id);
    await prisma.ticketHistory.deleteMany({ where: { ticketId: { in: tIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: tIds } } }).catch((e) => console.warn("cleanup tickets", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.warn("cleanup memberships", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"] as const) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch((e: Error) => console.warn(`cleanup ${t}`, e.message));
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.warn("cleanup depts", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("crashed:", e); process.exit(1); });
