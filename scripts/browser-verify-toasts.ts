/**
 * Real-browser check of the global toast configuration
 * (components/ui/sonner.tsx + lib/toast-defaults.ts), with real UI toasts:
 *  - position: top-right, exactly 16px below the app header
 *    (--app-header-height), never overlapping any header control —
 *    desktop 1440 and mobile 390;
 *  - auto-dismiss: error ≈ 5000 ms, success ≈ 2000 ms (measured from
 *    appearance to removal, Sonner's ~200 ms exit animation included);
 *  - several simultaneous toasts stack below the header, rich colors kept.
 * Error toast: "New Project Parent" → Save with an empty name (client-side,
 * no write). Success toast: adding an Out of Office entry for the fixture user.
 *
 * Usage: BASE_URL=http://localhost:3001 SHOT_DIR=… npx tsx scripts/browser-verify-toasts.ts
 */
import { browserScreenshotDir } from "./browser-artifacts";
import os from "os";
import path from "path";
import bcrypt from "bcryptjs";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role } from "@prisma/client";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOT_DIR = browserScreenshotDir("toasts", process.env.SHOT_DIR);
const RUN = Date.now();
const PASSWORD = `Bvtoast-${RUN}-Pw!`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); }
}

/** Header + toaster + toasts geometry, and overlap of any toast with any header control. */
const geometry = (page: Page) =>
  page.evaluate(() => {
    const header = document.querySelector("header")!.getBoundingClientRect();
    const toaster = document.querySelector("[data-sonner-toaster]") as HTMLElement | null;
    const toasts = [...document.querySelectorAll("[data-sonner-toast]")].map((t) => t.getBoundingClientRect());
    const controls = [...document.querySelectorAll("header button, header a, header input")].map((c) => c.getBoundingClientRect()).filter((r) => r.width > 0);
    const overlaps = toasts.some((t) => controls.some((c) => t.left < c.right && t.right > c.left && t.top < c.bottom && t.bottom > c.top));
    return {
      headerHeight: Math.round(header.height),
      headerBottom: Math.round(header.bottom),
      toasterTop: toaster ? Math.round(toaster.getBoundingClientRect().top) : null,
      toastTops: toasts.map((t) => Math.round(t.top)),
      toastLeft: toasts[0] ? Math.round(toasts[0].left) : null,
      toastRight: toasts[0] ? Math.round(window.innerWidth - toasts[0].right) : null,
      overlaps,
      viewport: window.innerWidth,
    };
  });

/** ms from the toast appearing to it leaving the DOM (mouse kept off the toasts so Sonner doesn't pause). */
async function lifetime(page: Page, trigger: () => Promise<void>, type: string) {
  await page.mouse.move(5, 400);
  const sel = `[data-sonner-toast][data-type="${type}"]`;
  await page.waitForFunction((s) => document.querySelectorAll(s).length === 0, sel, { timeout: 15000 });
  await trigger();
  await page.waitForSelector(sel, { timeout: 10000 });
  const t0 = Date.now();
  await page.waitForFunction((s) => document.querySelectorAll(s).length === 0, sel, { timeout: 15000, polling: 50 });
  return Date.now() - t0;
}

