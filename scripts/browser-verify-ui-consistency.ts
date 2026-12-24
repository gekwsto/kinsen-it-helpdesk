/**
 * Global UI consistency in a real browser (READ-ONLY — nothing is saved):
 *  - Project Setup (from an approved Project Request) and the Project edit
 *    page: Members are searchable (the reported bug — Owners had search,
 *    Members did not), case-insensitive, selected Members listed first,
 *    a selection hidden by the search stays visible as a removable chip,
 *    empty state for no match;
 *  - shared Radix Select: search box focused on open, filtering, the
 *    selected option first on reopen, keyboard (type → Enter) selection,
 *    "No options match"; ordinal Priority select keeps High/Medium/Low;
 *  - shared DateInput: displays dd/MM/yyyy, normalizes d/M/yyyy on blur,
 *    the underlying value stays ISO yyyy-MM-dd, invalid 31/02 is flagged;
 *  - rendered dates on detail pages use dd/MM/yyyy (no "dd MMM yyyy");
 *  - mobile viewport: a select's search box is usable;
 *  - large lists (> 200 options, the rendering cap): search reaches an
 *    option far beyond row 200 and it can be selected; an EXISTING
 *    selection beyond row 200 is listed first on the edit page, survives a
 *    search that hides it (chip) and is still persisted after Save.
 * Fixture: one temporary Department with three members and one APPROVED
 * Project Request (local dev DB only), deleted in `finally`.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-ui-consistency.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Browser, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const hydrationErrors: string[] = [];

async function login(browser: Browser, viewport = { width: 1440, height: 1000 }): Promise<Page> {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on("console", (m) => { if (m.type() === "error" && /hydrat|didn't match|did not match/i.test(m.text())) hydrationErrors.push(`${page.url()} :: ${m.text().slice(0, 600)}`); });
  page.on("pageerror", (e) => { if (/hydrat/i.test(e.message)) hydrationErrors.push(`${page.url()} :: ${e.message.slice(0, 600)}`); });
  await page.goto(`${BASE_URL}/login`);
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", browserTestEmail());
  await page.fill("#credentials-password", browserTestPassword());
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}

const DMY = /\b\d{2}\/\d{2}\/\d{4}\b/;
const OLD_DMY = /\b\d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}\b/;

async function verifyMembers(page: Page, where: string) {
  const list = page.getByTestId("project-members");
  await list.waitFor({ timeout: 120000 });
  const search = list.getByRole("textbox");
  check(`[${where}] Members has a search box`, (await search.count()) === 1);
  const options = list.getByTestId("project-members-option");
  await options.first().waitFor({ timeout: 30000 }).catch(() => {}); // eligible users load asynchronously
  const total = await options.count();
  if (total < 2) { check(`[${where}] at least two eligible Members to exercise ordering`, false, { total, text: (await list.innerText()).slice(0, 300) }); return; }
  // Select the LAST option → it must move to the top (selected first).
  const lastLabel = (await options.nth(total - 1).innerText()).trim();
  const wasSelected = (await options.nth(total - 1).getAttribute("data-selected")) === "true";
  if (!wasSelected) await options.nth(total - 1).locator("input[type=checkbox]").check();
  // Selected group first (original relative order inside the group), then the available ones.
  const flags = await options.evaluateAll((els) => els.map((e) => e.getAttribute("data-selected") === "true"));
  const texts = (await options.allInnerTexts()).map((t) => t.trim());
  const nSel = flags.filter(Boolean).length;
  check(`[${where}] Selecting the last Member moves it into the selected group at the top`, flags.slice(0, nSel).every(Boolean) && flags.slice(nSel).every((f) => !f) && texts.slice(0, nSel).includes(lastLabel), { nSel, texts: texts.slice(0, nSel + 1), lastLabel });
  check(`[${where}] "Selected (n)" group heading is shown`, await list.getByText(/^Selected \(\d+\)$/).isVisible());
  // Case-insensitive search on another Member.
  const otherLabel = (await options.nth(1).innerText()).trim().split(/\s+/)[0];
  await search.fill(otherLabel.toUpperCase());
  const hits = await options.allInnerTexts();
  check(`[${where}] Search "${otherLabel.toUpperCase()}" is case-insensitive`, hits.length >= 1 && hits.every((t) => t.toLowerCase().includes(otherLabel.toLowerCase())), hits.slice(0, 5));
  // A search that hides the selection keeps it as a removable chip.
  await search.fill("zz-no-such-member-zz");
  check(`[${where}] No match → empty state message`, await list.getByText('No members match "zz-no-such-member-zz".').isVisible());
  const chips = list.getByTestId("project-members-chip");
  check(`[${where}] Selection hidden by the search stays visible as a chip`, (await chips.count()) >= 1 && (await chips.allInnerTexts()).some((t) => t.includes(lastLabel.split("\n")[0])));
  check(`[${where}] Chip has an accessible Remove button`, (await chips.first().getByRole("button", { name: /^Remove / }).count()) === 1);
  await search.fill("");
  check(`[${where}] Clearing the search restores every option`, (await options.count()) === total);
  if (!wasSelected) await options.first().locator("input[type=checkbox]").uncheck(); // leave the form as it was
}

async function main() {
  const RUN = Date.now();
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: browserTestEmail() }, select: { id: true } });
  const ids = { users: [] as string[], depts: [] as string[], requests: [] as string[], projects: [] as string[] };
  const dept = await createDepartment({ name: `BVUIC Dept ${RUN}`, slug: `bvuic-dept-${RUN}` });
  ids.depts.push(dept.id);
  const hash = await bcrypt.hash(`Bvuic-${RUN}-Pw!`, 10);
  for (const tag of ["alpha", "bravo", "charlie"]) {
    const u = await prisma.user.create({ data: { email: `bvuic-${tag}-${RUN}@kinsen.gr`, name: `BVUIC ${tag} ${RUN}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    ids.users.push(u.id);
    await membershipFixture.create({ data: { userId: u.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  }
  // Sorts after every real user ("name asc"), i.e. far beyond row 200 of the system-wide lists.
  const farName = `ZZZ BVUIC far ${RUN}`;
  const far = await prisma.user.create({ data: { email: `bvuic-far-${RUN}@kinsen.gr`, name: farName, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  ids.users.push(far.id);
  const largeProject = await fixtureCreateProject(prisma, { data: { title: `BVUIC Large ${RUN}`, departmentId: dept.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, responsiblePeople: { connect: [{ id: far.id }] } } });
  await attachOwnDepartmentWorkspaces({ projectIds: [largeProject.id] });
  ids.projects.push(largeProject.id);
  const request = await prisma.projectRequest.create({ data: { title: `BVUIC Request ${RUN}`, departmentId: dept.id, requesterId: ids.users[0], approverId: admin.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" }, select: { id: true } });
  ids.requests.push(request.id);
  const project = await prisma.project.findFirst({ where: { members: { some: {} } }, select: { id: true }, orderBy: { createdAt: "desc" } });
  const anyRequest = await prisma.projectRequest.findFirst({ select: { id: true }, orderBy: { createdAt: "desc" } });
  const browser = await chromium.launch();
  try {
    const page = await login(browser);

    {
      console.log("\n=== Project Setup (from an approved Project Request) ===\n");
      await page.goto(`${BASE_URL}/projects/new?projectRequestId=${request.id}`);
      // Members are the eligible users of the implementing Department(s) — pick ours in "Implemented by" first.
      await page.locator('[data-testid="project-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
      await page.locator("#project-implemented-by").click();
      await page.getByTestId("workspace-option").filter({ hasText: dept.name }).first().click();
      await page.keyboard.press("Escape");
      await verifyMembers(page, "Project Setup");

      console.log("\n=== Shared Select: search, selected first, keyboard ===\n");
      const trigger = page.locator("#expense-type");
      if ((await trigger.count()) === 1) {
        await trigger.click();
        const listbox = page.getByRole("listbox");
        await listbox.waitFor();
        const searchBox = page.locator("[data-select-search] input");
        await page.waitForFunction(() => document.activeElement?.closest("[data-select-search]") !== null, null, { timeout: 5000 }).catch(() => {});
        check("Search box is shown and focused when the select opens", (await searchBox.isVisible()) && (await searchBox.evaluate((el) => el === document.activeElement)));
        await page.getByRole("option").first().waitFor({ timeout: 30000 }).catch(() => {});
        const opts = await page.getByRole("option").allInnerTexts();
        if (opts.length >= 2) {
          const target = opts[opts.length - 1].trim();
          await page.getByRole("option", { name: target, exact: true }).click();
          check("Selected option shown in the trigger", (await trigger.innerText()).includes(target));
          await trigger.click();
          await listbox.waitFor();
          const reopened = await page.getByRole("option").allInnerTexts();
          check("On reopen the selected option is listed first, the rest keep their order", reopened[0].trim() === target && reopened.slice(1).map((t) => t.trim()).join("|") === opts.slice(0, -1).map((t) => t.trim()).join("|"), reopened);
          const other = opts[0].trim();
          await searchBox.fill(other.slice(0, 4).toLowerCase());
          const filtered = (await page.getByRole("option").allInnerTexts()).map((t) => t.trim());
          check(`Typing "${other.slice(0, 4).toLowerCase()}" filters case-insensitively (selected option stays listed)`, filtered.includes(other) && filtered.includes(target) && filtered.length <= opts.length, filtered);
          await searchBox.press("Enter");
          await page.waitForTimeout(200);
          check("Enter in the search box selects the first matching (unselected) option", (await trigger.innerText()).includes(filtered.find((t) => t !== target) ?? other));
          await trigger.click();
          await searchBox.fill("zz-nothing-zz");
          check('No match → "No options match" message', await page.getByText('No options match "zz-nothing-zz".').isVisible());
          await page.keyboard.press("Escape");
          await listbox.waitFor({ state: "detached" });
        } else {
          await page.keyboard.press("Escape");
          console.log(`  (Expense Type has ${opts.length} option(s) in this DB — ordering checks skipped)`);
        }
      } else console.log("  (no Expense Type select on this setup page — skipped)");

      console.log("\n=== Shared DateInput (dd/MM/yyyy display, ISO value) ===\n");
      const start = page.locator("#expected-start");
      if ((await start.count()) === 1) {
        check('Placeholder is "dd/mm/yyyy"', (await start.getAttribute("placeholder")) === "dd/mm/yyyy");
        const native = start.locator("xpath=following-sibling::input[@type='date']");
        await start.fill("5/3/2026");
        await start.press("Tab");
        check("d/M/yyyy is normalized to 05/03/2026 on blur", (await start.inputValue()) === "05/03/2026", await start.inputValue());
        check("Underlying value stays ISO 2026-03-05 (no time zone shift)", (await native.inputValue()) === "2026-03-05", await native.inputValue());
        await start.fill("31/02/2026");
        await start.press("Tab");
        check("An impossible date (31/02/2026) is flagged aria-invalid and not emitted", (await start.getAttribute("aria-invalid")) === "true" && (await native.inputValue()) === "2026-03-05");
        await start.fill("");
        await start.press("Tab");
        check("Clearing the field clears the value", (await native.inputValue()) === "" && (await start.getAttribute("aria-invalid")) !== "true");
        check("Calendar button is accessible", (await page.getByRole("button", { name: "Open calendar" }).count()) >= 1);
      }
    }

    if (project) {
      console.log("\n=== Project edit page ===\n");
      await page.goto(`${BASE_URL}/projects/${project.id}/edit`);
      const members = page.getByTestId("project-members");
      await members.waitFor({ timeout: 120000 });
      check("[Project edit] an existing Member is listed first (data-selected)", (await members.getByTestId("project-members-option").first().getAttribute("data-selected")) === "true");
      await verifyMembers(page, "Project edit");
      console.log("\n=== Ordinal select: selected first, remaining options keep the business order ===\n");
      const BUSINESS = ["High", "Medium", "Low"];
      const prio = page.getByRole("combobox").filter({ hasText: /^(High|Medium|Low)$/ }).first();
      const current = (await prio.innerText()).trim();
      await prio.click();
      let prioOpts = (await page.getByRole("option").allInnerTexts()).map((t) => t.trim());
      check(`Priority (current "${current}") lists the selected option first, then the rest in High → Medium → Low order`, prioOpts.join(",") === [current, ...BUSINESS.filter((b) => b !== current)].join(","), prioOpts);
      await page.getByRole("option", { name: "Low", exact: true }).click();
      await prio.click();
      prioOpts = (await page.getByRole("option").allInnerTexts()).map((t) => t.trim());
      check("After choosing Low: Low, High, Medium (presentation only — values/ranking untouched)", prioOpts.join(",") === "Low,High,Medium", prioOpts);
      await page.keyboard.press("Escape");

      console.log("\n=== Rendered dates ===\n");
      await page.goto(`${BASE_URL}/projects/${project.id}`);
      await page.locator("main").waitFor();
      await page.waitForLoadState("networkidle").catch(() => {});
      const txt = await page.locator("main").innerText();
      check("Project detail renders dd/MM/yyyy dates and no 'dd MMM yyyy'", DMY.test(txt) && !OLD_DMY.test(txt), txt.match(OLD_DMY)?.[0]);
    }
    console.log("\n=== Large lists (> 200 options; 200-row rendering cap) ===\n");
    {
      await page.goto(`${BASE_URL}/projects/new?projectRequestId=${request.id}`);
      const owners = page.getByTestId("project-owners");
      await owners.waitFor({ timeout: 120000 });
      const ownerOptions = owners.getByTestId("project-owners-option");
      await ownerOptions.first().waitFor({ timeout: 30000 });
      const all = (await page.evaluate(async () => (await (await fetch("/api/users")).json()) as { id: string; name: string | null }[])) ?? [];
      const farIndex = all.findIndex((u) => u.id === far.id);
      check(`Fixture: the authorized Owner list has > 200 options (${all.length}) and the target sits beyond row 200 (index ${farIndex})`, all.length > 200 && farIndex >= 200);
      const rendered = await ownerOptions.count();
      check(`Initial render is capped (${rendered} rows ≤ 200) with a "refine the search" hint`, rendered <= 200 && (await owners.getByText(/more — refine the search/).isVisible()));
      check("...the far option is not rendered before searching", (await ownerOptions.filter({ hasText: farName }).count()) === 0);
      const ownerSearch = owners.getByRole("textbox");
      await ownerSearch.fill(farName.toLowerCase());
      check("Search covers the WHOLE authorized list: the option beyond row 200 is found (case-insensitive)", (await ownerOptions.filter({ hasText: farName }).count()) === 1);
      await ownerOptions.filter({ hasText: farName }).locator("input[type=checkbox]").check();
      await ownerSearch.fill("");
      check("After clearing the search the newly selected far option is listed first (selected group), still within the cap", (await ownerOptions.first().innerText()).includes(farName) && (await ownerOptions.first().getAttribute("data-selected")) === "true" && (await ownerOptions.count()) <= 201);
      await ownerSearch.fill("zz-no-owner-zz");
      check("A search that hides it keeps the far selection as a removable chip", (await owners.getByTestId("project-owners-chip").filter({ hasText: farName }).count()) === 1);
      await ownerSearch.fill("");

      await page.goto(`${BASE_URL}/projects/${largeProject.id}/edit`);
      const rp = page.getByTestId("project-responsible-people");
      await rp.waitFor({ timeout: 120000 });
      const rpOptions = rp.getByTestId("project-responsible-people-option");
      await rpOptions.first().waitFor({ timeout: 30000 });
      check("Edit page: the EXISTING selection beyond row 200 is listed first and checked", (await rpOptions.first().innerText()).includes(farName) && (await rpOptions.first().locator("input[type=checkbox]").isChecked()));
      check("...while the unselected rows stay capped", (await rpOptions.count()) <= 200 && (await rp.getByText(/more — refine the search/).isVisible()));
      await rp.getByRole("textbox").fill("zz-no-person-zz");
      check("...a search that hides it keeps it as a chip (never dropped)", (await rp.getByTestId("project-responsible-people-chip").filter({ hasText: farName }).count()) === 1);
      const [saveRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/projects/${largeProject.id}`) && r.request().method() === "PATCH", { timeout: 60000 }),
        page.getByRole("button", { name: /save changes/i }).click(),
      ]);
      const persisted = (await prisma.project.findUniqueOrThrow({ where: { id: largeProject.id }, select: { responsiblePeople: { select: { id: true } } } })).responsiblePeople.map((r) => r.id);
      check("Saving while the search hides it keeps the existing selection beyond row 200 persisted", saveRes.ok() && persisted.includes(far.id), { status: saveRes.status(), persisted });
    }

    if (anyRequest) {
      await page.goto(`${BASE_URL}/project-requests/${anyRequest.id}`);
      await page.locator("main").waitFor();
      await page.waitForLoadState("networkidle").catch(() => {});
      const txt = await page.locator("main").innerText();
      check("Project Request detail renders dd/MM/yyyy dates and no 'dd MMM yyyy' / 12-hour times", DMY.test(txt) && !OLD_DMY.test(txt) && !/\b\d{1,2}:\d{2}\s?(AM|PM)\b/i.test(txt), txt.match(OLD_DMY)?.[0]);
    }
    await page.goto(`${BASE_URL}/tickets`);
    await page.locator("main").waitFor();
    await page.waitForLoadState("networkidle").catch(() => {});
    const tTxt = await page.locator("main").innerText();
    check("Tickets list has no 'dd MMM yyyy' dates", !OLD_DMY.test(tTxt), tTxt.match(OLD_DMY)?.[0]);

    if (project) {
      console.log("\n=== Mobile viewport ===\n");
      const mobile = await login(browser, { width: 390, height: 844 });
      await mobile.goto(`${BASE_URL}/projects/${project.id}/edit`);
      await mobile.getByTestId("project-members").waitFor({ timeout: 120000 });
      const prio = mobile.getByRole("combobox").filter({ hasText: /^(High|Medium|Low)$/ }).first();
      await prio.scrollIntoViewIfNeeded();
      await prio.click();
      const sb = mobile.locator("[data-select-search] input");
      const box = await sb.boundingBox();
      check("Mobile: select search box visible inside the 390px viewport", !!box && box.x >= 0 && box.x + box.width <= 390 + 1, box);
      await mobile.keyboard.press("Escape");
      const mSearch = mobile.getByTestId("project-members").getByRole("textbox");
      const mBox = await mSearch.boundingBox();
      check("Mobile: Members search box fits the viewport", !!mBox && mBox.x >= 0 && mBox.x + mBox.width <= 390 + 1, mBox);
      await mobile.context().close();
    }
    check("No hydration errors on any visited page (DateInput / Select / SearchableCheckList are SSR-stable)", hydrationErrors.length === 0, hydrationErrors);
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["depts", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e: any) { console.warn(`cleanup ${l} failed: ${String(e.message).split("\n")[0]}`); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
