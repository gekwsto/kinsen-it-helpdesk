/**
 * Real browser verification (Playwright, against a running dev server) of:
 *   A. the redesigned department selection panel (search, company filter,
 *      grouping, same-named departments in different companies, empty
 *      state, keyboard selection, Continue, desktop/mobile, light/dark);
 *   B. the New Ticket destination list under "Create Tickets to Own
 *      Department" (own departments filtered, no unauthorized preselection);
 *   C. All Tickets multi-select + merge modal (explicit parent selection,
 *      incompatible-department guard) and the resulting merge;
 *   D. the merged child banner, the parent's "Merged Tickets" section and
 *      the read-only child UI — for an operator and for a child requester
 *      who cannot access the parent.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-merge-and-department-selector.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/merge-and-department-selector/ — scripts/browser-artifacts.ts).
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page, type ConsoleMessage } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("merge-and-department-selector");
const RUN = Date.now();
const T = `BVMG${RUN}`;
const PASSWORD = "BvMerge!2345";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
}

async function login(browser: Browser, email: string, opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number } } = {}) {
  const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 900 }, colorScheme: opts.colorScheme ?? "light" });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  return { context, page };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { users: [] as string[], depts: [] as string[], roles: [] as string[], tickets: [] as string[], companies: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    // ── Fixtures ──────────────────────────────────────────────────────────
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (key: string) => {
      const u = await prisma.user.create({ data: { email: `bvmg-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const alpha = await prisma.company.create({ data: { name: `${T} Alpha Co`, normalizedName: `${T.toLowerCase()} alpha co` } });
    const beta = await prisma.company.create({ data: { name: `${T} Beta Co`, normalizedName: `${T.toLowerCase()} beta co` } });
    ids.companies.push(alpha.id, beta.id);
    const mkDept = async (name: string, slug: string, companyId: string) => {
      const d = await createDepartment({ name, slug: `${slug}-${RUN}` });
      ids.depts.push(d.id);
      await prisma.department.update({ where: { id: d.id }, data: { companyId } });
      return d;
    };
    const supA = await mkDept(`${T} Support`, "bvmg-sup-a", alpha.id);
    const supB = await mkDept(`${T} Support`, "bvmg-sup-b", beta.id);
    const fin = await mkDept(`${T} Finance`, "bvmg-fin", alpha.id);
    const log = await mkDept(`${T} Logistics`, "bvmg-log", beta.id);
    const ops = await mkDept(`${T} Operations`, "bvmg-ops", alpha.id);

    const mergeRole = await prisma.customRole.create({ data: { key: `BVMG_MERGE_${RUN}`, name: `${T} merge`, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roles.push(mergeRole.id);
    for (const k of ["ticket.view", "ticket.view.all", "ticket.create", "ticket.reply", "ticket.changeStatus", "ticket.merge"]) {
      const p = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
      await prisma.rolePermission.create({ data: { roleKey: mergeRole.key, permissionId: p.id } });
    }
    const op = await mkUser("operator");
    for (const d of [supA, supB, fin, log, ops]) {
      const mergeCapable = d.id === ops.id || d.id === fin.id;
      // VIEWER + custom role for the merge-capable departments (as the
      // integration suite does): canViewTicket treats a REQUESTER enum
      // membership as own-only regardless of its custom role.
      await membershipFixture.create({ data: { userId: op.id, departmentId: d.id, role: mergeCapable ? DepartmentRole.VIEWER : DepartmentRole.REQUESTER, customRoleId: mergeCapable ? mergeRole.id : null, source: MembershipSource.MANUAL, isActive: true, isPrimary: false } });
    }
    const r1 = await mkUser("req1");
    const r2 = await mkUser("req2");
    const open = async (deptId: string) => prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: deptId, name: "Open", systemKey: null } });
    const openOps = await open(ops.id);
    const openFin = await open(fin.id);
    const mkTicket = async (title: string, requesterId: string, departmentId: string, statusId: string) => {
      const t = await prisma.ticket.create({ data: { title: `${T} ${title}`, description: `${T} ${title} description`, requesterId, departmentId, statusId } });
      ids.tickets.push(t.id);
      return t;
    };
    const P = await mkTicket("Parent printer outage", r1.id, ops.id, openOps.id);
    const C1 = await mkTicket("Child printer offline", r2.id, ops.id, openOps.id);
    const C2 = await mkTicket("Child printer jam", r1.id, ops.id, openOps.id);
    const X = await mkTicket("Finance unrelated", r1.id, fin.id, openFin.id);

    // ══════════ A. Department selection panel ══════════
    console.log("\n=== A. Department selection panel ===\n");
    const { context: ctx, page } = await login(browser, op.email);
    capture(page, errors);
    await page.goto(`${BASE_URL}/tickets/new`);
    const panel = page.getByTestId("department-selection-panel");
    await panel.waitFor({ timeout: 60000 });
    await page.waitForFunction(() => !document.querySelector('[data-testid="department-listbox"][aria-busy="true"]'), undefined, { timeout: 20000 });
    check("A1. Multi-department user without an active workspace sees the selection panel", await panel.isVisible());
    const options = page.locator('[data-testid="department-listbox"] [role="option"]');
    check("A2. All 5 accessible departments listed", (await options.count()) === 5, String(await options.count()));
    check("A3. Count line reads '5 of 5 departments'", (await page.getByTestId("department-count").innerText()).trim() === "5 of 5 departments");
    const groupHeaders = await page.locator('[data-testid="department-listbox"] [role="group"] > div:first-child').allInnerTexts();
    check("A4. Grouped by company (Alpha, then Beta)", groupHeaders.length === 2 && groupHeaders[0].toUpperCase().includes("ALPHA") && groupHeaders[1].toUpperCase().includes("BETA"), JSON.stringify(groupHeaders));
    const alphaNames = await page.locator('[data-testid="department-listbox"] [role="group"]').first().locator('[role="option"] span.font-medium').allInnerTexts();
    check("A5. Alphabetical within the company group", JSON.stringify(alphaNames) === JSON.stringify([`${T} Finance`, `${T} Operations`, `${T} Support`]), JSON.stringify(alphaNames));
    const sameName = page.locator('[role="option"]', { hasText: `${T} Support` });
    check("A6. Same-named departments in different companies both shown, each with its company", (await sameName.count()) === 2 && (await sameName.nth(0).innerText()).includes("Alpha Co") && (await sameName.nth(1).innerText()).includes("Beta Co"));
    const cont = page.getByTestId("department-continue");
    check("A7. Continue disabled until a department is selected", await cont.isDisabled());
    await page.screenshot({ path: path.join(SHOTS, "A-panel-desktop-light.png"), fullPage: true , caret: "initial" });

    const search = page.getByTestId("department-search");
    await search.fill("logist");
    check("A8. Search by department name", (await options.count()) === 1 && (await options.first().innerText()).includes("Logistics"));
    await search.fill("beta co");
    check("A9. Search by company name", (await options.count()) === 2);
    await search.fill(`zz-no-match-${RUN}`);
    check("A10. Empty state shown for no matches", await page.getByTestId("department-empty").isVisible());
    await page.screenshot({ path: path.join(SHOTS, "A-panel-empty.png") , caret: "initial" });
    await page.getByRole("button", { name: "Clear search and filter" }).click();
    check("A11. 'Clear search and filter' restores the full list", (await options.count()) === 5);

    await page.getByTestId("company-filter").click();
    await page.getByRole("option", { name: `${T} Beta Co` }).click();
    check("A12. Company filter narrows to that company's departments", (await options.count()) === 2 && (await page.getByTestId("department-count").innerText()).startsWith("2 of 5"));
    await page.getByTestId("company-filter").click();
    await page.getByRole("option", { name: "All Companies" }).click();
    check("A13. 'All Companies' restores everything", (await options.count()) === 5);

    // Keyboard: search → ArrowDown into listbox → ArrowDown → Space selects.
    await search.fill("");
    await search.focus();
    await page.keyboard.press("ArrowDown");
    const listbox = page.getByTestId("department-listbox");
    check("A14. ArrowDown from search moves focus into the listbox with an active option", (await listbox.evaluate((el) => el === document.activeElement)) && !!(await listbox.getAttribute("aria-activedescendant")));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press(" ");
    const selectedOpt = page.locator('[role="option"][aria-selected="true"]');
    check("A15. Space selects the active option (aria-selected)", (await selectedOpt.count()) === 1);
    check("A16. Continue enabled after selection; summary names the department", (await cont.isEnabled()) && (await page.getByTestId("department-selected-summary").innerText()).includes(T));
    await page.keyboard.press("End");
    await page.keyboard.press("Home");
    check("A17. Home/End move the active option", (await listbox.getAttribute("aria-activedescendant"))?.endsWith((await options.first().getAttribute("data-department-id"))!) === true);

    // Select Operations explicitly (by id) for the next steps.
    await page.locator(`[role="option"][data-department-id="${ops.id}"]`).click();
    check("A18. Selection is by id (the clicked department is the selected one)", (await page.locator(`[role="option"][data-department-id="${ops.id}"]`).getAttribute("aria-selected")) === "true");

    // Dark + mobile renderings (separate contexts, same user).
    for (const [label, opts] of [["dark-desktop", { colorScheme: "dark" as const }], ["light-mobile", { viewport: { width: 390, height: 844 } }], ["dark-mobile", { colorScheme: "dark" as const, viewport: { width: 390, height: 844 } }]] as const) {
      const v = await login(browser, op.email, opts);
      capture(v.page, errors);
      await v.page.goto(`${BASE_URL}/tickets/new`);
      await v.page.getByTestId("department-selection-panel").waitFor({ timeout: 60000 });
      await v.page.waitForFunction(() => !document.querySelector('[data-testid="department-listbox"][aria-busy="true"]'), undefined, { timeout: 20000 });
      const box = await v.page.getByTestId("department-selection-panel").boundingBox();
      const vw = v.page.viewportSize()!.width;
      const isDark = await v.page.evaluate(() => document.documentElement.classList.contains("dark"));
      check(`A19. ${label}: panel fits the viewport width${label.includes("dark") ? " and dark theme applied" : ""}`, !!box && box.width <= vw && box.x >= 0 && (!label.includes("dark") || isDark), JSON.stringify({ box, vw, isDark }));
      await v.page.screenshot({ path: path.join(SHOTS, `A-panel-${label}.png`), fullPage: true, caret: "initial" });
      await v.context.close();
    }

    await Promise.all([page.waitForResponse((r) => r.url().includes("/api/") && r.request().method() !== "GET", { timeout: 20000 }).catch(() => null), cont.click()]);

    // ══════════ B. New Ticket destination filtering ══════════
    console.log("\n=== B. New Ticket destination list (own departments excluded) ===\n");
    const destTrigger = page.getByTestId("ticket-destination-department");
    await destTrigger.waitFor({ timeout: 60000 });
    check("B1. Continue switched the workspace and the New Ticket form rendered", await destTrigger.isVisible());
    check("B2. Own active workspace (Operations) is NOT preselected as destination", (await destTrigger.innerText()).includes("Select department"), await destTrigger.innerText());
    await destTrigger.click();
    const destOptions = await page.locator('[role="option"]').allInnerTexts();
    const ownLeaked = destOptions.filter((t) => t.includes(T));
    check("B3. None of the user's 5 own departments is offered", ownLeaked.length === 0, JSON.stringify(ownLeaked));
    check("B4. Other organisation departments are still offered", destOptions.length > 0);
    await page.keyboard.press("Escape");
    await page.screenshot({ path: path.join(SHOTS, "B-new-ticket.png"), fullPage: true , caret: "initial" });

    // ══════════ C. All Tickets selection + merge modal ══════════
    console.log("\n=== C. All Tickets multi-select and merge ===\n");
    await page.goto(`${BASE_URL}/tickets?search=${encodeURIComponent(T)}&status=all`);
    await page.getByTestId(`ticket-select-${P.ticketNumber}`).waitFor({ timeout: 60000 });
    check("C1. Row checkboxes rendered for mergeable tickets", (await page.getByTestId(`ticket-select-${C1.ticketNumber}`).count()) === 1);
    // A plain member's ticket list is always one workspace; mixed-department
    // selection is only reachable for ADMIN/DIRECTOR in "All Departments" —
    // checked read-only with the existing local admin test account (nothing
    // is submitted from this context).
    {
      const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const ap = await adminCtx.newPage();
      capture(ap, errors);
      await ap.goto(`${BASE_URL}/login`);
      await ap.fill("#credentials-email", browserTestEmail());
      await ap.fill("#credentials-password", browserTestPassword());
      await Promise.all([ap.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), ap.click('button:has-text("Sign in as Admin")')]);
      await adminCtx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
      await ap.goto(`${BASE_URL}/tickets?search=${encodeURIComponent(T)}`);
      await ap.getByTestId(`ticket-select-${X.ticketNumber}`).waitFor({ timeout: 60000 });
      await ap.getByTestId(`ticket-select-${P.ticketNumber}`).check();
      await ap.getByTestId(`ticket-select-${X.ticketNumber}`).check();
      check("C2. Mixed departments (Admin, All Departments): incompatibility notice + Merge disabled", (await ap.getByTestId("ticket-selection-incompatible").isVisible()) && (await ap.getByTestId("merge-tickets-button").isDisabled()));
      await ap.screenshot({ path: path.join(SHOTS, "C-mixed-departments.png") , caret: "initial" });
      await adminCtx.close();
    }
    await page.getByTestId(`ticket-select-${P.ticketNumber}`).check();
    check("C3. One ticket selected: Merge disabled", await page.getByTestId("merge-tickets-button").isDisabled());
    await page.getByTestId(`ticket-select-${C1.ticketNumber}`).check();
    await page.getByTestId(`ticket-select-${C2.ticketNumber}`).check();
    check("C4. Three same-department tickets: count shown, Merge enabled", (await page.getByTestId("ticket-selection-count").innerText()).includes("3") && (await page.getByTestId("merge-tickets-button").isEnabled()));
    await page.getByTestId("merge-tickets-button").click();
    const dialog = page.getByTestId("merge-dialog");
    await dialog.waitFor();
    check("C5. Merge modal opens with no parent preselected (Confirm disabled)", await page.getByTestId("merge-confirm").isDisabled());
    check("C6. Modal explains irreversibility", /cannot be undone/i.test(await dialog.innerText()));
    await page.getByTestId(`merge-option-${P.ticketNumber}`).click();
    check("C7. Choosing a parent enables Confirm", await page.getByTestId("merge-confirm").isEnabled());
    await page.screenshot({ path: path.join(SHOTS, "C-merge-dialog.png") , caret: "initial" });
    const [mergeRes] = await Promise.all([page.waitForResponse((r) => r.url().includes("/api/tickets/merge"), { timeout: 30000 }), page.getByTestId("merge-confirm").click()]);
    const mergeBody = await mergeRes.text().catch(() => "");
    check("C7b. Merge API responded 200", mergeRes.status() === 200, `${mergeRes.status()} ${mergeBody.slice(0, 300)}`);
    await page.waitForFunction(() => !document.querySelector('[data-testid="merge-dialog"]'), undefined, { timeout: 15000 }).catch(() => {});
    const merged = await prisma.ticket.findMany({ where: { id: { in: [C1.id, C2.id] } }, select: { mergedIntoId: true } });
    check("C8. Merge persisted (both children point at the chosen parent)", merged.every((m) => m.mergedIntoId === P.id));
    check("C9. Success toast shown", (await page.locator("[data-sonner-toast]").count()) > 0);

    // ══════════ D. Detail pages ══════════
    console.log("\n=== D. Child banner, Merged Tickets section, read-only child ===\n");
    await page.goto(`${BASE_URL}/tickets/${P.id}`);
    await page.getByTestId("merged-tickets-section").waitFor({ timeout: 60000 });
    check("D1. Parent shows 'Merged Tickets' with count 2", (await page.getByTestId("merged-tickets-count").innerText()).includes("2"));
    check("D2. Parent remains writable (reply box present)", (await page.locator("textarea").count()) > 0);
    await page.screenshot({ path: path.join(SHOTS, "D-parent.png"), fullPage: true , caret: "initial" });
    await page.goto(`${BASE_URL}/tickets/${C1.id}`);
    await page.getByTestId("merged-child-banner").waitFor({ timeout: 60000 });
    check("D3. Child shows the merged banner with a parent link for an operator who can access it", (await page.getByTestId("merged-parent-link").count()) === 1);
    check("D4. Child banner shows the parent's live status", (await page.getByTestId("merged-parent-status").innerText()).trim().length > 0);
    check("D5. Child is read-only for the operator (no reply box)", (await page.locator("textarea").count()) === 0);
    check("D6. Child thread shows the public system comment", (await page.locator("body").innerText()).includes("This ticket has been merged into ticket"));
    await page.screenshot({ path: path.join(SHOTS, "D-child-operator.png"), fullPage: true , caret: "initial" });
    await ctx.close();

    const { context: rctx, page: rp } = await login(browser, r2.email, { colorScheme: "dark" });
    capture(rp, errors);
    await rp.goto(`${BASE_URL}/tickets/${C1.id}`);
    await rp.getByTestId("merged-child-banner").waitFor({ timeout: 60000 });
    check("D7. Child requester without parent access: parent number shown, NO link", (await rp.getByTestId("merged-parent-link").count()) === 0 && (await rp.getByTestId("merged-parent-ref").count()) === 1);
    check("D8. Child requester: parent subject never shown", !(await rp.locator("body").innerText()).includes("Parent printer outage"));
    check("D9. Child requester: no reply box on the merged ticket", (await rp.locator("textarea").count()) === 0);
    await rp.screenshot({ path: path.join(SHOTS, "D-child-requester-dark.png"), fullPage: true , caret: "initial" });
    await rp.goto(`${BASE_URL}/tickets/${P.id}`);
    await rp.waitForLoadState("load");
    check("D10. Child requester cannot open the parent ticket", !(await rp.locator("body").innerText()).includes("Parent printer outage"));
    await rctx.close();

    const relevant = errors.filter((e) => !/Failed to load resource: the server responded with a status of (403|404)/.test(e) && !/Download the React DevTools/.test(e));
    check("E1. No unexpected console/page errors", relevant.length === 0, relevant.slice(0, 5).map((e) => e.slice(0, 2500)).join("\n ||| "));
  } finally {
    await browser.close().catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.emailNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.pushNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.error("cleanup children", e.message));
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.error("cleanup tickets", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.error("cleanup memberships", e.message));
    const roleKeys = (await prisma.customRole.findMany({ where: { id: { in: ids.roles } }, select: { key: true } })).map((r) => r.key);
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } }).catch(() => {});
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.company.deleteMany({ where: { id: { in: ids.companies } } }).catch((e) => console.error("cleanup companies", e.message));
    await prisma.session?.deleteMany?.({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.company.count({ where: { id: { in: ids.companies } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
