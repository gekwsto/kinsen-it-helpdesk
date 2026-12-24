/**
 * Shared DateInput (components/ui/date-input.tsx) — behaviour across the
 * browser engines available to Playwright on this machine. The same
 * scenario runs in every configuration:
 *   chromium (desktop)          — Chromium engine (Chrome / Edge family)
 *   chrome (desktop, channel)   — the installed Google Chrome
 *   webkit (desktop)            — WebKit engine (Safari family)
 *   webkit + iPhone 13          — mobile Safari emulation (touch, viewport, UA)
 *   chromium + Pixel 7          — mobile Chrome emulation (touch, viewport, UA)
 * Each configuration runs in a different browser time zone (UTC−11 … UTC+14)
 * to prove date-only semantics: the stored value is always the typed
 * calendar day at UTC midnight.
 *
 * Scenario (Project edit page, fixture Project; Project Setup for required):
 *  - displays dd/MM/yyyy from the stored date; placeholder dd/mm/yyyy;
 *  - keyboard entry (d/M/yyyy) normalizes on blur, value stays ISO;
 *  - native calendar selection (the hidden <input type="date"> the calendar
 *    button opens) updates the display — simulated by setting that input's
 *    value and firing input/change, because the OS picker UI itself is not
 *    automatable; the button's showPicker() call is exercised for errors;
 *  - an INVALID visible date (31/02/2026) while an old valid value exists
 *    cannot be submitted — via the Save button, via Enter in the field,
 *    and with native validation disabled (form.noValidate) — no PATCH is sent
 *    and the stored value is unchanged;
 *  - clearing an optional date saves NULL; a corrected valid date saves at
 *    exact UTC midnight;
 *  - required dates (Project Setup: Expected Start/Finish) still show the
 *    form's own "required" error and send nothing.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-date-input-compat.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, webkit, devices, type Browser, type BrowserContextOptions, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import bcrypt from "bcryptjs";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

type Config = { name: string; launch: () => Promise<Browser>; context: BrowserContextOptions };
const CONFIGS: Config[] = [
  { name: "chromium desktop", launch: () => chromium.launch(), context: { viewport: { width: 1440, height: 1000 }, timezoneId: "Pacific/Pago_Pago" } },
  { name: "Google Chrome desktop", launch: () => chromium.launch({ channel: "chrome" }), context: { viewport: { width: 1440, height: 1000 }, timezoneId: "Europe/Athens" } },
  { name: "webkit desktop", launch: () => webkit.launch(), context: { viewport: { width: 1440, height: 1000 }, timezoneId: "Pacific/Kiritimati" } },
  { name: "webkit iPhone 13", launch: () => webkit.launch(), context: { ...devices["iPhone 13"], timezoneId: "America/New_York" } },
  { name: "chromium Pixel 7", launch: () => chromium.launch(), context: { ...devices["Pixel 7"], timezoneId: "Asia/Tokyo" } },
];

const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const isoOf = (d: Date | null) => (d ? d.toISOString() : null);

async function login(browser: Browser, opts: BrowserContextOptions): Promise<Page> {
  const page = await (await browser.newContext(opts)).newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", browserTestEmail());
  await page.fill("#credentials-password", browserTestPassword());
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}

/** Collects mutating requests to `urlPart` while `fn` runs (plus a settle window). */
async function requestsDuring(page: Page, urlPart: string, method: string, fn: () => Promise<void>, settleMs = 1500): Promise<number> {
  let n = 0;
  const onReq = (r: { url(): string; method(): string }) => { if (r.url().includes(urlPart) && r.method() === method) n++; };
  page.on("request", onReq);
  try { await fn(); await page.waitForTimeout(settleMs); } finally { page.off("request", onReq); }
  return n;
}

async function setText(page: Page, selector: string, text: string) {
  const el = page.locator(selector);
  await el.click();
  await el.fill("");
  if (text) await page.keyboard.type(text);
}

