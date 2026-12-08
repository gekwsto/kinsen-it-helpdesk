/**
 * Live browser verification of the UI branding text (lib/branding.ts):
 * application name "IT Helpdesk", login footer "Saracakis", login helper
 * text, no login restriction line, original logo images unchanged — on the login page (desktop + mobile), the
 * expanded / collapsed sidebar, the mobile drawer + compact header, the
 * page title, the Help Guide dialog and the navigation loading overlay.
 * Also confirms the login flow itself is unchanged (Microsoft button +
 * admin credentials form present; admin credentials sign-in works).
 *
 * Screenshots go to $SHOT_DIR (default: os tmpdir) for visual review.
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-branding.ts
 */
import { chromium, type Page } from "playwright";
import os from "os";
import path from "path";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = process.env.VERIFY_EMAIL || "admin@kinsen.gr";
const ADMIN_PASSWORD = process.env.VERIFY_PASSWORD || "Kinsen123!";
const SHOT_DIR = process.env.SHOT_DIR || os.tmpdir();

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOT_DIR, `branding-${name}.png`), fullPage: true });
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function checkLogin(page: Page, label: string) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: "load" });
  const text = await page.evaluate(() => document.body.innerText);
  check(`${label}: main title is "IT Helpdesk"`, (await page.locator("h1").first().innerText()).trim() === "IT Helpdesk");
  check(`${label}: helper text "Sign in with your Microsoft account to continue."`, text.includes("Sign in with your Microsoft account to continue."));
  check(`${label}: restriction line removed`, !/restricted to|accounts only/i.test(text));
  check(`${label}: no visible "Kinsen" text anywhere on the page`, !/kinsen/i.test(text), text.match(/.{0,30}kinsen.{0,30}/i)?.[0]);
  check(`${label}: footer "© <year> Saracakis. All rights reserved."`, new RegExp(`© ${new Date().getFullYear()} Saracakis\\. All rights reserved\\.`).test(text));
  check(`${label}: page title "IT Helpdesk"`, (await page.title()) === "IT Helpdesk", await page.title());
  // The logo (with its own "Kinsen" artwork) is shown whole and unchanged.
  const logo = await page.evaluate(() => {
    const img = document.querySelector('img[src="/kinsen_logo_white.webp"]') as HTMLImageElement | null;
    return img ? { loaded: img.complete && img.naturalWidth > 0, h: Math.round(img.getBoundingClientRect().height), overflow: getComputedStyle(img.parentElement!).overflow } : null;
  });
  check(`${label}: original logo image shown whole (loaded, 144px, not cropped)`, !!logo && logo.loaded && logo.h === 144 && logo.overflow !== "hidden", JSON.stringify(logo));
  check(`${label}: Microsoft sign-in button and admin credentials form still present`, (await page.getByRole("button", { name: "Sign in with Microsoft" }).isVisible()) && (await page.locator("#credentials-email").isVisible()));
  check(`${label}: no horizontal overflow`, await noOverflow(page));
}

async function main() {
  const browser = await chromium.launch();
  try {
    console.log("\n=== 1. Login page ===\n");
    const desk = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await checkLogin(desk, "Desktop 1440");
    await shot(desk, "login-desktop");
    const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await checkLogin(mob, "Mobile 390");
    await shot(mob, "login-mobile");
    const card = await mob.evaluate(() => { const h = document.querySelector("h1")!.getBoundingClientRect(); return { top: h.top, bottom: h.bottom }; });
    check("Mobile 390: title fits above the fold with the brand block", card.bottom < 844, JSON.stringify(card));
    await mob.close();

    console.log("\n=== 2. Login flow unchanged ===\n");
    await desk.fill("#credentials-email", ADMIN_EMAIL);
    await desk.fill("#credentials-password", ADMIN_PASSWORD);
    await Promise.all([desk.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 20000 }), desk.click('button:has-text("Sign in as Admin")')]);
    check("Admin credentials sign-in still works", !desk.url().includes("/login"), desk.url());

    console.log("\n=== 3. Shell: expanded / collapsed sidebar, title ===\n");
    await desk.goto(`${BASE_URL}/dashboard`, { waitUntil: "load" });
    await desk.evaluate(() => localStorage.removeItem("help-guide-open"));
    const aside = desk.locator("aside").first();
    const brand = async () => (await aside.locator("div.h-16").first().innerText()).trim();
    if (await aside.getByRole("button", { name: "Expand sidebar" }).isVisible().catch(() => false)) await aside.getByRole("button", { name: "Expand sidebar" }).click();
    check(`Expanded sidebar brand block reads exactly "IT Helpdesk" (single line, no stacked "Helpdesk")`, (await brand()) === "IT Helpdesk", JSON.stringify(await brand()));
    const brandBox = await aside.locator("div.h-16").first().evaluate((el) => ({ h: el.getBoundingClientRect().height, sw: el.scrollWidth, cw: el.clientWidth }));
    check("...brand block keeps its 64px height and does not overflow", brandBox.h === 64 && brandBox.sw <= brandBox.cw, JSON.stringify(brandBox));
    await shot(desk, "dashboard-expanded");
    check(`App page title is "IT Helpdesk"`, (await desk.title()) === "IT Helpdesk", await desk.title());
    await aside.getByRole("button", { name: "Collapse sidebar" }).click();
    check("Collapsed sidebar shows no brand text (icon only, as before)", (await brand()) === "");
    await shot(desk, "dashboard-collapsed");
    await aside.getByRole("button", { name: "Expand sidebar" }).click();

    console.log("\n=== 4. Help Guide + loading overlay ===\n");
    await aside.getByRole("button", { name: "Help Guide" }).click();
    const dlgTitle = (await desk.getByRole("dialog").getByRole("heading").first().innerText()).trim();
    check(`Help Guide dialog title "IT Help Guide"`, dlgTitle === "IT Help Guide", dlgTitle);
    await desk.keyboard.press("Escape");
    await desk.evaluate(() => localStorage.removeItem("help-guide-open"));
    const loader = await desk.evaluate(() => {
      const el = document.querySelector('[role="status"][aria-live="polite"]');
      const img = el?.querySelector('img[src*="kinsen_vertical.webp"]');
      return el ? { text: (el.textContent || "").replace("Loading page…", "").trim(), img: !!img } : null;
    });
    check(`Navigation loading overlay: original logo image, no added text`, !!loader && loader.img && loader.text === "", JSON.stringify(loader));

    console.log("\n=== 5. Mobile: compact header + drawer ===\n");
    const m = desk; // same signed-in page, resized to a phone width
    await m.setViewportSize({ width: 390, height: 844 });
    await m.goto(`${BASE_URL}/dashboard`, { waitUntil: "load" });
    const header = m.locator("header").first();
    check("Compact header: no old brand text", !/Kinsen IT Helpdesk|Kinsen IT\n/i.test(await header.innerText()));
    await shot(m, "mobile-header");
    await m.getByRole("button", { name: "Open navigation menu" }).click();
    const drawer = m.getByRole("dialog");
    await drawer.waitFor({ state: "visible" });
    const drawerBrand = (await drawer.locator("div.h-16").first().innerText()).trim();
    check(`Mobile drawer brand block reads "IT Helpdesk"`, drawerBrand === "IT Helpdesk", JSON.stringify(drawerBrand));
    await shot(m, "mobile-drawer");
    check("Mobile 390: no horizontal overflow", await noOverflow(m));
  } finally {
    await browser.close();
  }
  console.log(`\nScreenshots: ${SHOT_DIR}/branding-*.png`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Verification crashed:", e); process.exit(1); });
