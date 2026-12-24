/**
 * Browser verification — Admin → Working Days Calendar and holiday-aware
 * duration previews (ADMIN, synthetic 2031 holidays only; seeded holidays
 * are never modified):
 *
 *  1. Sidebar shows "Working Days Calendar"; the page opens on the current
 *     year (2026) with its 13 seeded holidays; weekend holidays carry a
 *     "Weekend" badge; the year filter switches to 2027 (13 entries, no
 *     transferred Labour Day).
 *  2. Add a 2031 holiday through the dialog; adding the same date again
 *     shows the duplicate message inline and creates nothing; edit its
 *     name; deactivate and reactivate (persisted, never deleted).
 *  3. New Activity preview: Thu 2026-12-24 → Mon 2026-12-28 previews 2
 *     working days (Christmas Day excluded, Sat 26 a weekend day); Mon
 *     2026-10-05 → Mon 2026-10-05 previews 1 (inclusive).
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-working-calendar.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const T = `BVWC ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;

async function main() {
  const seededBefore = JSON.stringify(await prisma.workingCalendarHoliday.findMany({ where: { date: { lt: new Date("2030-01-01") } }, orderBy: { date: "asc" }, select: { id: true, date: true, name: true, isActive: true, updatedAt: true } }));
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
    const page: Page = await ctx.newPage();
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", ADMIN_EMAIL);
    await page.fill("#credentials-password", ADMIN_PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);

    console.log("\n=== 1. Page, sidebar, year filter ===\n");
    await page.goto(`${BASE_URL}/admin/working-calendar`, { waitUntil: "load" });
    await page.getByRole("heading", { name: "Working Days Calendar" }).waitFor({ timeout: 60000 });
    check("Page renders without a crash", !CRASH.test(await page.content()));
    // Sidebar groups are collapsed by default (children removed from the DOM) — expand Administration first.
    await page.getByRole("button", { name: "Administration" }).first().click().catch(() => undefined);
    await page.locator('a[href="/admin/working-calendar"]').first().waitFor({ timeout: 10000 }).catch(() => undefined);
    check("Sidebar (Administration) has a 'Working Days Calendar' link", (await page.locator('a[href="/admin/working-calendar"]').filter({ hasText: "Working Days Calendar" }).count()) > 0);
    const rows = page.locator("tr[data-holiday-date]");
    await rows.first().waitFor();
    const dates2026 = await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-holiday-date")));
    check("Opens on 2026 with its 13 holidays", dates2026.length === 13 && dates2026.every((d) => d?.startsWith("2026-")), JSON.stringify(dates2026));
    check("Dates shown as dd/MM/yyyy (25/12/2026)", (await page.locator('tr[data-holiday-date="2026-12-25"]').innerText()).includes("25/12/2026"));
    check("Sat 2026-08-15 carries the Weekend badge; Fri 2026-12-25 does not", (await page.locator('tr[data-holiday-date="2026-08-15"]').innerText()).includes("Weekend") && !(await page.locator('tr[data-holiday-date="2026-12-25"]').innerText()).includes("Weekend"));
    await page.locator("#working-calendar-year").click();
    await page.getByRole("option", { name: "2027" }).click();
    await page.locator('tr[data-holiday-date="2027-01-01"]').waitFor({ timeout: 20000 });
    const dates2027 = await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-holiday-date")));
    check("Year filter 2027 → 13 holidays, no transferred Labour Day after 2027-05-03 in May", dates2027.length === 13 && !dates2027.some((d) => d! > "2027-05-03" && d! < "2027-06-01"), JSON.stringify(dates2027));

    console.log("\n=== 2. Add / duplicate / edit / deactivate / reactivate ===\n");
    await page.getByRole("button", { name: "Add Holiday" }).click();
    await page.fill("#holiday-date", "2031-03-04");
    await page.fill("#holiday-name", `${T} Holiday`);
    await page.getByRole("dialog").getByRole("button", { name: "Add Holiday" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 20000 });
    let row = await prisma.workingCalendarHoliday.findFirst({ where: { name: `${T} Holiday` } });
    check("Holiday added through the dialog (persisted 2031-03-04, active)", !!row && row.date.toISOString() === "2031-03-04T00:00:00.000Z" && row.isActive);
    await page.locator("#working-calendar-year").click();
    await page.getByRole("option", { name: "2031" }).click();
    await page.locator('tr[data-holiday-date="2031-03-04"]').waitFor({ timeout: 20000 });
    check("Year filter offers the new year and lists the new holiday", (await rows.count()) === 1);

    await page.getByRole("button", { name: "Add Holiday" }).click();
    await page.fill("#holiday-date", "2031-03-04");
    await page.fill("#holiday-name", `${T} Duplicate`);
    await page.getByRole("dialog").getByRole("button", { name: "Add Holiday" }).click();
    const alert = page.getByRole("dialog").getByRole("alert");
    await alert.waitFor({ timeout: 20000 });
    check("Same date again → inline duplicate message, nothing created", (await alert.innerText()).includes("already in the calendar") && (await prisma.workingCalendarHoliday.count({ where: { name: `${T} Duplicate` } })) === 0, await alert.innerText());
    await page.fill("#holiday-date", "2031-03-08");
    check("A weekend date shows the 'already a non-working day' hint", (await page.getByRole("dialog").innerText()).includes("already a non-working day"));
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

    await page.getByRole("button", { name: /^Edit .* 2031-03-04$/ }).click();
    await page.fill("#holiday-name", `${T} Renamed`);
    await page.getByRole("dialog").getByRole("button", { name: "Save Changes" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 20000 });
    row = await prisma.workingCalendarHoliday.findFirst({ where: { id: row!.id } });
    check("Edit name persisted", row?.name === `${T} Renamed`);

    await page.getByRole("button", { name: /^Deactivate .* 2031-03-04$/ }).click();
    await page.getByRole("button", { name: /^Reactivate .* 2031-03-04$/ }).waitFor({ timeout: 20000 });
    check("Deactivate → row shows Inactive; persisted isActive=false (row kept)", (await page.locator('tr[data-holiday-date="2031-03-04"]').innerText()).includes("Inactive") && (await prisma.workingCalendarHoliday.findUnique({ where: { id: row!.id } }))?.isActive === false);
    await page.getByRole("button", { name: /^Reactivate .* 2031-03-04$/ }).click();
    await page.getByRole("button", { name: /^Deactivate .* 2031-03-04$/ }).waitFor({ timeout: 20000 });
    check("Reactivate → active again", (await prisma.workingCalendarHoliday.findUnique({ where: { id: row!.id } }))?.isActive === true);

    console.log("\n=== 3. Holiday-aware, inclusive duration preview ===\n");
    await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await page.locator("#expected-start").waitFor({ timeout: 60000 });
    const days = page.locator("#expected-days");
    await page.fill("#expected-start", "2026-12-24");
    await page.fill("#expected-finish", "2026-12-28");
    await page.waitForFunction(() => (document.querySelector("#expected-days") as HTMLInputElement | null)?.value === "2", undefined, { timeout: 20000 }).catch(() => {});
    check("Thu 2026-12-24 → Mon 2026-12-28 previews 2 (Christmas excluded, Sat 26 weekend)", (await days.inputValue()) === "2", await days.inputValue());
    await page.fill("#expected-start", "2026-10-05");
    await page.fill("#expected-finish", "2026-10-05");
    await page.waitForFunction(() => (document.querySelector("#expected-days") as HTMLInputElement | null)?.value === "1", undefined, { timeout: 20000 }).catch(() => {});
    check("Mon 2026-10-05 → same day previews 1 (both days included)", (await days.inputValue()) === "1", await days.inputValue());
    check("No crash on New Activity", !CRASH.test(await page.content()));

    console.log("\n=== 4. A holiday change reaches the NEXT form opened (client-side navigation, no reload) ===\n");
    let calendarRequests = 0;
    page.on("request", (r) => { if (new URL(r.url()).pathname === "/api/working-calendar") calendarRequests++; });
    await page.goto(`${BASE_URL}/activities`, { waitUntil: "load" });
    const marker = await page.evaluate(() => ((window as any).__wcMarker = Math.random()));
    await page.locator('a[href="/activities/new"]').first().click();
    await page.locator("#expected-start").waitFor({ timeout: 60000 });
    check("(navigation really is client-side: same JS context)", (await page.evaluate(() => (window as any).__wcMarker)) === marker);
    await page.fill("#expected-start", "2031-03-03");
    await page.fill("#expected-finish", "2031-03-07");
    await page.waitForFunction(() => (document.querySelector("#expected-days") as HTMLInputElement | null)?.value === "4", undefined, { timeout: 20000 }).catch(() => {});
    check("Before: Mon 2031-03-03 → Fri 03-07 previews 4 (test holiday Tue 2031-03-04 active)", (await page.locator("#expected-days").inputValue()) === "4", await page.locator("#expected-days").inputValue());
    // Make the 2031 holiday inactive, then active, and verify each change in a NEW client-side mount.
    const h = await prisma.workingCalendarHoliday.findFirstOrThrow({ where: { name: { startsWith: T } } });
    await prisma.workingCalendarHoliday.update({ where: { id: h.id }, data: { isActive: false } });
    await page.goBack(); // back to /activities — client-side (popstate), same JS context
    await page.waitForURL((u) => u.pathname === "/activities", { timeout: 30000 });
    await page.locator('a[href="/activities/new"]').first().waitFor({ timeout: 30000 });
    const reqBefore = calendarRequests;
    await page.locator('a[href="/activities/new"]').first().click();
    await page.locator("#expected-start").waitFor({ timeout: 60000 });
    await page.fill("#expected-start", "2031-03-03");
    await page.fill("#expected-finish", "2031-03-07");
    await page.waitForFunction(() => (document.querySelector("#expected-days") as HTMLInputElement | null)?.value === "5", undefined, { timeout: 20000 }).catch(() => {});
    check("Holiday deactivated → next client-side-opened form refetches the calendar and previews 5", calendarRequests > reqBefore && (await page.locator("#expected-days").inputValue()) === "5" && (await page.evaluate(() => (window as any).__wcMarker)) === marker, `${calendarRequests - reqBefore} requests, ${await page.locator("#expected-days").inputValue()}`);
    await prisma.workingCalendarHoliday.update({ where: { id: h.id }, data: { isActive: true } });
    await page.goBack(); // back to /activities — client-side (popstate), same JS context
    await page.waitForURL((u) => u.pathname === "/activities", { timeout: 30000 });
    await page.locator('a[href="/activities/new"]').first().waitFor({ timeout: 30000 });
    await page.locator('a[href="/activities/new"]').first().click();
    await page.locator("#expected-start").waitFor({ timeout: 60000 });
    await page.fill("#expected-start", "2031-03-03");
    await page.fill("#expected-finish", "2031-03-07");
    await page.waitForFunction(() => (document.querySelector("#expected-days") as HTMLInputElement | null)?.value === "4", undefined, { timeout: 20000 }).catch(() => {});
    check("Holiday reactivated → the next form previews 4 (Tue 2031-03-04 excluded), still without a reload", (await page.locator("#expected-days").inputValue()) === "4" && (await page.evaluate(() => (window as any).__wcMarker)) === marker, await page.locator("#expected-days").inputValue());

    console.log("\n=== 5. Calendar unavailable → no preview (never weekends-only), user told ===\n");
    await page.route("**/api/working-calendar", (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "working_calendar_unavailable", error: "x", message: "x" }) }));
    await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await page.locator("#expected-start").waitFor({ timeout: 60000 });
    await page.fill("#expected-start", "2026-10-05");
    await page.fill("#expected-finish", "2026-10-09");
    await page.getByText("Working Days Calendar could not be loaded").first().waitFor({ timeout: 20000 }).catch(() => undefined);
    await page.waitForTimeout(500);
    check("Failed calendar load → Expected Days preview stays empty (no weekends-only 5)", (await page.locator("#expected-days").inputValue()) === "", await page.locator("#expected-days").inputValue());
    check("...and the user sees why (toast)", (await page.getByText("Working Days Calendar could not be loaded").count()) > 0);
    await page.unroute("**/api/working-calendar");
  } finally {
    await browser.close();
    try { await prisma.workingCalendarHoliday.deleteMany({ where: { date: { gte: new Date("2031-01-01"), lt: new Date("2032-01-01") }, name: { startsWith: T } } }); } catch (err) { console.warn("Cleanup failed (non-fatal)", err); }
    const seededAfter = JSON.stringify(await prisma.workingCalendarHoliday.findMany({ where: { date: { lt: new Date("2030-01-01") } }, orderBy: { date: "asc" }, select: { id: true, date: true, name: true, isActive: true, updatedAt: true } }));
    check("Cleanup: test holidays removed; seeded holidays unchanged", seededAfter === seededBefore && (await prisma.workingCalendarHoliday.count({ where: { name: { startsWith: T } } })) === 0);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Crashed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
