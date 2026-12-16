/**
 * Real browser verification (Playwright, against a running dev server) of
 * the top bar layout: the department chip (WorkspaceSelector trigger, or the
 * static ActiveWorkspaceBadge for single-department users) must never
 * overlap the search button or push the right-hand controls off-screen, at
 * narrow mobile widths, with very long department names, in light and dark
 * themes, and on tablet/desktop. Also checks the controls still work.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-topbar-mobile.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/topbar-mobile/ — scripts/browser-artifacts.ts).
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("topbar-mobile");
const RUN = Date.now();
const T = `BVTB${RUN}`;
const PASSWORD = "BvTopbar!2345";
const LONG = `${T} Customer Experience & International Logistics Operations`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string, viewport: { width: number; height: number }, colorScheme: "light" | "dark") {
  const context = await browser.newContext({ viewport, colorScheme });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  return { context, page, errors };
}

/** Pick the long-named department once per context if the selection panel appears. */
async function ensureWorkspace(page: Page) {
  await page.goto(`${BASE_URL}/dashboard`);
  const panel = page.getByTestId("department-selection-panel");
  const header = page.locator("header").first();
  await Promise.race([panel.waitFor({ timeout: 60000 }).catch(() => {}), header.getByRole("button", { name: "Search tickets and projects" }).waitFor({ timeout: 60000 }).catch(() => {})]);
  if (await panel.isVisible().catch(() => false)) {
    await page.waitForFunction(() => !document.querySelector('[data-testid="department-listbox"][aria-busy="true"]'), undefined, { timeout: 20000 });
    await page.locator('[data-testid="department-listbox"] [role="option"]', { hasText: "Customer Experience" }).first().click();
    await page.getByTestId("department-continue").click();
  }
  await header.getByRole("button", { name: "Search tickets and projects" }).waitFor({ timeout: 60000 });
  await page.waitForLoadState("networkidle").catch(() => {});
}

type Box = { x: number; y: number; width: number; height: number };
const right = (b: Box) => b.x + b.width;

async function measure(page: Page) {
  const header = page.locator("header").first();
  const chip = header.getByTestId("workspace-chip");
  const search = header.getByRole("button", { name: "Search tickets and projects" });
  const theme = header.getByRole("button", { name: "Change theme" });
  const lastBtn = header.locator("button").last(); // user menu
  const [c, s, th, u, h] = await Promise.all([chip.boundingBox(), search.boundingBox(), theme.boundingBox(), lastBtn.boundingBox(), header.boundingBox()]);
  const layout = await page.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth }));
  const nameEl = chip.getByTestId("workspace-chip-name");
  const nameVisibleWidth = await nameEl.evaluate((el) => el.clientWidth);
  const nameTitle = await chip.getAttribute("title");
  return { c: c!, s: s!, th: th!, u: u!, h: h!, ...layout, nameVisibleWidth, nameTitle };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { users: [] as string[], depts: [] as string[] };
  const browser = await chromium.launch();
  try {
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (key: string) => {
      const u = await prisma.user.create({ data: { email: `bvtb-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const mkDept = async (name: string, slug: string) => {
      const d = await createDepartment({ name, slug: `${slug}-${RUN}` });
      ids.depts.push(d.id);
      return d;
    };
    const long = await mkDept(LONG, "bvtb-long");
    const short = await mkDept(`${T} HR`, "bvtb-short");
    const multi = await mkUser("multi"); // two departments → interactive selector
    const single = await mkUser("single"); // one department → static badge
    for (const d of [long, short]) {
      await membershipFixture.create({ data: { userId: multi.id, departmentId: d.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true, isPrimary: d.id === long.id } });
    }
    await membershipFixture.create({ data: { userId: single.id, departmentId: long.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

    const widths = [320, 360, 390, 768, 1440];
    for (const persona of [{ u: multi, kind: "selector" }, { u: single, kind: "badge" }] as const) {
      for (const scheme of ["light", "dark"] as const) {
        const { context, page, errors } = await login(browser, persona.u.email, { width: 390, height: 844 }, scheme);
        await ensureWorkspace(page);
        for (const w of widths) {
          await page.setViewportSize({ width: w, height: w >= 768 ? 900 : 760 });
          await page.waitForTimeout(250);
          const m = await measure(page);
          const tag = `${persona.kind} ${scheme} ${w}px`;
          check(`${tag}: chip ends before the search button (gap ≥ 4px)`, right(m.c) <= m.s.x - 4, `chip.right=${right(m.c).toFixed(1)} search.left=${m.s.x.toFixed(1)}`);
          check(`${tag}: chip, search, theme and user menu on one row inside the header`,
            [m.c, m.s, m.th, m.u].every((b) => b.y >= m.h.y - 0.5 && b.y + b.height <= m.h.y + m.h.height + 0.5));
          check(`${tag}: right-hand controls fully on-screen; no horizontal scroll`, right(m.u) <= m.innerW + 0.5 && m.scrollW <= m.innerW, `user.right=${right(m.u).toFixed(1)} scrollW=${m.scrollW} innerW=${m.innerW}`);
          check(`${tag}: full department name available as tooltip`, m.nameTitle === LONG, String(m.nameTitle));
          // The fixture name is deliberately longer than any real one, so it
          // may truncate even on desktop — but a substantial part must show.
          if (w === 1440) check(`${tag}: ≥300px of the name visible on desktop`, m.nameVisibleWidth >= 300, String(m.nameVisibleWidth));
          await page.screenshot({ path: path.join(SHOTS, `${persona.kind}-${scheme}-${w}.png`), clip: { x: 0, y: 0, width: w, height: Math.min(140, m.h.height + 60) }, caret: "initial" });
        }
        // Functionality at the narrowest width.
        await page.setViewportSize({ width: 320, height: 760 });
        await page.waitForTimeout(250);
        const header = page.locator("header").first();
        if (persona.kind === "selector") {
          await header.getByTestId("workspace-chip").click();
          const menuLabel = page.getByText("Switch department");
          await menuLabel.waitFor({ timeout: 10000 }).catch(() => {});
          check(`selector ${scheme} 320px: chip opens the department switcher`, await menuLabel.isVisible());
          await page.screenshot({ path: path.join(SHOTS, `selector-${scheme}-320-open.png`), caret: "initial" });
          await page.keyboard.press("Escape");
        }
        await header.getByRole("button", { name: "Search tickets and projects" }).click();
        const dialog = page.getByRole("dialog");
        await dialog.waitFor({ timeout: 10000 }).catch(() => {});
        check(`${persona.kind} ${scheme} 320px: search button opens the command palette`, await dialog.isVisible());
        await page.keyboard.press("Escape");
        const hydration = errors.filter((e) => /hydrat/i.test(e));
        check(`${persona.kind} ${scheme}: no hydration / page errors`, hydration.length === 0, hydration.join(" | ").slice(0, 300));
        await context.close();
      }
    }
  } finally {
    await browser.close().catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.error("cleanup memberships", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.session?.deleteMany?.({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
