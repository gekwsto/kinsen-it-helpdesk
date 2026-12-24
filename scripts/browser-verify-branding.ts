/**
 * Live browser verification of the UI branding text (lib/branding.ts):
 * application name "IT Helpdesk", login footer "Saracakis", no "Welcome back"
 * heading or helper text, no login restriction line, the Saracakis emblem on the login page (no wordmark text),
 * Saracakis emblem favicons and loading overlay — on the login page (desktop + mobile), the
 * expanded / collapsed sidebar, the mobile drawer + compact header, the
 * page title, the Help Guide dialog and the navigation loading overlay.
 * Also confirms the login flow itself is unchanged (Microsoft button +
 * admin credentials form present; admin credentials sign-in works).
 *
 * Screenshots go to $SHOT_DIR (default: reports/browser/screenshots/branding/ — scripts/browser-artifacts.ts) for visual review.
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-branding.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Page } from "playwright";
import os from "os";
import path from "path";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const SHOT_DIR = browserScreenshotDir("branding", process.env.SHOT_DIR);

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOT_DIR, `branding-${name}.png`), fullPage: true });
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

async function checkLogin(page: Page, label: string, logoHeight: number) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: "load" });
  const text = await page.evaluate(() => document.body.innerText);
  check(`${label}: main title is "IT Helpdesk"`, (await page.locator("h1").first().innerText()).trim() === "IT Helpdesk");
  check(`${label}: no "Welcome back" heading or "Sign in with your Microsoft account to continue." helper text`, !text.includes("Welcome back") && !text.includes("Sign in with your Microsoft account to continue."));
  check(`${label}: restriction line removed`, !/restricted to|accounts only/i.test(text));
  check(`${label}: no visible "Kinsen" text anywhere on the page`, !/kinsen/i.test(text), text.match(/.{0,30}kinsen.{0,30}/i)?.[0]);
  check(`${label}: footer "© <year> Saracakis. All rights reserved."`, new RegExp(`© ${new Date().getFullYear()} Saracakis\\. All rights reserved\\.`).test(text));
  check(`${label}: page title "IT Helpdesk"`, (await page.title()) === "IT Helpdesk", await page.title());
  // The Saracakis emblem (no wordmark text, 310×255 source) is shown whole, undistorted, and no Kinsen image remains.
  const logo = await page.evaluate(() => {
    const img = document.querySelector('img[src="/saracakis-emblem.png"]') as HTMLImageElement | null;
    const r = img?.getBoundingClientRect();
    return img && r ? { loaded: img.complete && img.naturalWidth > 0, natural: `${img.naturalWidth}x${img.naturalHeight}`, h: Math.round(r.height), aspect: +(r.width / r.height).toFixed(3), overflow: getComputedStyle(img.parentElement!).overflow, alt: img.alt, kinsenImgs: document.querySelectorAll('img[src*="kinsen"]').length } : null;
  });
  check(`${label}: Saracakis emblem (no text) shown whole (loaded, ${logoHeight}px, aspect preserved, not cropped), no Kinsen image`, !!logo && logo.loaded && logo.natural === "310x255" && logo.h === logoHeight && Math.abs(logo.aspect - 310 / 255) < 0.01 && logo.overflow !== "hidden" && logo.alt === "Saracakis Group of Companies" && logo.kinsenImgs === 0, JSON.stringify(logo));
  const icons = await page.evaluate(() => [...document.querySelectorAll('link[rel~="icon"]')].map((l) => `${l.getAttribute("href")?.split("?")[0]}|${l.getAttribute("sizes") ?? ""}`));
  check(`${label}: favicon links are the Saracakis set only (ico + 16/32/48 PNG, no legacy icon.svg)`, ["/favicon.ico|16x16 32x32 48x48", "/favicon-16x16.png|16x16", "/favicon-32x32.png|32x32", "/favicon-48x48.png|48x48"].every((i) => icons.includes(i)) && icons.length === 4, JSON.stringify(icons));
  check(`${label}: Microsoft sign-in button and admin credentials form still present`, (await page.getByRole("button", { name: "Sign in with Microsoft" }).isVisible()) && (await page.locator("#credentials-email").isVisible()));
  check(`${label}: no horizontal overflow`, await noOverflow(page));
}

async function main() {
  const browser = await chromium.launch();
  try {
    console.log("\n=== 1. Login page ===\n");
    const desk = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await checkLogin(desk, "Desktop 1440", 128);
    await shot(desk, "login-desktop");
    for (const p of ["/favicon.ico", "/favicon-16x16.png", "/favicon-32x32.png", "/favicon-48x48.png", "/saracakis-emblem.png"]) {
      const r = await desk.request.get(`${BASE_URL}${p}`);
      check(`Asset ${p} served (${r.status()}, ${r.headers()["content-type"]})`, r.ok() && /image/.test(r.headers()["content-type"] ?? ""));
    }
    check("Legacy /icon.svg no longer served", (await desk.request.get(`${BASE_URL}/icon.svg`)).status() === 404);
    const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await checkLogin(mob, "Mobile 390", 112);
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
      const img = el?.querySelector('img[src*="saracakis-emblem.png"]');
      return el ? { text: (el.textContent || "").replace("Loading page…", "").trim(), img: !!img, anim: !!img?.classList.contains("animate-pulse"), kinsen: !!el.querySelector('img[src*="kinsen"]') } : null;
    });
    check(`Navigation loading overlay: Saracakis emblem (pulse animation kept), no Kinsen image, no added text`, !!loader && loader.img && loader.anim && !loader.kinsen && loader.text === "", JSON.stringify(loader));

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
