/**
 * Browser verification — Resource Planning Activity bar colors by
 * classification (lib/resource-planning-classification.ts), in BOTH the
 * Actual and Expected timeline modes:
 *
 *  - all four flag combinations x {completed, overdue, in progress}: the
 *    rendered (computed) bar background is exactly
 *      Day-to-Day Task #79248a > Extra Requirement #0b55bc > Originally Planned #94a3b8
 *    (both flags -> Day-to-Day Task), regardless of status;
 *  - every bar on the board uses only those three colors;
 *  - the legend lists exactly the three classifications and colors, then Out of Office (#779801);
 *  - hover (editable and read-only bars) and an in-progress drag keep the
 *    classification background; the drag gesture still works (released
 *    without a day change -> no PATCH, dates unchanged);
 *  - tooltips still show the status; the status filter still narrows;
 *  - bar text stays readable (>= 4.5:1) in light and dark mode.
 * Synthetic data only.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-resource-planning-classification-colors.ts
 */
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, ActivityStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const RUN = Date.now();
const T = `BVCC ${RUN}`;
const PASSWORD = "BvCc123!";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const DAY_TO_DAY = "#79248a";
const EXTRA = "#0b55bc";
const PLANNED = "#94a3b8";
const rgb = (hex: string) => `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`;
const ALLOWED = new Set([rgb(DAY_TO_DAY), rgb(EXTRA), rgb(PLANNED)]);

/** WCAG contrast between two computed "rgb(r, g, b)" strings. */
function contrast(a: string, b: string): number {
  const lum = (s: string) => {
    const [r, g, bl] = (s.match(/\d+/g) ?? ["0", "0", "0"]).slice(0, 3).map((n) => Number(n) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

async function login(browser: Browser, email: string, colorScheme: "light" | "dark" = "light"): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1200 }, colorScheme })).newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}

const COMBOS = [
  { tag: "Neither", isDayToDayTask: false, isExtraRequirement: false, color: PLANNED, key: "ORIGINALLY_PLANNED" },
  { tag: "Extra", isDayToDayTask: false, isExtraRequirement: true, color: EXTRA, key: "EXTRA_REQUIREMENT" },
  { tag: "DayToDay", isDayToDayTask: true, isExtraRequirement: false, color: DAY_TO_DAY, key: "DAY_TO_DAY_TASK" },
  { tag: "Both", isDayToDayTask: true, isExtraRequirement: true, color: DAY_TO_DAY, key: "DAY_TO_DAY_TASK" },
] as const;

