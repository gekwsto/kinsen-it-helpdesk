/**
 * Real-browser acceptance for the Project Feedback post-submission UX:
 *  1. Errors keep the user on the form with every value preserved and the
 *     error shown: a real API validation failure (422), a real business-rule
 *     failure (409, Project no longer COMPLETED) and a server failure (500).
 *  2. Duplicate submissions are prevented while the request is in flight
 *     (rapid repeated clicks -> exactly one POST, button disabled).
 *  3. Successful submission -> /projects/[id], toast "Feedback submitted
 *     successfully. Thank you for sharing your feedback.", and the Project's
 *     CTA immediately shows the submitted state (no manual reload, even
 *     though the Project page was visited — and router-cached — before).
 *  4. Successful update -> /projects/[id], toast "Feedback updated
 *     successfully.", one row, new value persisted, CTA shows the update.
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-project-feedback-post-submit.ts
 */
import { browserTestEmail } from "./browser-test-credentials";
import { fixtureCreateProject, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const TAG = `BV FbPost ${RUN_ID}`;
const PASSWORD = "BvFbPost123!";
const SUBMIT_TOAST = "Feedback submitted successfully. Thank you for sharing your feedback.";
const UPDATE_TOAST = "Feedback updated successfully.";
const QUESTIONS = [
  "How satisfied are you with the delivery speed of the project?",
  "How satisfied are you with the communication with the team?",
  "How satisfied are you with the delivered functionality?",
  "How satisfied are you with the ease of use?",
  "How satisfied are you with the project overall?",
];
const RATINGS = [4, 3, 5, 2, 4];
const COMMENT = `${TAG} line one\nline two — keep me`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const row = (page: Page, q: string) => page.locator("div.rounded-lg.border", { has: page.locator("label", { hasText: q }) }).last();
async function fillForm(page: Page) {
  for (const [i, q] of QUESTIONS.entries()) await row(page, q).locator(`input[type="radio"][value="${RATINGS[i]}"]`).click({ force: true });
  await page.getByLabel("All agreed requirements were delivered", { exact: true }).check();
  await page.fill("#feedback-comments", COMMENT);
}
async function formPreserved(page: Page): Promise<boolean> {
  for (const [i, q] of QUESTIONS.entries()) if (!(await row(page, q).locator(`input[type="radio"][value="${RATINGS[i]}"]`).isChecked())) return false;
  return (await page.getByLabel("All agreed requirements were delivered", { exact: true }).isChecked()) && (await page.inputValue("#feedback-comments")) === COMMENT;
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[] };
  const browser = await chromium.launch();
  try {
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bv-fbpost-${tag}-${RUN_ID}@kinsen.gr`, name: `${TAG} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const dept = await createDepartment({ name: `${TAG} Dept`, slug: `bv-fbpost-${RUN_ID}` });
    ids.depts.push(dept.id);
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: browserTestEmail() }, select: { id: true } });
    const owner = await mkUser("owner");
    const rp = await mkUser("rp");
    for (const u of [owner, rp]) await membershipFixture.create({ data: { userId: u.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const pr = await prisma.projectRequest.create({ data: { title: `${TAG} Request`, departmentId: dept.id, requesterId: owner.id, approverId: admin.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(pr.id);
    const p = await fixtureCreateProject(prisma, { data: { title: `${TAG} Project`, departmentId: dept.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, projectRequestId: pr.id, status: ProjectStatus.COMPLETED, feedbackRequestedAt: new Date(), responsiblePeople: { connect: [{ id: rp.id }] } } });
    await attachOwnDepartmentWorkspaces({ projectIds: [p.id] });
    ids.projects.push(p.id);
    await prisma.projectFeedbackRequest.create({ data: { projectId: p.id, userId: rp.id } });
    const projectPath = `/projects/${p.id}`;
    const feedbackPath = `${projectPath}/feedback`;
    const apiPattern = `**/api/projects/${p.id}/feedback`;
    const dbCount = () => prisma.projectFeedback.count({ where: { projectId: p.id } });

    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", rp.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    console.log("\n=== 0. Project page before submission ===\n");
    await page.goto(`${BASE_URL}${projectPath}`, { waitUntil: "load" });
    const cta = page.getByRole("link", { name: "Give Feedback", exact: true });
    await cta.waitFor({ timeout: 60000 });
    check("CTA offers 'Give Feedback' and no submitted indicator yet", (await page.getByTestId("feedback-submitted-indicator").count()) === 0);
    await Promise.all([page.waitForURL((u) => u.pathname === feedbackPath, { timeout: 60000 }), cta.click()]);
    const submitBtn = page.getByRole("button", { name: "Submit Feedback", exact: true });
    await submitBtn.waitFor({ timeout: 60000 });
    const GREEK = /[\u0370-\u03FF\u1F00-\u1FFF]/;
    const formText = await page.locator("main").innerText();
    check("English UI: the whole feedback page (form, questions, labels, buttons) contains no Greek text", !GREEK.test(formText), formText.match(/.{0,30}[\u0370-\u03FF].{0,30}/)?.[0]);
    check("English UI: heading, section, checkbox, comments label and rating scale use the English terms",
      (await page.getByRole("heading", { name: "Project Feedback", exact: true }).count()) >= 1 &&
      (await page.getByText("Related Project", { exact: true }).count()) === 1 &&
      (await page.getByLabel("All agreed requirements were delivered", { exact: true }).count()) === 1 &&
      (await page.getByText("Comments (optional)", { exact: true }).count()) === 1 &&
      ["Not at all", "Slightly", "Neutral", "Quite", "Very"].every((l) => formText.includes(l)));
    await fillForm(page);

    console.log("\n=== 1. Errors: stay on the form, values preserved, error shown ===\n");
    // (a) Real API validation failure (422): the outgoing body is tampered
    // with an out-of-range rating; the real route + Zod schema reject it.
    await page.route(apiPattern, async (route) => {
      const body = JSON.parse(route.request().postData() || "{}");
      await route.continue({ postData: JSON.stringify({ ...body, overallRating: 9 }) });
    });
    let [res] = await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/projects/${p.id}/feedback`) && r.request().method() === "POST"), submitBtn.click()]);
    await page.getByTestId("feedback-submit-error").waitFor({ timeout: 15000 });
    check("422 validation failure: stays on the feedback form", res.status() === 422 && new URL(page.url()).pathname === feedbackPath, `${res.status()} ${page.url()}`);
    check("...all entered values preserved", await formPreserved(page));
    check("...the API's validation message is shown inline, in English", (await page.getByTestId("feedback-submit-error").innerText()).includes("Overall: select a rating from 1 to 5."), await page.getByTestId("feedback-submit-error").innerText());
    check("...no success toast, nothing written, button usable again", (await page.getByText(SUBMIT_TOAST).count()) === 0 && (await dbCount()) === 0 && !(await submitBtn.isDisabled()));
    await page.unroute(apiPattern);

    // (b) Real business-rule failure (409): the Project was reopened meanwhile.
    await prisma.project.update({ where: { id: p.id }, data: { status: ProjectStatus.IN_PROGRESS } });
    [res] = await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/projects/${p.id}/feedback`) && r.request().method() === "POST"), submitBtn.click()]);
    await page.getByText("Feedback can only be submitted or updated while this Project is COMPLETED.").first().waitFor({ timeout: 15000 });
    check("409 (Project no longer COMPLETED): stays on the form with the API's own message", res.status() === 409 && new URL(page.url()).pathname === feedbackPath && (await page.getByTestId("feedback-submit-error").innerText()).includes("only be submitted or updated while this Project is COMPLETED"));
    check("...values still preserved, nothing written", (await formPreserved(page)) && (await dbCount()) === 0);
    await prisma.project.update({ where: { id: p.id }, data: { status: ProjectStatus.COMPLETED } });

    // (c) Server failure (500).
    await page.route(apiPattern, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "internal_error", error: "Simulated server failure", message: "Simulated server failure" }) }));
    await submitBtn.click();
    await page.getByText("Simulated server failure").first().waitFor({ timeout: 15000 });
    check("500 server failure: stays on the form, error shown, values preserved", new URL(page.url()).pathname === feedbackPath && (await page.getByTestId("feedback-submit-error").innerText()).includes("Simulated server failure") && (await formPreserved(page)));
    await page.unroute(apiPattern);

    console.log("\n=== 2+3. Duplicate prevention + successful submission ===\n");
    let posts = 0;
    let releaseRequest!: () => void;
    const held = new Promise<void>((r) => { releaseRequest = r; });
    await page.route(apiPattern, async (route) => {
      if (route.request().method() === "POST") { posts++; await held; }
      await route.continue();
    });
    await submitBtn.click();
    await page.waitForTimeout(150);
    check("While the request is in flight the submit button is disabled (aria-busy)", (await submitBtn.isDisabled()) && (await submitBtn.getAttribute("aria-busy")) === "true");
    await submitBtn.click({ force: true }).catch(() => {});
    await page.locator("form").evaluate((f: HTMLFormElement) => { f.requestSubmit(); f.requestSubmit(); });
    await page.waitForTimeout(300);
    releaseRequest();
    await page.waitForURL((u) => u.pathname === projectPath, { timeout: 60000 });
    await page.unroute(apiPattern);
    check("Rapid repeated submits produced exactly ONE POST and ONE feedback row", posts === 1 && (await dbCount()) === 1, `posts=${posts}`);
    check("Successful submission navigates to /projects/[projectId]", new URL(page.url()).pathname === projectPath, page.url());
    await page.getByText(SUBMIT_TOAST).first().waitFor({ timeout: 15000 }).catch(() => {});
    check(`Toast "${SUBMIT_TOAST}" is shown`, (await page.getByText(SUBMIT_TOAST).count()) > 0);
    await page.getByTestId("feedback-submitted-indicator").waitFor({ timeout: 30000 }).catch(() => {});
    check("CTA immediately shows the submitted state (indicator, no manual reload)", (await page.getByTestId("feedback-submitted-indicator").count()) === 1 && (await page.getByTestId("feedback-submitted-indicator").innerText()).includes("Your feedback has been submitted") && (await page.getByTestId("feedback-submitted-indicator").innerText()).includes("Submitted:"));
    check("...and keeps the existing 'View / Edit Feedback' view/edit option", (await page.getByRole("link", { name: "View / Edit Feedback", exact: true }).count()) === 1 && (await page.getByRole("link", { name: "Give Feedback", exact: true }).count()) === 0);
    const ctaText = await page.locator("main").locator("div", { has: page.getByTestId("feedback-submitted-indicator") }).last().innerText();
    check("English UI: the Project page feedback card contains no Greek text", !GREEK.test(ctaText), ctaText);
    const saved = await prisma.projectFeedback.findFirstOrThrow({ where: { projectId: p.id } });
    check("Persisted values are exactly what was entered", saved.deliverySpeedRating === 4 && saved.overallRating === 4 && saved.requirementsDelivered === true && saved.comments === COMMENT && saved.submittedByUserId === rp.id);

    console.log("\n=== 4. Successful update ===\n");
    await page.getByText(SUBMIT_TOAST).first().waitFor({ state: "detached", timeout: 30000 }).catch(() => {});
    await Promise.all([page.waitForURL((u) => u.pathname === feedbackPath, { timeout: 60000 }), page.getByRole("link", { name: "View / Edit Feedback", exact: true }).click()]);
    const updateBtn = page.getByRole("button", { name: "Update Feedback", exact: true });
    await updateBtn.waitFor({ timeout: 60000 });
    check("The form re-opens pre-filled with the submitted answers", await formPreserved(page));
    await row(page, QUESTIONS[0]).locator('input[type="radio"][value="1"]').click({ force: true });
    await Promise.all([page.waitForURL((u) => u.pathname === projectPath, { timeout: 60000 }), updateBtn.click()]);
    check("Successful update navigates to /projects/[projectId]", new URL(page.url()).pathname === projectPath);
    await page.getByText(UPDATE_TOAST).first().waitFor({ timeout: 15000 }).catch(() => {});
    const updToasts = await page.getByText(UPDATE_TOAST, { exact: true }).count();
    const subToasts = await page.getByText(SUBMIT_TOAST).count();
    check(`Toast "${UPDATE_TOAST}" is shown (not the first-submission text)`, updToasts > 0 && subToasts === 0, `update=${updToasts} submit=${subToasts}`);
    const after = await prisma.projectFeedback.findMany({ where: { projectId: p.id } });
    check("Update persisted on the SAME row (still one row, deliverySpeedRating 1)", after.length === 1 && after[0].id === saved.id && after[0].deliverySpeedRating === 1);
    await page.getByTestId("feedback-submitted-indicator").waitFor({ timeout: 30000 });
    check("CTA immediately reflects the update ('Last updated' timestamp)", (await page.getByTestId("feedback-submitted-indicator").innerText()).includes("Last updated:"));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["feedback", () => prisma.projectFeedback.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["obligations", () => prisma.projectFeedbackRequest.deleteMany({ where: { projectId: { in: ids.projects } } })],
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
    for (const [l, fn] of steps) { try { await fn(); } catch (e: any) { console.warn(`cleanup ${l} failed: ${String(e.message).split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 200)}`); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