async function main() {
  const RUN = Date.now();
  const admin = await prisma.user.findUniqueOrThrow({ where: { email: browserTestEmail() }, select: { id: true } });
  const ids = { users: [] as string[], depts: [] as string[], requests: [] as string[], projects: [] as string[] };
  const dept = await createDepartment({ name: `BVDIC Dept ${RUN}`, slug: `bvdic-dept-${RUN}` });
  ids.depts.push(dept.id);
  const hash = await bcrypt.hash(`Bvdic-${RUN}-Pw!`, 10);
  const requester = await prisma.user.create({ data: { email: `bvdic-req-${RUN}@kinsen.gr`, name: `BVDIC requester ${RUN}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  ids.users.push(requester.id);
  await membershipFixture.create({ data: { userId: requester.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const project = await fixtureCreateProject(prisma, { data: { title: `BVDIC Project ${RUN}`, departmentId: dept.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, startDate: D("2026-03-05"), endDate: D("2026-03-20") } });
  await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
  ids.projects.push(project.id);
  const request = await prisma.projectRequest.create({ data: { title: `BVDIC Request ${RUN}`, departmentId: dept.id, requesterId: requester.id, approverId: admin.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" }, select: { id: true } });
  ids.requests.push(request.id);
  const coverage: string[] = [];

  try {
    for (const cfg of CONFIGS) {
      console.log(`\n=== ${cfg.name} (time zone ${cfg.context.timezoneId}) ===\n`);
      let browser: Browser;
      try { browser = await cfg.launch(); } catch (e: any) { console.log(`  (skipped — ${cfg.name} not available: ${String(e.message).split("\n")[0]})`); coverage.push(`${cfg.name}: SKIPPED (not installed)`); continue; }
      const before = passed + failed;
      const failedBefore = failed;
      try {
        await prisma.project.update({ where: { id: project.id }, data: { startDate: D("2026-03-05"), endDate: D("2026-03-20") } });
        const page = await login(browser, cfg.context);
        const pageErrors: string[] = [];
        page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
        const tag = `[${cfg.name}]`;
        const editUrl = `${BASE_URL}/projects/${project.id}/edit`;
        await page.goto(editUrl);
        const start = page.locator("#startDate");
        await start.waitFor({ timeout: 120000 });
        await page.waitForFunction(() => (document.querySelector("#startDate") as HTMLInputElement | null)?.value === "05/03/2026", null, { timeout: 30000 }).catch(() => {});
        const startNative = start.locator("xpath=following-sibling::input[@type='date']");
        const end = page.locator("#endDate");
        const endNative = end.locator("xpath=following-sibling::input[@type='date']");

        check(`${tag} Stored 2026-03-05 displays as 05/03/2026; placeholder dd/mm/yyyy`, (await start.inputValue()) === "05/03/2026" && (await start.getAttribute("placeholder")) === "dd/mm/yyyy", await start.inputValue());
        check(`${tag} ...the internal value is ISO 2026-03-05`, (await startNative.inputValue()) === "2026-03-05");

        await setText(page, "#startDate", "7/3/2026");
        await start.press("Tab");
        check(`${tag} Keyboard entry 7/3/2026 → displays 07/03/2026, value 2026-03-07`, (await start.inputValue()) === "07/03/2026" && (await startNative.inputValue()) === "2026-03-07", [await start.inputValue(), await startNative.inputValue()]);

        // Native calendar: the calendar button calls showPicker() on the hidden native input.
        pageErrors.length = 0; // only errors raised by the calendar interaction itself
        await page.getByRole("button", { name: "Open calendar" }).nth(1).click().catch(() => {});
        await page.waitForTimeout(300);
        await page.keyboard.press("Escape").catch(() => {});
        await endNative.evaluate((el) => {
          const input = el as HTMLInputElement;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "2026-03-25");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        check(`${tag} Native calendar selection (2026-03-25) updates the display to 25/03/2026`, (await end.inputValue()) === "25/03/2026", await end.inputValue());
        check(`${tag} Calendar button (showPicker) raises no page error`, pageErrors.filter((m) => !/__nextjs_original-stack-frames/.test(m)).length === 0, pageErrors);

        // Invalid visible text while an old VALID value is held.
        await setText(page, "#startDate", "31/02/2026");
        const viaButton = await requestsDuring(page, `/api/projects/${project.id}`, "PATCH", async () => {
          await page.getByRole("button", { name: /save changes/i }).click();
        });
        const validationMessage = await start.evaluate((el) => (el as HTMLInputElement).validationMessage);
        check(`${tag} Invalid 31/02/2026 + Save → NOTHING submitted (no PATCH), still on the edit page`, viaButton === 0 && page.url().includes("/edit"), { viaButton, url: page.url() });
        check(`${tag} ...the field reports why (native validation message, aria-invalid)`, validationMessage.includes("dd/mm/yyyy") && (await start.getAttribute("aria-invalid")) === "true", validationMessage);
        const viaEnter = await requestsDuring(page, `/api/projects/${project.id}`, "PATCH", async () => {
          await start.press("Enter");
        });
        check(`${tag} ...Enter inside the field submits nothing either`, viaEnter === 0, viaEnter);
        const bypass = await requestsDuring(page, `/api/projects/${project.id}`, "PATCH", async () => {
          await page.evaluate(() => { const f = document.querySelector("#startDate")?.closest("form"); if (f) f.noValidate = true; });
          await page.getByRole("button", { name: /save changes/i }).click();
        });
        check(`${tag} ...and with native validation disabled (form.noValidate) the DateInput guard still blocks it`, bypass === 0 && page.url().includes("/edit"), bypass);
        let row = await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { startDate: true, endDate: true } });
        check(`${tag} ...the stored values are unchanged (old valid value NOT submitted)`, isoOf(row.startDate) === "2026-03-05T00:00:00.000Z" && isoOf(row.endDate) === "2026-03-20T00:00:00.000Z", row);

        // Out of the invalid state: a valid date + clearing the optional End Date.
        await setText(page, "#startDate", "08/03/2026");
        await setText(page, "#endDate", "");
        await start.press("Tab").catch(() => {});
        const [res] = await Promise.all([
          page.waitForResponse((r) => r.url().includes(`/api/projects/${project.id}`) && r.request().method() === "PATCH", { timeout: 60000 }),
          page.getByRole("button", { name: /save changes/i }).click(),
        ]);
        await page.waitForURL((u) => u.pathname === `/projects/${project.id}`, { timeout: 60000 }).catch(() => {});
        row = await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { startDate: true, endDate: true } });
        check(`${tag} Corrected date saves the typed calendar day at exact UTC midnight (browser zone ${cfg.context.timezoneId})`, res.ok() && isoOf(row.startDate) === "2026-03-08T00:00:00.000Z", { status: res.status(), start: isoOf(row.startDate) });
        check(`${tag} Clearing the optional End Date saves NULL`, row.endDate === null, isoOf(row.endDate));

        // Required dates keep their own validation (Project Setup from an approved request).
        await page.goto(`${BASE_URL}/projects/new?projectRequestId=${request.id}`);
        await page.locator('[data-testid="project-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
        await page.locator("#project-implemented-by").click();
        await page.getByTestId("workspace-option").filter({ hasText: dept.name }).first().click();
        await page.keyboard.press("Escape");
        const owners = page.getByTestId("project-owners");
        await owners.getByRole("textbox").fill(browserTestEmail());
        await owners.getByTestId("project-owners-option").first().locator("input[type=checkbox]").check();
        const setupUrl = `/api/project-requests/${request.id}/project`;
        const emptySubmit = await requestsDuring(page, setupUrl, "POST", async () => {
          await page.getByRole("button", { name: "Create Project" }).click();
        });
        check(`${tag} Required Expected dates empty → the form's own "required" error, nothing submitted`, emptySubmit === 0 && (await page.getByText("Expected Start and Finish dates are required.").first().isVisible()), emptySubmit);
        await setText(page, "#expected-start", "01/04/2026");
        await setText(page, "#expected-finish", "10/04/2026");
        await setText(page, "#expected-start", "30/02/2026"); // a valid value was held; now invalid text
        const invalidRequired = await requestsDuring(page, setupUrl, "POST", async () => {
          await page.getByRole("button", { name: "Create Project" }).click();
        });
        check(`${tag} Required date with invalid text (old valid value held) → nothing submitted`, invalidRequired === 0, invalidRequired);
        await page.context().close();
      } catch (e: any) {
        check(`[${cfg.name}] scenario completed without crashing`, false, String(e.message).split("\n")[0]);
      } finally {
        await browser.close();
      }
      const ran = passed + failed - before;
      coverage.push(`${cfg.name} (${cfg.context.timezoneId}): ${ran - (failed - failedBefore)}/${ran} checks passed`);
    }
  } finally {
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
  console.log("\nCoverage:\n  " + coverage.join("\n  "));
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