async function main() {
  const ids = { users: [] as string[], depts: [] as string[], projects: [] as string[], activities: [] as string[], roleKeys: [] as string[], roleIds: [] as string[] };
  const browser = await chromium.launch();
  try {
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mk = async (tag: string, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `bvcc-${tag}-${RUN}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const dept = await createDepartment({ name: `${T} Dept`, slug: `bvcc-${RUN}` });
    ids.depts.push(dept.id);
    const editor = await mk("editor", Role.ADMIN); // can view + drag
    const agent = await mk("agent"); // the row
    const viewer = await mk("viewer"); // view-only (read-only bars)
    await membershipFixture.create({ data: { userId: agent.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const viewRole = await prisma.customRole.create({ data: { key: `BVCC_VIEW_${RUN}`, name: `BVCC View ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT", isActive: true } });
    ids.roleIds.push(viewRole.id); ids.roleKeys.push(viewRole.key);
    for (const k of ["project.view", "activity.view", "resourcePlanning.view"]) {
      await prisma.rolePermission.create({ data: { roleKey: viewRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    }
    await membershipFixture.create({ data: { userId: viewer.id, departmentId: dept.id, role: DepartmentRole.VIEWER, customRoleId: viewRole.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    // Actual board = the month containing (today - 3): completed / overdue bars end yesterday,
    // in-progress bars run past today — all overlap that month whatever today's date is.
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const shift = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + n));
    const anchor = shift(today, -3);
    const boardStart = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
    const actualFrom = boardStart.toISOString().slice(0, 10);
    const STATES = [
      { tag: "Completed", status: ActivityStatus.COMPLETED, start: boardStart, due: shift(today, -1), completedAt: shift(today, -1), label: /completed/i },
      { tag: "Overdue", status: ActivityStatus.IN_PROGRESS, start: boardStart, due: shift(today, -1), completedAt: null, label: /in progress/i },
      { tag: "InProgress", status: ActivityStatus.IN_PROGRESS, start: boardStart, due: shift(today, 3), completedAt: null, label: /in progress/i },
    ] as const;

    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: dept.id, ownerId: agent.id, status: ProjectStatus.IN_PROGRESS } });
    await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
    ids.projects.push(project.id);
    const fixtures: { id: string; title: string; combo: (typeof COMBOS)[number]; state: (typeof STATES)[number] }[] = [];
    let i = 0;
    for (const combo of COMBOS) {
      for (const state of STATES) {
        const title = `BVCC-${combo.tag}-${state.tag} ${RUN}`;
        const expStart = new Date(Date.UTC(2027, 2, 1 + i)); // Expected: March 2027, staggered
        const a = await fixtureCreateActivity(prisma, {
          data: {
            title, projectId: project.id, departmentId: dept.id, status: state.status,
            isDayToDayTask: combo.isDayToDayTask, isExtraRequirement: combo.isExtraRequirement,
            startDate: state.start, dueDate: state.due, completedAt: state.completedAt,
            expectedStartDate: expStart, expectedFinishDate: shift(expStart, 2),
            ownerId: agent.id, // Owner-based Resource Planning
            assignedUsers: { connect: [{ id: agent.id }] },
          },
        });
        await attachOwnDepartmentWorkspaces({ activityIds: [a.id] });
        ids.activities.push(a.id);
        fixtures.push({ id: a.id, title, combo, state });
        i++;
      }
    }

    const boardUrl = (mode: "actual" | "expected", extra = "") =>
      `${BASE_URL}/projects/resource-planning?departmentId=${dept.id}&view=month&from=${mode === "actual" ? actualFrom : "2027-03-01"}${mode === "expected" ? "&timeline=expected" : "&timeline=actual"}${extra}`;
    const barFor = (page: Page, title: string): Locator => page.locator('[data-testid="rp-activity-bar"]', { hasText: title }).first();
    const bg = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
    const textColorOf = (l: Locator) => l.locator("span").first().evaluate((el) => getComputedStyle(el).color);
    const openBoard = async (page: Page, url: string) => {
      await page.goto(url);
      await page.getByTestId("timeline-mode-toggle").waitFor({ timeout: 120000 });
      await barFor(page, fixtures[0].title).waitFor({ state: "attached", timeout: 60000 }).catch(() => undefined);
    };

    const page = await login(browser, editor.email);
    for (const mode of ["actual", "expected"] as const) {
      console.log(`\n=== ${mode.toUpperCase()} mode ===\n`);
      await openBoard(page, boardUrl(mode));
      for (const f of fixtures) {
        const bar = barFor(page, f.title);
        const present = (await bar.count()) === 1;
        const color = present ? await bg(bar) : "missing";
        const key = present ? await bar.getAttribute("data-classification") : null;
        check(`[${mode}] ${f.combo.tag} (DtD=${f.combo.isDayToDayTask}, Extra=${f.combo.isExtraRequirement}) / ${f.state.tag}: background ${f.combo.color}`,
          present && color === rgb(f.combo.color) && key === f.combo.key, `${color} ${key}`);
      }
      const all = await page.locator('[data-testid="rp-activity-bar"]').evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
      const distinct = [...new Set(all)];
      check(`[${mode}] every Activity bar on the board uses only the three classification colors (${all.length} bars: ${distinct.join(" | ")})`,
        all.length >= fixtures.length && distinct.every((c) => ALLOWED.has(c)) && distinct.length === 3);
      const gradients = await page.locator('[data-testid="rp-activity-bar"]').evaluateAll((els) => els.filter((el) => getComputedStyle(el).backgroundImage !== "none").length);
      check(`[${mode}] no gradient / background image on any bar`, gradients === 0);
      const legend = page.getByTestId("rp-classification-legend");
      const legendItems = await legend.locator("span.flex").evaluateAll((els) => els.map((el) => ({ label: (el.textContent ?? "").trim(), color: getComputedStyle(el.querySelector("span")!).backgroundColor })));
      // The three Activity classifications (unchanged, in precedence order) + Out of Office (#779801), last.
      check(`[${mode}] legend shows exactly the three classifications with their colors, then Out of Office`,
        JSON.stringify(legendItems) === JSON.stringify([{ label: "Day-to-Day Task", color: rgb(DAY_TO_DAY) }, { label: "Extra Requirement", color: rgb(EXTRA) }, { label: "Originally Planned", color: rgb(PLANNED) }, { label: "Out of Office", color: rgb("#779801") }]), JSON.stringify(legendItems));
      const ratios = await Promise.all(fixtures.map(async (f) => { const bar = barFor(page, f.title); return contrast(await textColorOf(bar), await bg(bar)); }));
      check(`[${mode}] light mode: bar text readable on every bar, all three classifications (min ${Math.min(...ratios).toFixed(2)}:1 >= 4.5)`, ratios.every((r) => r >= 4.5));
    }

    console.log("\n=== Interactions keep the classification background ===\n");
    await openBoard(page, boardUrl("expected"));
    const target = fixtures.find((f) => f.combo.tag === "Extra" && f.state.tag === "InProgress")!;
    const inner = barFor(page, target.title);
    const handle = page.locator("div.cursor-grab").filter({ has: page.locator(`[data-testid="rp-activity-bar"]:has-text("${target.title}")`) }).first();
    await handle.scrollIntoViewIfNeeded();
    await handle.hover();
    await page.waitForTimeout(250);
    check("Hover (editable bar): background stays Extra Requirement", (await bg(inner)) === rgb(EXTRA));
    const tooltip = await page.getByRole("tooltip").first().innerText().catch(() => "");
    check("Tooltip still shows the Activity's status", /in progress/i.test(tooltip), tooltip.slice(0, 120));
    const before = await prisma.projectActivity.findUniqueOrThrow({ where: { id: target.id } });
    const box = (await handle.boundingBox())!;
    let patches = 0;
    page.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes(`/api/activities/${target.id}`)) patches++; });
    const sx = box.x + Math.min(20, box.width / 2);
    const sy = box.y + box.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 40, sy, { steps: 6 });
    const midTransform = await handle.evaluate((el) => (el as HTMLElement).style.transform);
    check("During drag: the bar is being moved (gesture active)", /translateX\((?!0px)/.test(midTransform), midTransform);
    check("During drag: background stays Extra Requirement", (await bg(inner)) === rgb(EXTRA));
    await page.mouse.move(sx + 8, sy, { steps: 4 }); // < half a day: released as a no-op
    await page.mouse.up();
    await page.waitForTimeout(800);
    const after = await prisma.projectActivity.findUniqueOrThrow({ where: { id: target.id } });
    check("After release: background unchanged, no PATCH, dates unchanged (drag mechanics intact)",
      (await bg(inner)) === rgb(EXTRA) && patches === 0 && after.expectedStartDate?.getTime() === before.expectedStartDate?.getTime() && after.expectedFinishDate?.getTime() === before.expectedFinishDate?.getTime());

    await openBoard(page, boardUrl("actual", "&status=COMPLETED"));
    const completedOnly = await page.locator('[data-testid="rp-activity-bar"]').evaluateAll((els) => els.map((el) => el.textContent ?? ""));
    check("Status filter still narrows (COMPLETED -> only the 4 completed bars, each in its classification color)",
      completedOnly.length === 4 && completedOnly.every((t) => t.includes("-Completed ")) &&
      (await Promise.all(fixtures.filter((f) => f.state.tag === "Completed").map(async (f) => (await bg(barFor(page, f.title))) === rgb(f.combo.color)))).every(Boolean));

    console.log("\n=== Read-only viewer (hover on a link bar) ===\n");
    const vp = await login(browser, viewer.email);
    await openBoard(vp, boardUrl("actual"));
    const ro = fixtures.find((f) => f.combo.tag === "DayToDay" && f.state.tag === "Completed")!;
    const roInner = barFor(vp, ro.title);
    check("Read-only bars render (no drag handle) in the classification color", (await vp.locator("div.cursor-grab").count()) === 0 && (await bg(roInner)) === rgb(DAY_TO_DAY));
    await roInner.scrollIntoViewIfNeeded();
    await roInner.hover();
    await vp.waitForTimeout(250);
    const roOpacity = await roInner.evaluate((el) => getComputedStyle(el.parentElement!).opacity);
    check("Hover (read-only bar): background stays Day-to-Day Task, not faded", (await bg(roInner)) === rgb(DAY_TO_DAY) && roOpacity === "1", roOpacity);

    console.log("\n=== Dark mode ===\n");
    const dp = await login(browser, editor.email, "dark");
    for (const mode of ["actual", "expected"] as const) {
      await openBoard(dp, boardUrl(mode));
      const isDark = await dp.evaluate(() => document.documentElement.classList.contains("dark"));
      const results = await Promise.all(fixtures.map(async (f) => {
        const bar = barFor(dp, f.title);
        const c = await bg(bar);
        return { ok: c === rgb(f.combo.color), ratio: contrast(await textColorOf(bar), c) };
      }));
      check(`[${mode}] dark mode active; all 12 bars keep their classification colors`, isDark && results.every((r) => r.ok));
      check(`[${mode}] dark mode: bar text readable on every bar (min ${Math.min(...results.map((r) => r.ratio)).toFixed(2)}:1 >= 4.5)`, results.every((r) => r.ratio >= 4.5));
    }

    const flags = await prisma.projectActivity.findMany({ where: { id: { in: ids.activities } }, select: { id: true, isDayToDayTask: true, isExtraRequirement: true } });
    check("Classification flags unchanged in the database", fixtures.every((f) => { const a = flags.find((x) => x.id === f.id)!; return a.isDayToDayTask === f.combo.isDayToDayTask && a.isExtraRequirement === f.combo.isExtraRequirement; }));
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: ids.activities } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map(
        (t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]
      ),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
main();