async function main() {
  const admin = await prisma.user.create({
    data: { email: `bvtoast-admin-${RUN}@kinsen.gr`, name: `BVTOAST ${RUN} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) },
  });
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const openParentDialog = async () => {
      await page.goto(`${BASE}/projects/project-parents`);
      await page.getByRole("button", { name: "New Project Parent" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Save" }).waitFor();
    };
    const errorToast = () => page.getByRole("dialog").getByRole("button", { name: "Save" }).click();

    console.log("\n=== Desktop 1440 ===\n");
    await openParentDialog();
    await errorToast();
    await page.waitForSelector('[data-sonner-toast][data-type="error"]');
    await page.waitForTimeout(450); // enter animation settled
    let g = await geometry(page);
    check("D1. Header height comes from --app-header-height (64px)", g.headerHeight === 64, g);
    check("D2. Toasts start exactly 16px below the header", g.toasterTop === g.headerBottom + 16 && g.toastTops.every((t) => t >= g.headerBottom + 16), g);
    check("D3. Top-right, no overlap with any header control (search, theme, bell, profile)", (g.toastRight ?? 99) <= 40 && (g.toastLeft ?? 0) > g.viewport / 2 && !g.overlaps, g);
    const rich = await page.evaluate(() => { const t = document.querySelector('[data-sonner-toast][data-type="error"]') as HTMLElement; return { rich: t.getAttribute("data-rich-colors"), bg: getComputedStyle(t).backgroundColor }; });
    check("D4. Error toast keeps rich colors (unchanged styling)", rich.rich === "true" && rich.bg !== "rgba(0, 0, 0, 0)", rich);
    await page.screenshot({ path: path.join(SHOT_DIR, "toast-desktop.png") });

    const errMs = await lifetime(page, errorToast, "error");
    check(`D5. Error auto-dismisses after ≈5000 ms (measured ${errMs} ms)`, errMs >= 4700 && errMs <= 5900, errMs);

    await page.mouse.move(5, 400);
    for (let i = 0; i < 3; i++) await errorToast();
    await page.waitForFunction(() => document.querySelectorAll('[data-sonner-toast][data-type="error"]').length === 3, null, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(450);
    g = await geometry(page);
    check("D6. Three simultaneous toasts: all shown, stacked below the header, no header overlap", g.toastTops.length === 3 && g.toastTops.every((t) => t >= g.headerBottom + 16) && !g.overlaps, g);
    await page.screenshot({ path: path.join(SHOT_DIR, "toast-desktop-stack.png") });
    await page.waitForFunction(() => document.querySelectorAll("[data-sonner-toast]").length === 0, null, { timeout: 15000 });
    check("D7. Stacked toasts all dismiss on their own", true);

    await page.goto(`${BASE}/out-of-office`);
    await page.getByTestId("ooo-form").waitFor();
    let n = 0;
    const successToast = async () => {
      const d = new Date(Date.UTC(2031, 0, 6 + 2 * n++));
      const dmy = `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;
      await page.locator("#ooo-start").fill(dmy);
      await page.locator("#ooo-start").blur();
      await page.locator("#ooo-end").fill(dmy);
      await page.locator("#ooo-end").blur();
      await page.getByTestId("ooo-submit").click();
    };
    const okMs = await lifetime(page, successToast, "success");
    check(`D8. Success auto-dismisses after ≈2000 ms (measured ${okMs} ms)`, okMs >= 1800 && okMs <= 2900, okMs);

    console.log("\n=== Mobile 390 ===\n");
    await page.setViewportSize({ width: 390, height: 844 });
    await openParentDialog();
    await page.mouse.move(5, 600);
    await errorToast();
    await page.waitForSelector('[data-sonner-toast][data-type="error"]');
    await page.waitForTimeout(450);
    g = await geometry(page);
    check("M1. Mobile: toasts 16px below the 64px header, no overlap with header controls", g.headerHeight === 64 && g.toasterTop === g.headerBottom + 16 && !g.overlaps, g);
    check("M2. Mobile: full-width with Sonner's 16px side insets (responsive layout kept)", g.toastLeft === 16 && g.toastRight === 16, g);
    await page.screenshot({ path: path.join(SHOT_DIR, "toast-mobile.png") });
    await ctx.close();
  } finally {
    await browser.close();
    await prisma.outOfOfficeEntry.deleteMany({ where: { userId: admin.id } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: admin.id } }).catch((e) => console.warn("cleanup user", e.message));
    console.log(`\nCleanup: ${(await prisma.user.count({ where: { id: admin.id } })) + (await prisma.outOfOfficeEntry.count({ where: { userId: admin.id } }))} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\nScreenshots: ${SHOT_DIR}/toast-*.png`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
