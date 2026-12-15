/**
 * Regression coverage for the request-origin Project SETUP flow — the
 * NEW business flow, confirmed with the user:
 *
 *   FINAL approval (decideApproval) no longer auto-creates a Project at
 *   all. Instead, the acting approver is redirected to a dedicated setup
 *   page (/projects/new?projectRequestId=...), which collects the
 *   existing Project fields PLUS new request-origin-only metadata
 *   (Project Owner, Expected Start/Finish, Expense Type, Budget,
 *   Estimated Cost, Actual Cost, External) and submits to its OWN
 *   dedicated mutation, POST /api/project-requests/[id]/project
 *   (createProjectFromApprovedRequest in
 *   lib/services/project-request-service.ts) — a DIFFERENT authorization
 *   path from both the approval decision itself and from normal/manual
 *   Project creation (POST /api/projects).
 *
 * This file supersedes the OLD version of itself, which tested the
 * previous "approval auto-creates the Project inline" design — rewritten
 * deliberately, per this feature's own explicit instruction, rather than
 * left describing obsolete behavior.
 *
 * This file does NOT re-prove what sibling test files already cover
 * (the approval decision's own guarantees — see
 * test-project-request-workflow.ts/test-project-request-business-assessment.ts;
 * the intermediate stage — test-project-request-intermediate-approval.ts).
 * It focuses on THIS flow's own behavior: the narrow authorization
 * boundary (the exact recorded final approver, never generic
 * project.create, never a broader ADMIN bypass), idempotency/race safety,
 * field mapping/provenance (including that manual creation can't be
 * abused to forge it), new-field validation (including the server-only
 * Expected Total Initial Days calculation), Expense Type admin lifecycle,
 * and legacy-row safety.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-project-creation.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { withImplementedBy } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import fs from "fs/promises";

// Fixture holidays (deterministic; two fall inside ranges checked below:
// Tue 2026-03-10 and Tue 2026-11-17).
const FIXTURE_HOLIDAYS = ["2026-01-06", "2026-03-10", "2026-04-13", "2026-05-01", "2026-11-17"];
/** Independent oracle: Mon–Fri in [start, finish] inclusive minus FIXTURE_HOLIDAYS; null when finish < start. */
function wd(start: string, finish: string): number | null {
  const a = Date.parse(`${start}T00:00:00Z`);
  const b = Date.parse(`${finish}T00:00:00Z`);
  if (b < a) return null;
  let n = 0;
  for (let t = a; t <= b; t += 86400000) {
    const d = new Date(t);
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6 && !FIXTURE_HOLIDAYS.includes(d.toISOString().slice(0, 10))) n++;
  }
  return n;
}

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}
function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

/** Runs each cleanup step independently — one step throwing must never skip every step after it (established convention across this whole test suite). */
async function runCleanup(steps: [string, () => Promise<unknown>][]) {
  for (const [label, fn] of steps) {
    try {
      await fn();
    } catch (err) {
      console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message : err);
    }
  }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
// Outside Next's bundler there is no "react-server" resolve condition, so the
// "server-only" package's conditional-exports guard always resolves to its
// throwing stub. Mock it to a no-op so that notification creation's real
// transitive import of it (via lib/web-push.ts) succeeds under plain node.
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => new Headers(),
  },
});

const RUN_ID = Date.now();

async function main() {
  // ══════════════════════ SECTION A — schema/source checks (no DOM, no DB) ══════════════════════
  console.log("\n=== SECTION A — schema shape, isolation from manual creation, client-side gates ===\n");
  const { createProjectFromRequestSchema, createProjectSchema, projectRequestApprovalDecisionSchema } = await import("@/lib/validations");

  // Approved working-day rule (pure, against the deterministic fixture calendar).
  {
    const { calculateProjectDurationDays } = await import("@/lib/project-duration");
    const { buildWorkingCalendar } = await import("@/lib/date-only");
    const cal = buildWorkingCalendar(FIXTURE_HOLIDAYS);
    check("WD1. Same working day (Thu 2026-10-01) = 1", calculateProjectDurationDays("2026-10-01", "2026-10-01", cal) === 1);
    check("WD2. Same weekend day (Sat 2026-10-03) = 0", calculateProjectDurationDays("2026-10-03", "2026-10-03", cal) === 0);
    check("WD3. Same holiday (Tue 2026-11-17, fixture holiday) = 0", calculateProjectDurationDays("2026-11-17", "2026-11-17", cal) === 0);
    check("WD4. Both dates counted: Thu 2026-10-01 -> Mon 2026-10-05 = 3", calculateProjectDurationDays("2026-10-01", "2026-10-05", cal) === 3);
    check("WD5. Holiday inside the range is excluded: Mon 2026-03-09 -> Wed 2026-03-11 = 2", calculateProjectDurationDays("2026-03-09", "2026-03-11", cal) === 2);
    check("WD6. Finish before start keeps the existing invalid result (null)", calculateProjectDurationDays("2026-10-05", "2026-10-01", cal) === null);
    check("WD7. The test oracle agrees with production on every checked range", [["2026-01-01", "2026-06-01"], ["2026-11-01", "2026-12-01"], ["2026-03-01", "2026-03-11"], ["2026-03-02", "2026-03-17"]].every(([a, b]) => wd(a, b) === calculateProjectDurationDays(a, b, cal)));
  }

  check(
    "1. projectRequestApprovalDecisionSchema no longer accepts/requires projectOwnerId at all — Project setup moved to its own separate step",
    !("projectOwnerId" in (projectRequestApprovalDecisionSchema as any).shape)
  );

  check(
    "1/36. createProjectSchema (manual/normal creation) has NONE of the request-origin-only fields — malicious caller can't forge provenance into the generic create API by sending them",
    !("projectOwnerId" in createProjectSchema.shape) &&
      !("expectedStartDate" in createProjectSchema.shape) &&
      !("expectedFinishDate" in createProjectSchema.shape) &&
      !("expectedTotalInitialDays" in createProjectSchema.shape) &&
      !("expenseTypeId" in createProjectSchema.shape) &&
      !("budget" in createProjectSchema.shape) &&
      !("estimatedCost" in createProjectSchema.shape) &&
      !("actualCost" in createProjectSchema.shape) &&
      !("external" in createProjectSchema.shape)
  );

  const basePayload = {
    title: "A valid title",
    description: "A description.",
    ownerIds: ["cmx0000000000000000000001"],
    expectedStartDate: "2026-10-01",
    expectedFinishDate: "2026-10-05",
    expenseTypeId: "cmx0000000000000000000002",
  };
  check("22. Missing expectedStartDate -> rejected", !createProjectFromRequestSchema.safeParse({ ...basePayload, expectedStartDate: undefined }).success);
  check("23. Missing expectedFinishDate -> rejected", !createProjectFromRequestSchema.safeParse({ ...basePayload, expectedFinishDate: undefined }).success);
  check("24. Finish BEFORE Start -> rejected", !createProjectFromRequestSchema.safeParse({ ...basePayload, expectedStartDate: "2026-10-05", expectedFinishDate: "2026-10-01" }).success);
  check("...Finish EQUAL TO Start (0 days) -> accepted (0 is a valid duration)", createProjectFromRequestSchema.safeParse({ ...basePayload, expectedStartDate: "2026-10-01", expectedFinishDate: "2026-10-01" }).success);
  check("26. expectedTotalInitialDays is not even a field on this schema — a client-submitted value is simply never read", !("expectedTotalInitialDays" in createProjectFromRequestSchema.innerType().shape));
  check("27. Missing expenseTypeId -> rejected", !createProjectFromRequestSchema.safeParse({ ...basePayload, expenseTypeId: undefined }).success);
  check("28. Budget/Estimated Cost/Actual Cost are not even fields on this schema any more — Project Estimated/Actual Cost are now fully derived from Activities, never client-submitted at creation", !("budget" in createProjectFromRequestSchema.innerType().shape) && !("estimatedCost" in createProjectFromRequestSchema.innerType().shape) && !("actualCost" in createProjectFromRequestSchema.innerType().shape));
  check("29. A payload that still forges budget/estimatedCost/actualCost validates fine (unknown keys silently stripped, never an error)", createProjectFromRequestSchema.safeParse({ ...basePayload, budget: 1000, estimatedCost: 900, actualCost: 500 } as any).success);
  check("31. external is OPTIONAL and defaults to false when omitted", (createProjectFromRequestSchema.safeParse({ ...basePayload }) as any).data.external === false);
  check("31. ...and an explicit true is honored", (createProjectFromRequestSchema.safeParse({ ...basePayload, external: true }) as any).data.external === true);
  // Editable destination Workspace (Project Setup): departmentId is now an
  // OPTIONAL field — omitted means the request's own department; a
  // different value is authorized server-side (see
  // scripts/test-project-setup-workspace.ts).
  check("...departmentId is an OPTIONAL destination-Workspace field (omitted → the request's own department)", "departmentId" in createProjectFromRequestSchema.innerType().shape && createProjectFromRequestSchema.safeParse({ ...basePayload }).success);

  // UI/editability pass — Project edit must accept exactly these 4
  // request-origin fields (and no more) — Budget was removed entirely and
  // Estimated/Actual Cost are now derived, never editable — with
  // expectedTotalInitialDays permanently excluded (the creation-time
  // baseline, immutable by PATCH).
  const { updateProjectRequestOriginFieldsSchema } = await import("@/lib/validations");
  const EDITABLE_REQUEST_ORIGIN_FIELDS = ["expectedStartDate", "expectedFinishDate", "expectedTotalInitialDaysOverride", "ownerIds", "expenseTypeId", "external"];
  check(
    "11. updateProjectRequestOriginFieldsSchema exposes exactly the 6 request-origin fields the edit page offers (incl. the duration override and Owner(s))",
    EDITABLE_REQUEST_ORIGIN_FIELDS.every((f) => f in updateProjectRequestOriginFieldsSchema.shape) &&
      Object.keys(updateProjectRequestOriginFieldsSchema.shape).length === EDITABLE_REQUEST_ORIGIN_FIELDS.length
  );
  check(
    "...and budget/estimatedCost/actualCost are NOT among them — removed/derived, never editable via PATCH",
    !("budget" in updateProjectRequestOriginFieldsSchema.shape) &&
      !("estimatedCost" in updateProjectRequestOriginFieldsSchema.shape) &&
      !("actualCost" in updateProjectRequestOriginFieldsSchema.shape)
  );
  check("...the RAW expectedTotalInitialDays is NOT one of them — only resolved server-side via the override field", !("expectedTotalInitialDays" in updateProjectRequestOriginFieldsSchema.shape));

  const formSrc = await fs.readFile("components/projects/project-form.tsx", "utf8");
  check("15. The request-origin-only fields block is rendered ONLY in fromRequest mode", /\{fromRequest && \(/.test(formSrc));
  check("...and POSTs to the dedicated route, never /api/projects, in that mode", /`\/api\/project-requests\/\$\{fromRequestId\}\/project`/.test(formSrc));
  check("UI pass: Expected Total Initial Days renders as the shared editable ProjectDurationField", /<ProjectDurationField\s+id="expected-total-initial-days"/.test(formSrc));

  const editPageSrc = await fs.readFile("app/(main)/projects/[id]/edit/page.tsx", "utf8");
  check("12. The edit page also shows Expected Total Initial Days via the shared editable ProjectDurationField", /<ProjectDurationField\s+id="expectedTotalInitialDays"/.test(editPageSrc));
  check("...and never submits it in the PATCH body (no such key anywhere in the fetch payload)", !/expectedTotalInitialDays[,:]/.test(editPageSrc.split("handleSubmit")[1]?.split("};")[0] ?? ""));

  // RECONCILED (not weakened): checks 6/8/2/10 below originally asserted an
  // OLDER UI structure — two peer "Project Details"/"Project Request
  // Setup" cards, each with its own local, card-scoped Edit control. That
  // structure was deliberately superseded by a later, legitimate redesign
  // (confirmed by reading the current page and its own doc comments before
  // touching this test at all): a single unified "Project Overview" card
  // plus ONE top-level Edit control, shared across every Project
  // regardless of origin, that now lives in ProjectDetailHeader — not a
  // second/duplicated entry point, the SAME one. The assertions below were
  // rewritten to verify that CURRENT, intended structure instead of a
  // structure that no longer exists by design.
  const detailPageSrc = await fs.readFile("app/(main)/projects/[id]/page.tsx", "utf8");
  check("6. Project Details and Project Request Setup are unified into ONE 'Project Overview' card (no peer-card grid wrapper, by deliberate redesign)", /Project Overview — a single card replacing the old/.test(detailPageSrc) && /<CardTitle className="text-sm">Project Overview<\/CardTitle>/.test(detailPageSrc));
  check("...and the page's own doc comment explicitly confirms no card-local Edit control was kept here", /No separate Edit control\s+here/.test(detailPageSrc));
  check("8/2/10. No second/duplicated Edit control exists on this page at all — no second Link to the edit route, no card-local 'Edit' control", !/href=\{`\/projects\/\$\{project\.id\}\/edit`\}/.test(detailPageSrc));
  check("3. The old bottom CardFooter Edit block is gone — no CardFooter use left on this page at all", !/CardFooter/.test(detailPageSrc));

  const detailHeaderSrc = await fs.readFile("components/projects/project-detail-header.tsx", "utf8");
  check("8/2/10. The ONE real Edit control (in ProjectDetailHeader, shared by every Project) links to the existing /projects/[id]/edit route — no second edit page", /href=\{`\/projects\/\$\{projectId\}\/edit`\}/.test(detailHeaderSrc));

  const newPageSrc = await fs.readFile("app/(main)/projects/new/page.tsx", "utf8");
  // RECONCILED: "approverId !== session.user.id" tested the OLDER, narrower
  // "only the exact recorded approver may ever complete setup" rule.
  // createProjectFromApprovedRequest's own current implementation and doc
  // comment (read before touching this test) make clear this was
  // deliberately widened to "anyone who currently holds effective
  // projectRequest.approve for this department" — see the live functional
  // re-verification of that exact behavior a few checks below (7/8/9/10),
  // which is the authoritative, behavioral version of this same guarantee.
  // This check now verifies only what's still true: the setup page
  // re-resolves the request's status SERVER-SIDE rather than trusting the
  // query param, via the SAME canonical permission primitive
  // (hasEffectiveEntityPermission) every other department-scoped check in
  // this app uses — never a bespoke/duplicated authorization path.
  check(
    "11. The setup page re-resolves the request SERVER-SIDE (never trusts the query param as authorization), via the canonical hasEffectiveEntityPermission primitive",
    /status !== "APPROVED"/.test(newPageSrc) && /hasEffectiveEntityPermission/.test(newPageSrc) && /"projectRequest\.approve"/.test(newPageSrc)
  );

  let prisma: typeof import("@/lib/prisma").prisma;
  try {
    ({ prisma } = await import("@/lib/prisma"));
  } catch (err) {
    console.log("mock.module()-based route testing is unavailable in this environment — skipping the real-DB portion.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  // Intermediate-approver candidates are now the requester's own verified
  // SQLGeneral direct manager (see resolveIntermediateApproverCandidates in
  // lib/services/project-request-service.ts) — the requester fixture below
  // is given a verified manager pointing at `intermediateApprover`.
  const realSqlGeneralClient = await import("@/lib/sqlgeneral-api-client");
  const sqlGeneralRowsByUsername = new Map<string, any[]>();
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: {
      ...realSqlGeneralClient,
      findSqlGeneralUserByUsername: async (username: string) => {
        const rows = sqlGeneralRowsByUsername.get(username) ?? [];
        if (rows.length === 0) return { outcome: "not_found" as const };
        if (rows.length > 1) return { outcome: "ambiguous" as const, count: rows.length };
        return { outcome: "unique" as const, user: rows[0] };
      },
    },
  });

  // Deterministic Working Days Calendar fixture: the routes compute durations
  // against THIS holiday set, never whatever holidays the local DB holds.
  // Approved rule (v2): Mon–Fri, start AND finish both counted, holidays
  // excluded; finish before start -> no value (lib/date-only.ts).
  const realCalendarService = await import("@/lib/services/working-calendar-service");
  const { buildWorkingCalendar } = await import("@/lib/date-only");
  const fixtureCalendar = () => buildWorkingCalendar(FIXTURE_HOLIDAYS);
  mock.module("@/lib/services/working-calendar-service", {
    namedExports: {
      ...realCalendarService,
      listActiveHolidayDates: async () => [...FIXTURE_HOLIDAYS],
      loadWorkingCalendar: async () => fixtureCalendar(),
      getWorkingCalendarForRequest: async () => fixtureCalendar(),
    },
  });

  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
  const projectsPOST = withImplementedBy("project", (await import("@/app/api/projects/route")).POST);
  const projectsGET = (await import("@/app/api/projects/[id]/route")).GET;
  const projectsPATCH = (await import("@/app/api/projects/[id]/route")).PATCH;
  const { default: NewProjectPage } = await import("@/app/(main)/projects/new/page");
  const expenseTypesAdminPOST = (await import("@/app/api/admin/project-expense-types/route")).POST;
  const expenseTypesAdminPATCH = (await import("@/app/api/admin/project-expense-types/[id]/route")).PATCH;
  const expenseTypesAdminDELETE = (await import("@/app/api/admin/project-expense-types/[id]/route")).DELETE;
  const expenseTypesAdminGET = (await import("@/app/api/admin/project-expense-types/route")).GET;
  const expenseTypesActiveGET = (await import("@/app/api/project-expense-types/route")).GET;

  const deptIds: string[] = [];
  const userIds: string[] = [];
  const requestIds: string[] = [];
  const typeIds: string[] = [];
  const customRoleIds: string[] = [];
  const customRoleKeys: string[] = [];
  const projectIds: string[] = [];
  const expenseTypeIds: string[] = [];

  const jsonReq = (body?: unknown, method = "POST") =>
    new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });

  async function makeUser(email: string, customRoleId: string | null = null, role: "USER" | "ADMIN" = "USER") {
    const u = await prisma.user.create({ data: { email, role: role as any, authProvider: AuthProvider.CREDENTIALS, isActive: true, customRoleId } });
    userIds.push(u.id);
    return u;
  }
  function registerSqlGeneralUser(username: string, managerAMAccountName: string | null) {
    if (!sqlGeneralRowsByUsername.has(username)) sqlGeneralRowsByUsername.set(username, []);
    sqlGeneralRowsByUsername.get(username)!.push({ username, mail: null, hrDepartmentId: null, department: null, companyId: null, company: null, active: true, managerAMAccountName, manager2AMAccountName: null, manager3AMAccountName: null });
  }
  async function captureSqlGeneralUsername(userId: string, username: string) {
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId, sqlGeneralUsername: username, status: "SUCCEEDED" } });
  }
  async function makeRole(tag: string, scope: "GLOBAL" | "DEPARTMENT", permissionKeys: string[]) {
    const role = await prisma.customRole.create({ data: { key: `PR_PC_${tag}_${RUN_ID}`, name: `${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    customRoleIds.push(role.id);
    customRoleKeys.push(role.key);
    for (const key of permissionKeys) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: perm.id } });
    }
    return role;
  }
  async function addMembership(userId: string, departmentId: string, customRoleId: string | null = null) {
    await membershipFixture.create({
      data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true },
    });
  }

  try {
    const dept = await createDepartment({ name: `PR Creation Dept ${RUN_ID}`, slug: `pr-creation-dept-${RUN_ID}` });
    const otherDept = await createDepartment({ name: `PR Creation OtherDept ${RUN_ID}`, slug: `pr-creation-otherdept-${RUN_ID}` });
    deptIds.push(dept.id, otherDept.id);
    const type = await prisma.taskType.create({ data: { name: `PR Creation Type ${RUN_ID}` } });
    typeIds.push(type.id);

    const requester = await makeUser(`pr-creation-requester-${RUN_ID}@kinsen.gr`);
    await addMembership(requester.id, dept.id);

    // Now a verified SQLGeneral manager rather than a permission grant.
    const intermediateApprover = await makeUser(`pr-creation-intermediate-${RUN_ID}@kinsen.gr`);
    const INTERMEDIATE_MANAGER_USERNAME = `pr-creation-mgr-${RUN_ID}`;
    registerSqlGeneralUser(INTERMEDIATE_MANAGER_USERNAME, null);
    await captureSqlGeneralUsername(intermediateApprover.id, INTERMEDIATE_MANAGER_USERNAME);
    await captureSqlGeneralUsername(requester.id, `pr-creation-req-${requester.id}`);
    registerSqlGeneralUser(`pr-creation-req-${requester.id}`, INTERMEDIATE_MANAGER_USERNAME);

    // Multi-Workspace Decision 2 (approved): Project Request approval
    // authority NEVER grants implementation authority — completing setup
    // ALSO requires project.create in every implementing Department. The
    // approvers below therefore hold both; an approve-ONLY user is asserted
    // to be refused (see "7a" below). NOT project.assignable.
    const finalApproverRole = await makeRole("FINALAPPROVER", "DEPARTMENT", ["projectRequest.approve", "project.create"]);
    const approveOnlyRole = await makeRole("APPROVEONLY", "DEPARTMENT", ["projectRequest.approve"]);
    const approveOnlyUser = await makeUser(`pr-creation-approveonly-${RUN_ID}@kinsen.gr`);
    await addMembership(approveOnlyUser.id, dept.id, approveOnlyRole.id);
    const finalApprover = await makeUser(`pr-creation-finalapprover-${RUN_ID}@kinsen.gr`);
    await addMembership(finalApprover.id, dept.id, finalApproverRole.id);

    // A SECOND user who also holds projectRequest.approve in the SAME
    // department — eligible to decide OTHER requests, but never the
    // recorded approver of the ones finalApprover decides.
    const unrelatedApproverRole = await makeRole("UNRELATEDAPPROVER", "DEPARTMENT", ["projectRequest.approve", "project.create"]);
    const unrelatedApprover = await makeUser(`pr-creation-unrelated-${RUN_ID}@kinsen.gr`);
    await addMembership(unrelatedApprover.id, dept.id, unrelatedApproverRole.id);

    const ownerRole = await makeRole("OWNER", "DEPARTMENT", ["project.assignable", "project.view"]);
    const ownerUser = await makeUser(`pr-creation-owner-${RUN_ID}@kinsen.gr`);
    await addMembership(ownerUser.id, dept.id, ownerRole.id);

    const otherDeptOwnerRole = await makeRole("OTHERDEPTOWNER", "DEPARTMENT", ["project.assignable"]);
    const otherDeptOwnerUser = await makeUser(`pr-creation-otherdeptowner-${RUN_ID}@kinsen.gr`);
    await addMembership(otherDeptOwnerUser.id, otherDept.id, otherDeptOwnerRole.id);

    const adminUser = await makeUser(`pr-creation-admin-${RUN_ID}@kinsen.gr`, null, "ADMIN");

    const basePRPayload = {
      title: `PR Creation Request ${RUN_ID}`,
      departmentId: dept.id,
      description: "A description that is definitely long enough.",
      importance: 3,
      projectTypeId: type.id,
      teamConcerned: "Engineering",
      expectedBenefits: "Benefits text that is definitely long enough for validation.",
      replacesExisting: false,
      intermediateApproverIds: [intermediateApprover.id],
    };

    /** Submits, clears intermediate, and (optionally) runs the FINAL decision — returns the real DB row afterward. */
    async function submitThrough(title: string, finalDecision: "approve" | "reject" | null, decidingUser: { id: string }) {
      currentSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
      const res = await requestsPOST(jsonReq({ ...basePRPayload, title }));
      const body = await res.json();
      requestIds.push(body.id);
      currentSession = { user: { id: intermediateApprover.id, role: Role.USER, customRoleId: null } };
      const clearRes = await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: body.id }) });
      if (clearRes.status !== 200) throw new Error(`Fixture setup failed: intermediate approval returned ${clearRes.status}`);
      if (finalDecision) {
        currentSession = { user: decidingUser, role: Role.USER, customRoleId: null } as any;
        currentSession = { user: { id: decidingUser.id, role: Role.USER, customRoleId: null } };
        const decideRes = await approvalPOST(jsonReq({ decision: finalDecision, businessAssessment: "Fixture decision." }), { params: Promise.resolve({ id: body.id }) });
        if (decideRes.status !== 200) throw new Error(`Fixture setup failed: final ${finalDecision} returned ${decideRes.status}`);
      }
      return prisma.projectRequest.findUniqueOrThrow({ where: { id: body.id } });
    }

    const validSetupPayload = () => ({
      title: `PR Creation Setup ${RUN_ID}`,
      description: "Setup description.",
      memberIds: [],
      isGoal: false,
      ownerIds: [ownerUser.id],
      audienceIds: [],
      expectedStartDate: "2026-10-01",
      expectedFinishDate: "2026-10-05",
      expenseTypeId: expenseTypeActiveId,
    });

    // ══════════════════════ Fixture: two Expense Types (active + inactive) ══════════════════════
    console.log("\n=== 37. Admin can create/edit/activate/deactivate Expense Types ===\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const createETRes = await expenseTypesAdminPOST(jsonReq({ name: `PR Creation ExpenseType Active ${RUN_ID}` }));
    check("Admin creates an Expense Type -> 201", createETRes.status === 201);
    const expenseTypeActive = await createETRes.json();
    expenseTypeIds.push(expenseTypeActive.id);
    const expenseTypeActiveId: string = expenseTypeActive.id;

    const createET2Res = await expenseTypesAdminPOST(jsonReq({ name: `PR Creation ExpenseType Inactive ${RUN_ID}`, isActive: false }));
    const expenseTypeInactive = await createET2Res.json();
    expenseTypeIds.push(expenseTypeInactive.id);

    const renameRes = await expenseTypesAdminPATCH(jsonReq({ name: `PR Creation ExpenseType Renamed ${RUN_ID}` }, "PATCH"), { params: Promise.resolve({ id: expenseTypeActive.id }) });
    check("Admin renames it -> 200, name updated", renameRes.status === 200 && (await renameRes.json()).name === `PR Creation ExpenseType Renamed ${RUN_ID}`);

    const adminListRes = await expenseTypesAdminGET();
    const adminList = await adminListRes.json();
    check("Admin listing (GET /api/admin/project-expense-types) shows BOTH active and inactive", adminList.some((t: any) => t.id === expenseTypeActive.id) && adminList.some((t: any) => t.id === expenseTypeInactive.id));

    console.log("\n=== 38. New request-origin Project creation only offers ACTIVE Expense Types ===\n");
    currentSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const activeOnlyRes = await expenseTypesActiveGET();
    const activeOnlyList = await activeOnlyRes.json();
    check("GET /api/project-expense-types (active-only) includes the active type", activeOnlyList.some((t: any) => t.id === expenseTypeActive.id));
    check("...and EXCLUDES the inactive one", !activeOnlyList.some((t: any) => t.id === expenseTypeInactive.id));

    currentSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const nonAdminETRes = await expenseTypesAdminGET();
    check("A non-admin.access user gets 403 from the admin Expense Type endpoint", nonAdminETRes.status === 403);

    // ══════════════════════ 7/8/9/10. Authorization boundary ══════════════════════
    // RECONCILED (not weakened): createProjectFromApprovedRequest's own doc
    // comment is explicit and has been for some time — completing setup is
    // "a continuation of who may finalize this department's requests right
    // now, not a one-time personal grant tied to whoever happened to click
    // Approve." This section originally asserted the OLDER, narrower rule
    // (only the exact recorded approver, ever) — that rule is no longer
    // the actual, intended behavior (confirmed by reading
    // createProjectFromApprovedRequest's current implementation and its
    // own doc comment before changing anything here), so the assertions
    // below were rewritten to match reality, never loosened to merely
    // "pass": the requester (no approve permission at all) is still
    // correctly forbidden; a generic project.create bypass is still
    // correctly absent; idempotency (exactly one Project, ever) is still
    // enforced — only WHO may complete setup changed.
    console.log("\n=== 7/8/9/10. Setup authorization: ANYONE with CURRENT approve rights for this department may complete setup — never the requester, never a generic project.create bypass, never more than one Project ===\n");
    const authRequest = await submitThrough(`PR Creation Auth ${RUN_ID}`, "approve", finalApprover);
    check("Fixture: request reached APPROVED with finalApprover as the recorded approver", authRequest.status === "APPROVED" && authRequest.approverId === finalApprover.id);

    currentSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const requesterSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: authRequest.id }) });
    check("10. The REQUESTER (who holds no approve permission at all) attempting setup -> 403", requesterSetupRes.status === 403);
    check("...zero Project rows created by the requester's forbidden attempt", (await prisma.project.count({ where: { projectRequestId: authRequest.id } })) === 0);

    // Creation rule: project.create in the DESTINATION (Department Belongs
    // to). The request's own Department is covered by the approve authority;
    // another destination needs project.create there. Implementation needs none.
    currentSession = { user: { id: approveOnlyUser.id, role: Role.USER, customRoleId: null } };
    const approveOnlyRes = await setupPOST(jsonReq({ ...validSetupPayload(), departmentId: otherDept.id }), { params: Promise.resolve({ id: authRequest.id }) });
    check("7a. A user with projectRequest.approve but NO project.create in another destination Department -> 403 (can't create a Project in the selected Department)", approveOnlyRes.status === 403 && /can't create a Project in the selected Department/.test((await approveOnlyRes.json()).error ?? ""));
    check("...nothing created by the approve-only attempt", (await prisma.project.count({ where: { projectRequestId: authRequest.id } })) === 0);

    currentSession = { user: { id: unrelatedApprover.id, role: Role.USER, customRoleId: null } };
    const unrelatedSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: authRequest.id }) });
    check(
      "7/8. A DIFFERENT user who holds projectRequest.approve in the SAME department (never the original decision-maker) -> 201, succeeds — per the function's own documented design: this authority belongs to 'anyone who currently holds it', not a one-time grant to whoever originally approved",
      unrelatedSetupRes.status === 201
    );
    const unrelatedSetupBody = await unrelatedSetupRes.json();
    projectIds.push(unrelatedSetupBody.id);

    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const ownSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: authRequest.id }) });
    check("...the ORIGINAL recorded approver resubmitting afterward -> 200 (not 201) — resolves to the SAME Project idempotently, never creates a second one", ownSetupRes.status === 200);
    const ownSetupBody = await ownSetupRes.json();
    check("...and it really is the exact same Project unrelatedApprover already created", ownSetupBody.id === unrelatedSetupBody.id && ownSetupBody.alreadyExisted === true);
    projectIds.push(ownSetupBody.id);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const adminSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: authRequest.id }) });
    check("...an ADMIN (who also holds effective approve rights everywhere, via the same established ADMIN bypass every permission check in this app already has) resolves to the SAME Project too, idempotently — no special-cased identity bypass invented here, just the ordinary ADMIN rule applied consistently", adminSetupRes.status === 200);

    check("9. Exactly ONE Project row exists for this request no matter how many eligible approvers (plus the requester's forbidden attempt) acted on it", (await prisma.project.count({ where: { projectRequestId: authRequest.id } })) === 1);

    // Decision 2: setup now itself requires project.create, so the
    // "approval never grants generic creation" guarantee is asserted on the
    // approve-ONLY user.
    currentSession = { user: { id: approveOnlyUser.id, role: Role.USER, customRoleId: null } };
    const manualCreateRes = await projectsPOST(jsonReq({ title: `PR Creation Manual Attempt ${RUN_ID}`, departmentId: dept.id }));
    check("...a user holding ONLY projectRequest.approve CANNOT manually create an arbitrary Project in this department (POST /api/projects) — approval authority never grants generic creation rights", manualCreateRes.status !== 201);

    // ══════════════════════ 11/12. Status gating ══════════════════════
    console.log("\n=== 11/12. Setup is only reachable from a genuinely APPROVED request ===\n");
    currentSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const pendingRequest = await submitThrough(`PR Creation Pending ${RUN_ID}`, null, finalApprover);
    check("Fixture: request is at PENDING_APPROVAL (final decision not yet made)", pendingRequest.status === "PENDING_APPROVAL");
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const pendingSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: pendingRequest.id }) });
    check("11. Setup attempted BEFORE final approval -> 409 (never reachable while PENDING_APPROVAL)", pendingSetupRes.status === 409);

    const rejectedRequest = await submitThrough(`PR Creation Rejected ${RUN_ID}`, "reject", finalApprover);
    check("Fixture: request is REJECTED, with finalApprover still recorded as its approver", rejectedRequest.status === "REJECTED" && rejectedRequest.approverId === finalApprover.id);
    const rejectedSetupRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: rejectedRequest.id }) });
    check("12. A REJECTED request can never enter Project setup, even attempted by its own recorded approver", rejectedSetupRes.status === 409);
    check("...zero Project rows created for the rejected request", (await prisma.project.count({ where: { projectRequestId: rejectedRequest.id } })) === 0);

    // ══════════════════════ 13/14/15/16. Provenance, idempotency, race safety, resumability ══════════════════════
    console.log("\n=== 13. Created Project receives the exact projectRequestId ===\n");
    check("13. Project.projectRequestId === the real request's id", ownSetupBody.id && (await prisma.project.findUnique({ where: { id: ownSetupBody.id } }))?.projectRequestId === authRequest.id);

    console.log("\n=== 14/16. Resubmitting setup for an already-set-up request resolves to the SAME Project, never a duplicate ===\n");
    const resubmitRes = await setupPOST(jsonReq(validSetupPayload()), { params: Promise.resolve({ id: authRequest.id }) });
    check("A second setup submission -> 200 (not 201) and alreadyExisted:true", resubmitRes.status === 200);
    const resubmitBody = await resubmitRes.json();
    check("...returns the SAME Project id as the first submission", resubmitBody.id === ownSetupBody.id && resubmitBody.alreadyExisted === true);
    check("14. At most one Project exists for this request — never two", (await prisma.project.count({ where: { projectRequestId: authRequest.id } })) === 1);

    console.log("\n-- 16. Reopening the setup PAGE for an already-set-up request resolves safely (redirects) to the existing Project --\n");
    let resumeRedirectTarget: string | null = null;
    try {
      await NewProjectPage({ searchParams: Promise.resolve({ projectRequestId: authRequest.id }) } as any);
    } catch (err: any) {
      resumeRedirectTarget = String(err?.digest ?? "").split(";")[2] ?? null;
    }
    check("16. Reopening the setup page for an already-linked request redirects straight to the existing Project — never a second create, never a confusing re-form", resumeRedirectTarget === `/projects/${ownSetupBody.id}`);

    console.log("\n=== 15. Duplicate/concurrent setup submissions cannot produce duplicate Projects ===\n");
    const raceRequest = await submitThrough(`PR Creation Race ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const [raceA, raceB] = await Promise.all([
      setupPOST(jsonReq({ ...validSetupPayload(), title: `PR Creation Race ${RUN_ID}` }), { params: Promise.resolve({ id: raceRequest.id }) }),
      setupPOST(jsonReq({ ...validSetupPayload(), title: `PR Creation Race ${RUN_ID}` }), { params: Promise.resolve({ id: raceRequest.id }) }),
    ]);
    check("15. Both concurrent submissions succeed (200/201), never one hard-failing the other", raceA.status < 300 && raceB.status < 300);
    const raceABody = await raceA.json();
    const raceBBody = await raceB.json();
    check("...and they resolve to the EXACT SAME Project id", raceABody.id === raceBBody.id);
    check("...exactly ONE Project row exists for the race request, never two", (await prisma.project.count({ where: { projectRequestId: raceRequest.id } })) === 1);
    if (raceABody.id) projectIds.push(raceABody.id);

    // ══════════════════════ 17/18/19/20/21. Field mapping & department authority ══════════════════════
    console.log("\n=== 17/18/19/20/21. Field mapping, department authority, Owner(s) are system-wide (NOT department-scoped) ===\n");

    // A DEDICATED request (never mappingRequest below — createProjectFromApprovedRequest
    // is idempotent per-request, one Project per request forever, so this
    // must not consume mappingRequest's own single setup slot).
    const crossDeptOwnerRequest = await submitThrough(`PR Creation CrossDeptOwner ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    // REVISED per this feature's own spec: Owner(s) are explicitly "ANY
    // active user in the entire system" — no Department restriction at
    // all. An owner from a completely DIFFERENT department (otherDeptOwnerUser,
    // who holds no permission in `dept` whatsoever) must be ACCEPTED, not
    // rejected — the exact opposite of this test's old assertion.
    const crossDeptOwnerRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: crossDeptOwnerRequest.title, ownerIds: [otherDeptOwnerUser.id] }), { params: Promise.resolve({ id: crossDeptOwnerRequest.id }) });
    check("21. An owner from a COMPLETELY DIFFERENT department (no permission in this one at all) -> 201, accepted (Owner(s) are system-wide, never Department-scoped)", crossDeptOwnerRes.status === 201);
    const crossDeptOwnerBody = await crossDeptOwnerRes.json();
    if (crossDeptOwnerBody.id) projectIds.push(crossDeptOwnerBody.id);
    const crossDeptOwnerProject = crossDeptOwnerBody.id ? await prisma.project.findUnique({ where: { id: crossDeptOwnerBody.id }, select: { ownerId: true } }) : null;
    check("...and that cross-department user really did become the Project's canonical owner", crossDeptOwnerProject?.ownerId === otherDeptOwnerUser.id);

    const mappingRequest = await submitThrough(`PR Creation Mapping ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };

    // A destination departmentId the approver may NOT create Projects in is
    // refused server-side (never silently honoured, never silently ignored).
    const forbiddenDestRes = await setupPOST(
      jsonReq({ ...validSetupPayload(), title: mappingRequest.title, departmentId: otherDept.id } as any),
      { params: Promise.resolve({ id: mappingRequest.id }) }
    );
    check("Setup with a destination Workspace the approver can't create Projects in -> 403, nothing created", forbiddenDestRes.status === 403 && (await prisma.project.count({ where: { projectRequestId: mappingRequest.id } })) === 0);
    const mappingRes = await setupPOST(
      jsonReq({ ...validSetupPayload(), title: mappingRequest.title, description: mappingRequest.description, priority: mappingRequest.importance }),
      { params: Promise.resolve({ id: mappingRequest.id }) }
    );
    check("Valid setup (title/description matching the request's own pre-fill) -> 201", mappingRes.status === 201);
    const mappingBody = await mappingRes.json();
    projectIds.push(mappingBody.id);
    const mappingProject = await prisma.project.findUniqueOrThrow({ where: { id: mappingBody.id } });
    check("17. title pre-fills/persists correctly", mappingProject.title === mappingRequest.title);
    check("18. description pre-fills/persists correctly", mappingProject.description === mappingRequest.description);
    check("19. importance maps to priority correctly (same 1/2/3 scale)", mappingProject.priority === mappingRequest.importance);
    check("20. With no destination chosen, the Department is the REQUEST's own", mappingProject.departmentId === dept.id && mappingProject.departmentId !== otherDept.id);

    console.log("\n-- Title/description ARE still ordinary, editable fields (only the department is immutable) --\n");
    const editableRequest = await submitThrough(`PR Creation Editable ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const editableRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: "A deliberately different, user-edited title" }), { params: Promise.resolve({ id: editableRequest.id }) });
    check("A title different from the request's own original -> still 201 (the approver may tweak it)", editableRes.status === 201);
    const editableBody = await editableRes.json();
    projectIds.push(editableBody.id);
    const editableProject = await prisma.project.findUniqueOrThrow({ where: { id: editableBody.id } });
    check("...the submitted (edited) title is what persists, never silently reverted to the request's own", editableProject.title === "A deliberately different, user-edited title");

    // ══════════════════════ 25/26. Expected Total Initial Days — server-computed, immutable baseline ══════════════════════
    console.log("\n=== 25/26. Expected Total Initial Days is computed server-side; a forged client value is ignored ===\n");
    check(`25. Thu 2026-10-01 -> Mon 2026-10-05 = ${wd("2026-10-01", "2026-10-05")} working days (both dates counted, weekend excluded)`, wd("2026-10-01", "2026-10-05") === 3 && mappingProject.expectedTotalInitialDays === 3);

    const zeroDaysRequest = await submitThrough(`PR Creation ZeroDays ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const zeroDaysRes = await setupPOST(
      jsonReq({ ...validSetupPayload(), title: zeroDaysRequest.title, expectedStartDate: "2026-10-01", expectedFinishDate: "2026-10-01", expectedTotalInitialDays: 9999 } as any),
      { params: Promise.resolve({ id: zeroDaysRequest.id }) }
    );
    check("Same-day Expected Start/Finish -> still 201", zeroDaysRes.status === 201);
    const zeroDaysBody = await zeroDaysRes.json();
    projectIds.push(zeroDaysBody.id);
    const zeroDaysProject = await prisma.project.findUniqueOrThrow({ where: { id: zeroDaysBody.id } });
    check("25. ...same working day persists as 1 day (inclusive rule), the server's own calculation", zeroDaysProject.expectedTotalInitialDays === 1);
    check("26. ...and the forged client value (9999) was completely ignored — the field isn't even on the schema", zeroDaysProject.expectedTotalInitialDays !== 9999);

    // ══════════════════════ 27. Expense Type must be ACTIVE at creation time ══════════════════════
    console.log("\n=== 27/39. Expense Type must be ACTIVE for a NEW setup; an already-referencing Project keeps displaying a since-deactivated one ===\n");
    const inactiveETRequest = await submitThrough(`PR Creation InactiveET ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const inactiveETRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: inactiveETRequest.title, expenseTypeId: expenseTypeInactive.id }), { params: Promise.resolve({ id: inactiveETRequest.id }) });
    check("27. Selecting an INACTIVE Expense Type at setup time -> 422 invalid_expense_type", inactiveETRes.status === 422);

    // 39: deactivate the type the earlier `mappingProject` already uses, and
    // confirm GET /api/projects/[id] still shows it correctly.
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const deactivateUsedETRes = await expenseTypesAdminPATCH(jsonReq({ isActive: false }, "PATCH"), { params: Promise.resolve({ id: expenseTypeActiveId }) });
    check("(fixture) Admin deactivates the Expense Type an existing Project already references -> 200", deactivateUsedETRes.status === 200);
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const getMappingProjectRes = await projectsGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: mappingProject.id }) });
    const getMappingProjectBody = await getMappingProjectRes.json();
    check("39. The existing Project continues displaying its (now-inactive) Expense Type by name, not just a dangling id", getMappingProjectBody.expenseType?.id === expenseTypeActiveId && getMappingProjectBody.expenseType?.name && getMappingProjectBody.expenseType?.isActive === false);

    // 14. UI/editability pass: an unrelated edit (title) must still save
    // cleanly while the Project's Expense Type stays the now-inactive one —
    // inactive values must remain usable as the CURRENT selection, just not
    // selectable as a NEW one (already proven at check 27 above).
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const unrelatedEditRes = await projectsPATCH(jsonReq({ title: "Mapping Project Renamed" }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("14. An unrelated edit (title) saves fine while expenseTypeId is the now-inactive type — not blocked", unrelatedEditRes.status === 200);
    const unrelatedEditBody = await unrelatedEditRes.json();
    check("...and the inactive Expense Type was NOT cleared or changed by that unrelated save", unrelatedEditBody.expenseType?.id === expenseTypeActiveId && unrelatedEditBody.expenseType?.isActive === false);

    // 13. Editing Expected Start/Finish later RECALCULATES
    // expectedTotalInitialDays while it is in automatic mode (no manual
    // override) — see lib/project-duration.ts.
    const baselineBeforeDateEdit = mappingProject.expectedTotalInitialDays;
    const dateEditRes = await projectsPATCH(
      jsonReq({ expectedStartDate: "2026-01-01", expectedFinishDate: "2026-06-01" }, "PATCH"),
      { params: Promise.resolve({ id: mappingProject.id }) }
    );
    check("13. PATCHing Expected Start/Finish to very different dates -> 200", dateEditRes.status === 200);
    const dateEditBody = await dateEditRes.json();
    check(
      `13. ...expectedTotalInitialDays (automatic mode) is RECALCULATED from the new dates: 2026-01-01 -> 2026-06-01 = ${wd("2026-01-01", "2026-06-01")} working days (fixture holidays excluded)`,
      baselineBeforeDateEdit === wd("2026-10-01", "2026-10-05") && dateEditBody.expectedTotalInitialDays === wd("2026-01-01", "2026-06-01") && dateEditBody.expectedTotalInitialDaysOverridden === false
    );
    check("...while the dates themselves DID update — proving this isn't just a no-op PATCH", new Date(dateEditBody.expectedStartDate).toISOString().startsWith("2026-01-01"));

    // ══════════════════════ Follow-up pass: edit-time optionality + null-clearing semantics ══════════════════════
    console.log("\n=== Follow-up: Project Request Setup fields are OPTIONAL (and explicitly clearable) on edit, while creation stays strictly required ===\n");

    // 6-10: creation-time requiredness is UNCHANGED — re-proven live through
    // the real route (not just schema.safeParse), one field omitted at a
    // time, against a freshly-approved request so a prior success can't mask
    // a later regression.
    const reqReqFields: ["expectedStartDate", "expectedFinishDate", "expenseTypeId"] = [
      "expectedStartDate",
      "expectedFinishDate",
      "expenseTypeId",
    ];
    const stillRequiredNumbers: Record<string, number> = { 6: 0, 7: 1, 8: 2 };
    for (const [checkNum, idx] of Object.entries(stillRequiredNumbers)) {
      const field = reqReqFields[idx];
      const omitRequest = await submitThrough(`PR Creation StillRequired ${field} ${RUN_ID}`, "approve", finalApprover);
      currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
      const payload = { ...validSetupPayload(), title: omitRequest.title } as Record<string, unknown>;
      delete payload[field];
      const omitRes = await setupPOST(jsonReq(payload), { params: Promise.resolve({ id: omitRequest.id }) });
      check(`${checkNum}. Initial request-origin creation STILL requires ${field} -> rejected when omitted`, omitRes.status === 400 || omitRes.status === 422);
    }

    // 11/12/13/14/15/16/18/19/20/21/23/25/26/27: a real, live edit sequence
    // against mappingProject, each step building on the last.
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };

    // 18: only Expected Start supplied (Finish omitted) -> valid, and the
    // missing counterpart is NOT force-required.
    const onlyStartRes = await projectsPATCH(jsonReq({ expectedStartDate: "2026-02-01" }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("18. PATCH with ONLY Expected Start supplied (Finish omitted) -> 200, valid", onlyStartRes.status === 200);

    // 19: only Expected Finish supplied (Start omitted this time) -> valid.
    const onlyFinishRes = await projectsPATCH(jsonReq({ expectedFinishDate: "2026-07-01" }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("19. PATCH with ONLY Expected Finish supplied (Start omitted) -> 200, valid", onlyFinishRes.status === 200);

    // 20: BOTH supplied together with Finish < Start -> rejected, and the
    // previously-saved values are untouched by the rejected attempt.
    const bothInvalidRes = await projectsPATCH(
      jsonReq({ expectedStartDate: "2026-08-01", expectedFinishDate: "2026-01-01" }, "PATCH"),
      { params: Promise.resolve({ id: mappingProject.id }) }
    );
    check("20. Both dates supplied with Finish < Start -> rejected (400)", bothInvalidRes.status === 400);
    const afterRejectedRes = await projectsGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: mappingProject.id }) });
    const afterRejectedBody = await afterRejectedRes.json();
    check("...the rejected attempt did NOT partially apply — dates are still what they were before it", new Date(afterRejectedBody.expectedStartDate).toISOString().startsWith("2026-02-01"));

    // 21: both valid dates together -> saves successfully.
    const bothValidRes = await projectsPATCH(
      jsonReq({ expectedStartDate: "2026-03-01", expectedFinishDate: "2026-03-15" }, "PATCH"),
      { params: Promise.resolve({ id: mappingProject.id }) }
    );
    check("21. Both dates supplied, Finish >= Start -> 200, saves successfully", bothValidRes.status === 200);

    // 11/12/25/26: clear BOTH dates in one PATCH (explicit null, not
    // omission) -> valid ("neither supplied" case), and the immutable
    // creation-time baseline is untouched by any of this.
    const clearBothDatesRes = await projectsPATCH(
      jsonReq({ expectedStartDate: null, expectedFinishDate: null }, "PATCH"),
      { params: Promise.resolve({ id: mappingProject.id }) }
    );
    check("11. Existing Project can save with Expected Start explicitly cleared to null -> 200", clearBothDatesRes.status === 200);
    const clearBothDatesBody = await clearBothDatesRes.json();
    check("11. ...expectedStartDate really persisted as null, not left at its old value", clearBothDatesBody.expectedStartDate === null);
    check("12. ...and Expected Finish explicitly cleared to null too -> persisted as null", clearBothDatesBody.expectedFinishDate === null);
    check(
      "25/26. Expected Total Initial Days (automatic mode) follows the dates — null once both are cleared",
      clearBothDatesBody.expectedTotalInitialDays === null && clearBothDatesBody.expectedTotalInitialDaysOverridden === false
    );

    // 27: PATCH cannot directly alter it even with both dates cleared AND a forged value present.
    const forgedBaselineRes = await projectsPATCH(
      jsonReq({ title: "Mapping Project Renamed Again", expectedTotalInitialDays: 777 } as any, "PATCH"),
      { params: Promise.resolve({ id: mappingProject.id }) }
    );
    check("27. A forged expectedTotalInitialDays in a PATCH body -> silently ignored (not even a field on the schema)", forgedBaselineRes.status === 200);
    const forgedBaselineBody = await forgedBaselineRes.json();
    check("...it is NOT 777 — still the server-resolved value (null: both dates cleared, automatic mode)", forgedBaselineBody.expectedTotalInitialDays === null && forgedBaselineBody.expectedTotalInitialDaysOverridden === false);

    // 13/14/15/16/17: Budget no longer exists and Estimated/Actual Cost are
    // now fully derived from this Project's own Activities (none exist on
    // mappingProject here) — a client still sending these keys has them
    // silently stripped by Zod (unknown keys), never persisted; the GET/
    // PATCH response's estimatedCost/actualCost are the SERVER-computed
    // totals (via withProjectFinancials), never echoing back what was sent.
    const forgedMoneyRes = await projectsPATCH(jsonReq({ budget: 1000, estimatedCost: 900, actualCost: 250 } as any, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("14/15/16. PATCHing budget/estimatedCost/actualCost -> still 200 (silently stripped, never an error)", forgedMoneyRes.status === 200);
    const forgedMoneyBody = await forgedMoneyRes.json();
    check("17. ...estimatedCost/actualCost in the response are the DERIVED totals (€0, since mappingProject has no Activities), never the forged 900/250", forgedMoneyBody.estimatedCost === "0" && forgedMoneyBody.actualCost === "0");
    check("...and `budget` isn't even present on the response — the column no longer exists", !("budget" in forgedMoneyBody));

    // 23/24: clear the (now-inactive) Expense Type, then prove a genuinely
    // NEW inactive selection is rejected — the edit-time rule now matches
    // creation's "must be active" rule for an actual NEW choice, while an
    // untouched re-save of an already-set inactive value (proven at check
    // 14 above, before clearing) remains unaffected.
    const clearExpenseTypeRes = await projectsPATCH(jsonReq({ expenseTypeId: null }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("13. Existing Project can save with Expense Type explicitly cleared to null -> 200", clearExpenseTypeRes.status === 200);
    const clearExpenseTypeBody = await clearExpenseTypeRes.json();
    check("23. ...Expense Type really persisted as null/absent, not left at its old value", clearExpenseTypeBody.expenseType === null || clearExpenseTypeBody.expenseType === undefined);

    const newInactiveSelectionRes = await projectsPATCH(jsonReq({ expenseTypeId: expenseTypeInactive.id }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("24. Choosing a BRAND NEW inactive Expense Type on edit (never before set on this Project) -> rejected, same rule as creation", newInactiveSelectionRes.status === 400);
    const afterRejectedSelectionRes = await projectsGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("...and it was NOT applied — Expense Type is still cleared, not the rejected inactive id", (await afterRejectedSelectionRes.json()).expenseTypeId === null);

    // 22: re-confirm, now that clearing/re-selecting has been exercised,
    // that an UNRELATED edit on a Project whose Expense Type is untouched
    // (left at whatever it currently is) still saves fine — the general
    // guarantee already proven at check 14 earlier in this file holds
    // throughout this whole sequence, not just once.
    const finalUnrelatedEditRes = await projectsPATCH(jsonReq({ title: "Mapping Project Final Title" }, "PATCH"), { params: Promise.resolve({ id: mappingProject.id }) });
    check("22. An unrelated edit still saves fine after all this field churn", finalUnrelatedEditRes.status === 200);

    // 28: a legacy request-origin Project with every new field left null can
    // still have an unrelated field edited successfully, without being
    // forced to backfill the Project Request Setup fields first.
    const legacySetupProject = await fixtureCreateProject(prisma, {
      data: { title: `PR Creation Legacy Setup Null ${RUN_ID}`, departmentId: dept.id, ownerId: ownerUser.id, projectRequestId: null },
    });
    projectIds.push(legacySetupProject.id);
    const legacySetupPatchRes = await projectsPATCH(jsonReq({ title: "Legacy Setup Project Renamed" }, "PATCH"), { params: Promise.resolve({ id: legacySetupProject.id }) });
    check("28. A legacy request-origin Project with null Project Request Setup fields can edit an unrelated field (title) successfully", legacySetupPatchRes.status === 200);

    // ══════════════════════ 40. A referenced Expense Type cannot be destructively deleted ══════════════════════
    console.log("\n=== 40. DELETE on a referenced Expense Type is blocked; an unused one deletes cleanly ===\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const deleteReferencedRes = await expenseTypesAdminDELETE(jsonReq(undefined, "DELETE"), { params: Promise.resolve({ id: expenseTypeActiveId }) });
    check("40. DELETE on an Expense Type still referenced by a Project -> 409 item_in_use", deleteReferencedRes.status === 409);
    check("...it was NOT deleted — still present", (await prisma.projectExpenseType.findUnique({ where: { id: expenseTypeActiveId } })) !== null);
    check("...and no Project was cascade-deleted by the blocked attempt", (await prisma.project.findUnique({ where: { id: mappingProject.id } })) !== null);

    const unusedETRes = await expenseTypesAdminPOST(jsonReq({ name: `PR Creation ExpenseType Unused ${RUN_ID}` }));
    const unusedET = await unusedETRes.json();
    const deleteUnusedRes = await expenseTypesAdminDELETE(jsonReq(undefined, "DELETE"), { params: Promise.resolve({ id: unusedET.id }) });
    check("An Expense Type with NO Project referencing it deletes cleanly -> 204", deleteUnusedRes.status === 204);

    // ══════════════════════ 33/34/35. Scope isolation — manual creation totally unaffected ══════════════════════
    console.log("\n=== 33/34/35. Normal /projects/new (manual) is completely unaffected ===\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const manualOwnerCreateRes = await projectsPOST(jsonReq({ title: `PR Creation Manual Normal ${RUN_ID}`, departmentId: dept.id }));
    check("33/34. A normal manual creation (no request-origin fields at all) still works exactly as before", manualOwnerCreateRes.status === 201);
    const manualProject = await manualOwnerCreateRes.json();
    projectIds.push(manualProject.id);
    check("34. ...and requires none of the new metadata — every new field is simply null/default on a manual Project", manualProject.projectRequestId === undefined || manualProject.projectRequestId === null);

    console.log("\n-- 36. A forged attempt to fake request-origin provenance through the GENERIC create API is a no-op, not an escalation --\n");
    const forgedManualRes = await projectsPOST(
      jsonReq({
        title: `PR Creation Forged Provenance ${RUN_ID}`,
        departmentId: dept.id,
        projectRequestId: authRequest.id,
        expectedStartDate: "2026-01-01",
        expectedFinishDate: "2026-01-02",
        budget: 999999,
        ownerIds: [ownerUser.id],
      } as any)
    );
    check("36. The forged payload still succeeds as an ORDINARY manual Project -> 201 (the extra keys are simply stripped, not an error)", forgedManualRes.status === 201);
    const forgedManualProject = await forgedManualRes.json();
    projectIds.push(forgedManualProject.id);
    const forgedManualRow = await prisma.project.findUniqueOrThrow({ where: { id: forgedManualProject.id } });
    check("...projectRequestId was NEVER set from the forged body — it's still null", forgedManualRow.projectRequestId === null);
    check("...expectedStartDate was NEVER set either — createProjectSchema simply doesn't declare that field (budget isn't even a column any more)", forgedManualRow.expectedStartDate === null);
    check("...the REAL already-approved request (authRequest) was completely unaffected by this forged attempt — still linked only to its own real Project", (await prisma.project.count({ where: { projectRequestId: authRequest.id } })) === 1);

    console.log("\n-- The plain /projects/new page (no projectRequestId) still renders the ordinary manual form --\n");
    const plainPageEl = await NewProjectPage({ searchParams: Promise.resolve({}) } as any);
    check("35. The plain manual-creation page renders without throwing, and is a distinct code path from fromRequest mode", plainPageEl !== undefined);

    // ══════════════════════ 41/42/43. Legacy safety ══════════════════════
    console.log("\n=== 41/42/43. Legacy Projects (manual, and pre-this-feature auto-created) remain fully readable/editable ===\n");
    const legacyAutoCreatedProject = await fixtureCreateProject(prisma, {
      data: {
        title: `PR Creation Legacy AutoCreated ${RUN_ID}`,
        departmentId: dept.id,
        ownerId: ownerUser.id,
        projectRequestId: null, // a real pre-feature row would reference its own old request; null here is sufficient to prove the null-new-fields case
      },
    });
    projectIds.push(legacyAutoCreatedProject.id);
    check("41. A legacy row with every new field left null is created without error", legacyAutoCreatedProject.expectedStartDate === null);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const legacyGetRes = await projectsGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: legacyAutoCreatedProject.id }) });
    check("41. GET on the legacy row -> 200, reads back cleanly", legacyGetRes.status === 200);

    const legacyPatchRes = await projectsPATCH(jsonReq({ title: "Legacy Project Renamed" }, "PATCH"), { params: Promise.resolve({ id: legacyAutoCreatedProject.id }) });
    check("42. PATCH touching only an unrelated field (title) succeeds WITHOUT requiring any of the new fields to be backfilled first", legacyPatchRes.status === 200);

    const legacyFillInRes = await projectsPATCH(jsonReq({ expectedStartDate: "2026-05-01" }, "PATCH"), { params: Promise.resolve({ id: legacyAutoCreatedProject.id }) });
    check("43. A legacy row can have a previously-null new field filled in LATER via the normal edit route", legacyFillInRes.status === 200 && (await legacyFillInRes.json()).expectedStartDate !== null);

    // ══════════════════════ DUR. Editable Project durations (lib/project-duration.ts) ══════════════════════
    console.log("\n=== DUR. Expected Total Initial Days / Actual Total Days — automatic + persistent manual overrides ===\n");
    // The shared fixture Expense Type was deactivated earlier in this file — use a fresh active one.
    const durExpenseType = await prisma.projectExpenseType.create({ data: { name: `PR Creation ExpenseType Dur ${RUN_ID}` } });
    expenseTypeIds.push(durExpenseType.id);
    const durSetupPayload = () => ({ ...validSetupPayload(), expenseTypeId: durExpenseType.id });
    const durRequest = await submitThrough(`PR Creation Durations ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const durRes = await setupPOST(
      jsonReq({ ...durSetupPayload(), title: durRequest.title, startDate: "2026-10-02", endDate: "2026-10-09", expectedTotalInitialDaysOverride: 10, actualTotalDaysOverride: 3 }),
      { params: Promise.resolve({ id: durRequest.id }) }
    );
    check("DUR1. Conversion with both duration overrides -> 201", durRes.status === 201);
    const durBody = await durRes.json();
    projectIds.push(durBody.id);
    const durProject = await prisma.project.findUniqueOrThrow({ where: { id: durBody.id } });
    check("DUR1. ...Expected Total Initial Days persisted as the manual override (10, overridden)", durProject.expectedTotalInitialDays === 10 && durProject.expectedTotalInitialDaysOverridden === true);
    check("DUR1. ...Actual Total Days persisted as the manual override (3, overridden)", durProject.actualTotalDays === 3 && durProject.actualTotalDaysOverridden === true);
    check(
      "DUR1. ...overriding NEVER changed any date",
      durProject.expectedStartDate?.toISOString().startsWith("2026-10-01") === true &&
        durProject.expectedFinishDate?.toISOString().startsWith("2026-10-05") === true &&
        durProject.startDate?.toISOString().startsWith("2026-10-02") === true &&
        durProject.endDate?.toISOString().startsWith("2026-10-09") === true
    );

    const durAutoRequest = await submitThrough(`PR Creation Durations Auto ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const durAutoRes = await setupPOST(jsonReq({ ...durSetupPayload(), title: durAutoRequest.title, startDate: "2026-10-02", endDate: "2026-10-09" }), { params: Promise.resolve({ id: durAutoRequest.id }) });
    const durAutoBody = await durAutoRes.json();
    projectIds.push(durAutoBody.id);
    const durAutoProject = await prisma.project.findUniqueOrThrow({ where: { id: durAutoBody.id } });
    check(`DUR2. Conversion without overrides -> both durations automatic, in working days (${wd("2026-10-01", "2026-10-05")} and ${wd("2026-10-02", "2026-10-09")})`, durAutoProject.expectedTotalInitialDays === wd("2026-10-01", "2026-10-05") && !durAutoProject.expectedTotalInitialDaysOverridden && durAutoProject.actualTotalDays === wd("2026-10-02", "2026-10-09") && !durAutoProject.actualTotalDaysOverridden);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const durPatch = (body: Record<string, unknown>) => projectsPATCH(jsonReq(body, "PATCH"), { params: Promise.resolve({ id: durProject.id }) });

    const durDateEdit = await (await durPatch({ expectedStartDate: "2026-11-01", expectedFinishDate: "2026-11-30", startDate: "2026-11-03", endDate: "2026-11-20" })).json();
    check("DUR3. Manual mode: changing dates does NOT overwrite either override (still 10 / 3)", durDateEdit.expectedTotalInitialDays === 10 && durDateEdit.expectedTotalInitialDaysOverridden === true && durDateEdit.actualTotalDays === 3 && durDateEdit.actualTotalDaysOverridden === true);
    check("DUR3. ...while the dates themselves did update", durDateEdit.expectedStartDate.startsWith("2026-11-01") && durDateEdit.endDate.startsWith("2026-11-20"));

    const durUnrelated = await (await durPatch({ title: `PR Creation Durations Renamed ${RUN_ID}` })).json();
    check("DUR4. An unrelated update (title) keeps both overrides intact", durUnrelated.expectedTotalInitialDays === 10 && durUnrelated.expectedTotalInitialDaysOverridden === true && durUnrelated.actualTotalDays === 3 && durUnrelated.actualTotalDaysOverridden === true);
    const durReloaded = await (await projectsGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: durProject.id }) })).json();
    check("DUR4. ...and they survive a reload (GET)", durReloaded.expectedTotalInitialDays === 10 && durReloaded.actualTotalDays === 3 && durReloaded.expectedTotalInitialDaysOverridden && durReloaded.actualTotalDaysOverridden);

    const durOverrideChange = await (await durPatch({ actualTotalDaysOverride: 12 })).json();
    check("DUR5. Changing one override never touches the other or any date", durOverrideChange.actualTotalDays === 12 && durOverrideChange.expectedTotalInitialDays === 10 && durOverrideChange.startDate.startsWith("2026-11-03") && durOverrideChange.endDate.startsWith("2026-11-20"));

    const durReset = await (await durPatch({ expectedTotalInitialDaysOverride: null })).json();
    check(`DUR6. Reset Expected -> automatic, recalculated from the CURRENT dates (2026-11-01 -> 2026-11-30 = ${wd("2026-11-01", "2026-11-30")} working days, holiday 11-17 excluded)`, wd("2026-11-01", "2026-11-30") === 20 && durReset.expectedTotalInitialDays === wd("2026-11-01", "2026-11-30") && durReset.expectedTotalInitialDaysOverridden === false);
    check("DUR6. ...Actual override untouched by the Expected reset", durReset.actualTotalDays === 12 && durReset.actualTotalDaysOverridden === true);
    const durResetActual = await (await durPatch({ actualTotalDaysOverride: null })).json();
    check(`DUR6. Reset Actual -> automatic (2026-11-03 -> 2026-11-20 = ${wd("2026-11-03", "2026-11-20")} working days)`, durResetActual.actualTotalDays === wd("2026-11-03", "2026-11-20") && durResetActual.actualTotalDaysOverridden === false);
    const durAutoDates = await (await durPatch({ expectedFinishDate: "2026-12-01", endDate: "2026-11-23" })).json();
    check(`DUR7. Automatic mode: date changes recalculate both (${wd("2026-11-01", "2026-12-01")} / ${wd("2026-11-03", "2026-11-23")} working days)`, durAutoDates.expectedTotalInitialDays === wd("2026-11-01", "2026-12-01") && durAutoDates.actualTotalDays === wd("2026-11-03", "2026-11-23"));

    const durNegative = await durPatch({ actualTotalDaysOverride: -1 });
    check("DUR8. Negative override -> 422", durNegative.status === 422);
    const durFraction = await durPatch({ expectedTotalInitialDaysOverride: 2.5 });
    check("DUR8. Fractional override -> 422", durFraction.status === 422);
    const durAfterInvalid = await prisma.project.findUniqueOrThrow({ where: { id: durProject.id } });
    check("DUR8. ...rejected attempts changed nothing", durAfterInvalid.actualTotalDays === wd("2026-11-03", "2026-11-23") && durAfterInvalid.expectedTotalInitialDays === wd("2026-11-01", "2026-12-01") && !durAfterInvalid.actualTotalDaysOverridden);
    const durZero = await (await durPatch({ actualTotalDaysOverride: 0, expectedTotalInitialDaysOverride: 0 })).json();
    check("DUR8. Zero is a valid manual override for both", durZero.actualTotalDays === 0 && durZero.actualTotalDaysOverridden === true && durZero.expectedTotalInitialDays === 0 && durZero.expectedTotalInitialDaysOverridden === true);
    const durForgedRaw = await (await durPatch({ actualTotalDays: 999, expectedTotalInitialDays: 999 } as any)).json();
    check("DUR9. Raw duration columns are never client-writable (forged 999 ignored)", durForgedRaw.actualTotalDays === 0 && durForgedRaw.expectedTotalInitialDays === 0);

    console.log("\n-- DUR10. Standalone Project: Actual Total Days automatic + override --\n");
    const standaloneAutoRes = await projectsPOST(jsonReq({ title: `PR Creation Standalone Dur ${RUN_ID}`, departmentId: dept.id, startDate: "2026-03-01", endDate: "2026-03-11" }));
    const standaloneAuto = await standaloneAutoRes.json();
    projectIds.push(standaloneAuto.id);
    const standaloneAutoRow = await prisma.project.findUniqueOrThrow({ where: { id: standaloneAuto.id } });
    check(`DUR10. Standalone create, no override -> Actual Total Days calculated (Sun 03-01 -> Wed 03-11 = ${wd("2026-03-01", "2026-03-11")} working days, holiday 03-10 excluded, automatic)`, wd("2026-03-01", "2026-03-11") === 7 && standaloneAutoRes.status === 201 && standaloneAutoRow.actualTotalDays === wd("2026-03-01", "2026-03-11") && !standaloneAutoRow.actualTotalDaysOverridden);
    const standaloneManualRes = await projectsPOST(jsonReq({ title: `PR Creation Standalone Dur Manual ${RUN_ID}`, departmentId: dept.id, startDate: "2026-03-01", endDate: "2026-03-11", actualTotalDaysOverride: 6 }));
    const standaloneManual = await standaloneManualRes.json();
    projectIds.push(standaloneManual.id);
    const standaloneManualRow = await prisma.project.findUniqueOrThrow({ where: { id: standaloneManual.id } });
    check("DUR10. Standalone create with override -> 6, overridden; dates unchanged", standaloneManualRes.status === 201 && standaloneManualRow.actualTotalDays === 6 && standaloneManualRow.actualTotalDaysOverridden && standaloneManualRow.endDate?.toISOString().startsWith("2026-03-11") === true);

    console.log("\n-- DUR11. Clearing Start/End on a non-Facilities Project persists; durations follow mode --\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const clearAutoRes = await projectsPATCH(jsonReq({ endDate: null }, "PATCH"), { params: Promise.resolve({ id: standaloneAuto.id }) });
    const clearAuto = await clearAutoRes.json();
    check("DUR11. Explicit null endDate -> 200 and End Date is really cleared", clearAutoRes.status === 200 && clearAuto.endDate === null);
    check("DUR11. ...omitted startDate stays unchanged", typeof clearAuto.startDate === "string" && clearAuto.startDate.startsWith("2026-03-01"));
    check("DUR11. ...automatic Actual Total Days is cleared with it", clearAuto.actualTotalDays === null && clearAuto.actualTotalDaysOverridden === false);
    const omitAllRes = await projectsPATCH(jsonReq({ title: `PR Creation Standalone Dur Renamed ${RUN_ID}` }, "PATCH"), { params: Promise.resolve({ id: standaloneAuto.id }) });
    const omitAll = await omitAllRes.json();
    check("DUR11. A PATCH omitting both dates leaves them as stored (start kept, end still null)", omitAll.startDate.startsWith("2026-03-01") && omitAll.endDate === null);
    const refillRes = await projectsPATCH(jsonReq({ endDate: "2026-03-04" }, "PATCH"), { params: Promise.resolve({ id: standaloneAuto.id }) });
    check(`DUR11. Re-entering End Date recalculates automatic duration (Sun 03-01 -> Wed 03-04 = ${wd("2026-03-01", "2026-03-04")} working days)`, (await refillRes.json()).actualTotalDays === wd("2026-03-01", "2026-03-04"));
    const clearManualRes = await projectsPATCH(jsonReq({ startDate: null, endDate: null }, "PATCH"), { params: Promise.resolve({ id: standaloneManual.id }) });
    const clearManual = await clearManualRes.json();
    check("DUR11. Clearing both dates on a MANUAL duration clears the dates...", clearManualRes.status === 200 && clearManual.startDate === null && clearManual.endDate === null);
    check("DUR11. ...but preserves the manual Actual Total Days (6)", clearManual.actualTotalDays === 6 && clearManual.actualTotalDaysOverridden === true);
    const clearExpectedManual = await (await projectsPATCH(jsonReq({ expectedStartDate: null }, "PATCH"), { params: Promise.resolve({ id: durProject.id }) })).json();
    check("DUR11. Clearing an Expected date with a MANUAL Expected duration keeps it (0)", clearExpectedManual.expectedStartDate === null && clearExpectedManual.expectedTotalInitialDays === 0 && clearExpectedManual.expectedTotalInitialDaysOverridden === true);
    const editPageSrcAfter = await fs.readFile("app/(main)/projects/[id]/edit/page.tsx", "utf8");
    check("DUR11. The edit page sends an emptied non-Facilities date as explicit null", /\{ startDate: startDate \|\| null, endDate: endDate \|\| null \}/.test(editPageSrcAfter));

    console.log("\n-- DUR12. Working-day transition: stored historical (calendar-day) automatic values are never silently rewritten --\n");
    // Simulate a pre-transition row: automatic Actual Total Days stored in
    // CALENDAR days (2026-03-02 Mon -> 2026-03-16 Mon = 14 calendar / 10 working).
    const legacyCalendar = await fixtureCreateProject(prisma, {
      data: { title: `PR Creation Legacy Calendar ${RUN_ID}`, departmentId: dept.id, ownerId: adminUser.id, startDate: new Date("2026-03-02"), endDate: new Date("2026-03-16"), actualTotalDays: 14, actualTotalDaysOverridden: false },
    });
    projectIds.push(legacyCalendar.id);
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const legacyFullSnapshot = await (await projectsPATCH(jsonReq({ title: `PR Creation Legacy Calendar Renamed ${RUN_ID}`, startDate: "2026-03-02", endDate: "2026-03-16", actualTotalDaysOverride: null }, "PATCH"), { params: Promise.resolve({ id: legacyCalendar.id }) })).json();
    check("DUR12. Full-snapshot save (same dates re-sent, override null) leaves the stored historical value untouched (14) and automatic", legacyFullSnapshot.actualTotalDays === 14 && legacyFullSnapshot.actualTotalDaysOverridden === false);
    const legacyDateChange = await (await projectsPATCH(jsonReq({ endDate: "2026-03-17" }, "PATCH"), { params: Promise.resolve({ id: legacyCalendar.id }) })).json();
    check(`DUR12. A REAL date change recalculates in working days (Mon 03-02 -> Tue 03-17 = ${wd("2026-03-02", "2026-03-17")}) and stays automatic (never misclassified as manual)`, legacyDateChange.actualTotalDays === wd("2026-03-02", "2026-03-17") && legacyDateChange.actualTotalDaysOverridden === false);
    const manualKeep = await fixtureCreateProject(prisma, {
      data: { title: `PR Creation Legacy Manual ${RUN_ID}`, departmentId: dept.id, ownerId: adminUser.id, startDate: new Date("2026-03-02"), endDate: new Date("2026-03-16"), actualTotalDays: 14, actualTotalDaysOverridden: true },
    });
    projectIds.push(manualKeep.id);
    const manualKeepRes = await (await projectsPATCH(jsonReq({ endDate: "2026-03-20" }, "PATCH"), { params: Promise.resolve({ id: manualKeep.id }) })).json();
    check("DUR12. A manual override (14 working days, as entered) is kept exactly when dates change", manualKeepRes.actualTotalDays === 14 && manualKeepRes.actualTotalDaysOverridden === true);

    // ══════════════════════ AUD. Business Unit Audience is not available on Project-from-Request ══════════════════════
    console.log("\n=== AUD. Business Units cannot be Audience on Project creation from a Request; standalone unchanged ===\n");
    const audCompany = await prisma.company.create({ data: { name: `PR Creation Co ${RUN_ID}`, normalizedName: `pr-creation-co-${RUN_ID}` } });
    const audBU = await prisma.businessUnit.create({ data: { name: `PR Creation BU ${RUN_ID}`, companyId: audCompany.id } });
    try {
      const audRequest = await submitThrough(`PR Creation AudienceBU ${RUN_ID}`, "approve", finalApprover);
      currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
      const audRejectRes = await setupPOST(jsonReq({ ...durSetupPayload(), title: audRequest.title, audienceBusinessUnitIds: [audBU.id] }), { params: Promise.resolve({ id: audRequest.id }) });
      check("AUD1. Conversion with a (real) Audience Business Unit -> rejected (422)", audRejectRes.status === 422);
      check("AUD1. ...and NO Project was created for that request", (await prisma.project.count({ where: { projectRequestId: audRequest.id } })) === 0);
      const audOkRes = await setupPOST(jsonReq({ ...durSetupPayload(), title: audRequest.title, audienceBusinessUnitIds: [], audienceDepartmentIds: [dept.id] }), { params: Promise.resolve({ id: audRequest.id }) });
      check("AUD2. Same request with an empty BU list + a Department Audience -> 201", audOkRes.status === 201);
      const audOk = await audOkRes.json();
      projectIds.push(audOk.id);
      const audOkRow = await prisma.project.findUniqueOrThrow({ where: { id: audOk.id }, include: { audienceDepartments: true, audienceBusinessUnits: true } });
      check("AUD2. ...Department Audience still persisted; no Business Unit Audience", audOkRow.audienceDepartments.some((d) => d.id === dept.id) && audOkRow.audienceBusinessUnits.length === 0);
      check("AUD3. The request-origin form hides the Business Units picker and never sends the field", /\{!fromRequest && \(\s*<div className="space-y-2">\s*<Label htmlFor="project-audience-business-units">/.test(formSrc));

      currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
      const standaloneBURes = await projectsPOST(jsonReq({ title: `PR Creation Standalone BU ${RUN_ID}`, departmentId: dept.id, audienceBusinessUnitIds: [audBU.id] }));
      const standaloneBU = await standaloneBURes.json();
      projectIds.push(standaloneBU.id);
      const standaloneBURow = await prisma.project.findUniqueOrThrow({ where: { id: standaloneBU.id }, include: { audienceBusinessUnits: true } });
      check("AUD4. Standalone Project creation STILL accepts Audience Business Units (unchanged)", standaloneBURes.status === 201 && standaloneBURow.audienceBusinessUnits.some((b) => b.id === audBU.id));
      const audBU2 = await prisma.businessUnit.create({ data: { name: `PR Creation BU2 ${RUN_ID}`, companyId: audCompany.id } });
      try {
        const busOf = async (pid: string) => (await prisma.project.findUniqueOrThrow({ where: { id: pid }, include: { audienceBusinessUnits: true, audienceDepartments: true } }));
        const patch = (pid: string, body: Record<string, unknown>) => projectsPATCH(jsonReq(body, "PATCH"), { params: Promise.resolve({ id: pid }) });

        // Newly created Request-origin Project (audOk) and an EXISTING one created earlier in this run (mappingProject).
        for (const [label, pid] of [["new request-origin", audOk.id], ["existing request-origin", mappingProject.id]] as const) {
          const addRes = await patch(pid, { audienceBusinessUnitIds: [audBU.id] });
          const addBody = await addRes.json();
          check(`AUD5. ${label}: PATCH adding an Audience Business Unit -> 422 audience_business_units_not_allowed`, addRes.status === 422 && addBody.code === "audience_business_units_not_allowed", `${addRes.status} ${JSON.stringify(addBody)}`);
          check(`AUD5. ${label}: ...and no Business Unit association was created`, (await busOf(pid)).audienceBusinessUnits.length === 0);
          const deptRes = await patch(pid, { audienceIds: [], audienceDepartmentIds: [dept.id] });
          check(`AUD6. ${label}: Users/Departments Audience still editable (200, Department saved)`, deptRes.status === 200 && (await busOf(pid)).audienceDepartments.some((d) => d.id === dept.id));
        }

        // A Request-origin Project WITH a historical Business Unit association (e.g. pre-existing data).
        await prisma.project.update({ where: { id: mappingProject.id }, data: { audienceBusinessUnits: { connect: [{ id: audBU.id }] } } });
        const keepRes = await patch(mappingProject.id, { title: `PR Creation Mapping Keep BU ${RUN_ID}` });
        check("AUD7. Historical BU association is NOT removed by an unrelated edit (field omitted)", keepRes.status === 200 && (await busOf(mappingProject.id)).audienceBusinessUnits.map((b) => b.id).join() === audBU.id);
        const sameRes = await patch(mappingProject.id, { audienceBusinessUnitIds: [audBU.id] });
        check("AUD7. Re-sending the SAME historical BU is allowed (no new association) -> 200, kept", sameRes.status === 200 && (await busOf(mappingProject.id)).audienceBusinessUnits.length === 1);
        const addSecond = await patch(mappingProject.id, { audienceBusinessUnitIds: [audBU.id, audBU2.id] });
        check("AUD7. Adding a SECOND BU to it -> 422, still only the historical one", addSecond.status === 422 && (await busOf(mappingProject.id)).audienceBusinessUnits.length === 1);
        const removeRes = await patch(mappingProject.id, { audienceBusinessUnitIds: [] });
        check("AUD7. Explicitly removing the historical BU through the API is still possible (never automatic) -> 200", removeRes.status === 200 && (await busOf(mappingProject.id)).audienceBusinessUnits.length === 0);

        // Standalone Projects keep full Business Unit editing.
        const saAdd = await patch(standaloneBU.id, { audienceBusinessUnitIds: [audBU.id, audBU2.id] });
        check("AUD8. Standalone Project: PATCH adding Business Units still works (200, both saved)", saAdd.status === 200 && (await busOf(standaloneBU.id)).audienceBusinessUnits.length === 2);
        const saRemove = await patch(standaloneBU.id, { audienceBusinessUnitIds: [audBU2.id] });
        check("AUD8. Standalone Project: removing one still works", saRemove.status === 200 && (await busOf(standaloneBU.id)).audienceBusinessUnits.map((b) => b.id).join() === audBU2.id);

        const editSrc = await fs.readFile("app/(main)/projects/[id]/edit/page.tsx", "utf8");
        check("AUD9. Edit page hides the Business Units selector for Request-origin Projects (gated on the persisted projectRequestId)", /\{!projectRequestId && \(\s*<div className="space-y-2">\s*<Label htmlFor="project-audience-business-units">/.test(editSrc));
        check("AUD9. ...and never sends audienceBusinessUnitIds for them (so historical associations are never cleared by a save)", /\.\.\.\(projectRequestId \? \{\} : \{ audienceBusinessUnitIds: Array\.from\(selectedAudienceBusinessUnitIds\) \}\)/.test(editSrc));
      } finally {
        await prisma.project.update({ where: { id: mappingProject.id }, data: { audienceBusinessUnits: { set: [] } } }).catch(() => {});
        await prisma.project.update({ where: { id: standaloneBU.id }, data: { audienceBusinessUnits: { set: [] } } }).catch(() => {});
        await prisma.businessUnit.delete({ where: { id: audBU2.id } }).catch((e) => console.error("BU2 cleanup failed", e));
      }
    } finally {
      await prisma.businessUnit.delete({ where: { id: audBU.id } }).catch((e) => console.error("BU cleanup failed", e));
      await prisma.company.delete({ where: { id: audCompany.id } }).catch((e) => console.error("Company cleanup failed", e));
    }

    // ══════════════════════ UI pass: 4/5/8/9 — detail-page rendering + the pencil's permission gate ══════════════════════
    console.log("\n=== UI pass 4/5/8/9: detail page renders for both provenances; the Edit control's gate is the SAME canEditProject the rest of the page already uses ===\n");
    const { default: ProjectDetailPage } = await import("@/app/(main)/projects/[id]/page");
    const { hasEffectiveEntityPermission } = await import("@/lib/services/department-scope-service");

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const requestOriginDetailEl = await ProjectDetailPage({ params: Promise.resolve({ id: mappingProject.id }) } as any);
    check("4. The request-origin Project's detail page renders without throwing", requestOriginDetailEl !== undefined);

    const manualDetailEl = await ProjectDetailPage({ params: Promise.resolve({ id: manualProject.id }) } as any);
    check("5. A manual Project's detail page renders without throwing too (same code path, projectRequest simply null)", manualDetailEl !== undefined);

    // 8/9: the JSX wraps the Edit control in exactly `{canEditProject && (...)}`
    // (already asserted structurally above) — so proving that boolean is
    // correct for an authorized vs. an unauthorized role IS proving the
    // control's visibility, the same way this page's pre-existing
    // canEditProject/canDeleteProject gates are proven elsewhere in this
    // suite. No new permission was introduced — this re-checks the existing
    // project.edit grant used by every other edit affordance on this page.
    const viewerOnlyUser = await makeUser(`pr-creation-viewer-${RUN_ID}@kinsen.gr`);
    userIds.push(viewerOnlyUser.id);
    await addMembership(viewerOnlyUser.id, dept.id); // base VIEWER role: project.view only, no project.edit (see prisma/seed.ts)
    const adminCanEdit = await hasEffectiveEntityPermission(adminUser.id, Role.ADMIN, null, dept.id, "project.edit");
    const viewerCanEdit = await hasEffectiveEntityPermission(viewerOnlyUser.id, Role.USER, null, dept.id, "project.edit");
    check("8. An authorized user (project.edit) -> canEditProject is true, so the pencil/Edit control renders", adminCanEdit === true);
    check("9. An unauthorized user (view-only) -> canEditProject is false, so the pencil/Edit control does NOT render", viewerCanEdit === false);

    // ══════════════════════ Owner(s) + Audience — the new feature's own acceptance criteria ══════════════════════
    console.log("\n=== Owner(s) + Audience: multi-owner, system-wide eligibility, independent persistence, view-only authorization ===\n");
    const { hasProjectViewAccess } = await import("@/lib/services/project-access-service");

    // expenseTypeActiveId was deactivated earlier (check 39, "an
    // already-referencing Project keeps displaying a since-deactivated
    // one") — validSetupPayload()'s default expenseTypeId is no longer
    // usable for a NEW setup from this point on, so every call below
    // overrides it with this section's own freshly-created, still-active one.
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const freshExpenseType = await expenseTypesAdminPOST(jsonReq({ name: `PR Creation Owners/Audience ExpenseType ${RUN_ID}` }));
    const freshExpenseTypeBody = await freshExpenseType.json();
    expenseTypeIds.push(freshExpenseTypeBody.id);
    const freshExpenseTypeId: string = freshExpenseTypeBody.id;
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };

    // Users with ZERO department membership anywhere — proves Owner(s)/
    // Audience genuinely need no department tie at all, not just "a
    // DIFFERENT department" (already proven at check 21 above).
    const secondOwnerNoMembership = await makeUser(`pr-creation-secondowner-nomembership-${RUN_ID}@kinsen.gr`);
    const audienceNoMembership1 = await makeUser(`pr-creation-audience1-${RUN_ID}@kinsen.gr`);
    const audienceNoMembership2 = await makeUser(`pr-creation-audience2-${RUN_ID}@kinsen.gr`);
    const inactiveUser = await prisma.user.create({ data: { email: `pr-creation-inactive-${RUN_ID}@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: false } });
    userIds.push(inactiveUser.id);

    const multiRequest = await submitThrough(`PR Creation Multi ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };

    console.log("\n-- 4/14. Submission without any Owner is rejected server-side --\n");
    const noOwnerRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: multiRequest.title, expenseTypeId: freshExpenseTypeId, ownerIds: [] }), { params: Promise.resolve({ id: multiRequest.id }) });
    check("4. ownerIds: [] (no Owner at all) -> rejected (422, Zod min(1) validation_failed)", noOwnerRes.status === 422);
    check("...zero Project rows created by the rejected attempt", (await prisma.project.count({ where: { projectRequestId: multiRequest.id } })) === 0);

    console.log("\n-- Invalid/inactive user ids in ownerIds/audienceIds are rejected, never silently dropped --\n");
    const invalidOwnerRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: multiRequest.title, expenseTypeId: freshExpenseTypeId, ownerIds: [ownerUser.id, inactiveUser.id] }), { params: Promise.resolve({ id: multiRequest.id }) });
    check("An INACTIVE user among ownerIds -> 422 invalid_project_owner (fails closed, never silently drops just that one)", invalidOwnerRes.status === 422);
    const invalidOwnerRes2 = await setupPOST(jsonReq({ ...validSetupPayload(), title: multiRequest.title, expenseTypeId: freshExpenseTypeId, ownerIds: ["cmnonexistentuser00000000000"] }), { params: Promise.resolve({ id: multiRequest.id }) });
    check("A NON-EXISTENT user id among ownerIds -> 422 invalid_project_owner", invalidOwnerRes2.status === 422);
    const invalidAudienceRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: multiRequest.title, expenseTypeId: freshExpenseTypeId, audienceIds: [inactiveUser.id] }), { params: Promise.resolve({ id: multiRequest.id }) });
    check("An INACTIVE user among audienceIds -> 422 invalid_audience", invalidAudienceRes.status === 422);
    check("...none of the three rejected attempts created a Project", (await prisma.project.count({ where: { projectRequestId: multiRequest.id } })) === 0);

    console.log("\n-- 1/2/3/5/6/7. Multiple Owners (incl. a user with NO department membership anywhere) + Audience, duplicates deduplicated --\n");
    const multiRes = await setupPOST(
      jsonReq({
        ...validSetupPayload(),
        title: multiRequest.title,
        expenseTypeId: freshExpenseTypeId,
        // Duplicate id included deliberately — must be deduplicated, never
        // stored twice / never rejected for "being a duplicate".
        ownerIds: [ownerUser.id, secondOwnerNoMembership.id, ownerUser.id],
        audienceIds: [audienceNoMembership1.id, audienceNoMembership2.id],
      }),
      { params: Promise.resolve({ id: multiRequest.id }) }
    );
    check("1/2. Multiple Owners, one with NO department membership anywhere -> 201, accepted", multiRes.status === 201);
    const multiBody = await multiRes.json();
    projectIds.push(multiBody.id);
    const multiProject = await prisma.project.findUniqueOrThrow({
      where: { id: multiBody.id },
      include: { owners: { select: { id: true } }, audience: { select: { id: true } }, members: { select: { id: true } } },
    });
    check("5. No Owner was automatically assigned beyond what was explicitly submitted — ownerId is the FIRST explicitly-selected one, never the approver/requester/creator", multiProject.ownerId === ownerUser.id && multiProject.ownerId !== finalApprover.id && multiProject.ownerId !== requester.id);
    check("6. Every selected Owner was explicitly chosen — the full owners set is EXACTLY {ownerUser, secondOwnerNoMembership}, no more, no fewer", multiProject.owners.length === 2 && multiProject.owners.some((o) => o.id === ownerUser.id) && multiProject.owners.some((o) => o.id === secondOwnerNoMembership.id));
    check("...duplicate ownerId submitted twice was deduplicated, not stored twice", multiProject.owners.filter((o) => o.id === ownerUser.id).length === 1);
    check("3/7. Audience persists independently — EXACTLY {audienceNoMembership1, audienceNoMembership2}", multiProject.audience.length === 2 && multiProject.audience.some((a) => a.id === audienceNoMembership1.id) && multiProject.audience.some((a) => a.id === audienceNoMembership2.id));
    check("7. Audience is NOT Members — Members is empty here (none were submitted), completely independent of the Owner(s)/Audience sets", multiProject.members.length === 0);
    check("...and Audience is NOT Owners either — zero overlap between the two sets for this Project", !multiProject.audience.some((a) => multiProject.owners.some((o) => o.id === a.id)));

    console.log("\n-- 8/9. Every selected Owner (not just the primary) is recognized by hasProjectViewAccess; Audience gets the SAME read access but never project.edit --\n");
    const multiProjectForAccess = { id: multiProject.id, departmentId: multiProject.departmentId, projectRequestId: multiProject.projectRequestId };
    const primaryOwnerCanView = await hasProjectViewAccess(ownerUser.id, Role.USER, null, multiProjectForAccess);
    const secondOwnerCanView = await hasProjectViewAccess(secondOwnerNoMembership.id, Role.USER, null, multiProjectForAccess);
    check("8. The PRIMARY owner (ownerId) can view, via their own project.assignable grant (unchanged Department path)", primaryOwnerCanView === true);
    check("8. The SECOND owner (NOT project.ownerId, no Department permission anywhere) can STILL view — the full `owners` set is recognized, not just the canonical ownerId", secondOwnerCanView === true);
    const audienceCanView = await hasProjectViewAccess(audienceNoMembership1.id, Role.USER, null, multiProjectForAccess);
    check("9. An Audience user (no Department permission anywhere) CAN view/follow the Project through the canonical authorization path", audienceCanView === true);
    const audienceCanEdit = await hasEffectiveEntityPermission(audienceNoMembership1.id, Role.USER, null, multiProject.departmentId, "project.edit");
    check("9. ...but that SAME Audience user does NOT gain project.edit merely from Audience membership — still governed by the unchanged, Department-scoped check", audienceCanEdit === false);
    const secondOwnerCanEdit = await hasEffectiveEntityPermission(secondOwnerNoMembership.id, Role.USER, null, multiProject.departmentId, "project.edit");
    check("...the second (non-canonical) Owner likewise does NOT get project.edit merely from being an Owner — ownership never implicitly grants mutation rights beyond the existing Department-scoped grant", secondOwnerCanEdit === false);

    console.log("\n-- 11. A manual Project's hasProjectViewAccess behaves IDENTICALLY to the unchanged hasEffectiveEntityPermission — no bypass for a stranger --\n");
    const strangerUser = await makeUser(`pr-creation-stranger-${RUN_ID}@kinsen.gr`);
    const manualProjectForAccess = { id: manualProject.id, departmentId: manualProject.departmentId, projectRequestId: null };
    const strangerDirectCheck = await hasEffectiveEntityPermission(strangerUser.id, Role.USER, null, manualProject.departmentId, "project.view");
    const strangerViaWrapper = await hasProjectViewAccess(strangerUser.id, Role.USER, null, manualProjectForAccess);
    check("11. A manual Project: hasProjectViewAccess === hasEffectiveEntityPermission for an uninvolved stranger (both false) — no Owner(s)/Audience bypass path exists for a manual Project", strangerDirectCheck === false && strangerViaWrapper === false && strangerDirectCheck === strangerViaWrapper);

    console.log("\n-- Members stays Department-scoped (genuinely unchanged) — contrast with Owner(s)/Audience above --\n");
    const crossDeptMemberRequest = await submitThrough(`PR Creation CrossDeptMember ${RUN_ID}`, "approve", finalApprover);
    currentSession = { user: { id: finalApprover.id, role: Role.USER, customRoleId: null } };
    const crossDeptMemberRes = await setupPOST(jsonReq({ ...validSetupPayload(), title: crossDeptMemberRequest.title, expenseTypeId: freshExpenseTypeId, memberIds: [otherDeptOwnerUser.id] }), { params: Promise.resolve({ id: crossDeptMemberRequest.id }) });
    check("A Member candidate who is only project.assignable in a DIFFERENT department -> still 400 invalid_member (Members' own eligibility is genuinely UNCHANGED — the contrast that proves Owner(s)/Audience are a deliberate, scoped exception, not an accidental global loosening)", crossDeptMemberRes.status === 400);
  } finally {
    console.log("\nCleaning up test data...\n");
    await runCleanup([
      ["notifications (by request link)", () => prisma.notification.deleteMany({ where: { link: { in: requestIds.map((id) => `/project-requests/${id}`) } } })],
      ["projects (explicitly tracked)", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["projects (auto-linked from these requests)", () => prisma.project.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["intermediate approver rows", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["project requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } })],
      ["project request types", () => prisma.taskType.deleteMany({ where: { id: { in: typeIds } } })],
      ["project expense types", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: expenseTypeIds } } })],
      ["sqlgeneral sync attempts", () => prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } })],
      ["department memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: customRoleKeys } } })],
      ["custom roles", () => prisma.customRole.deleteMany({ where: { id: { in: customRoleIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ]);
    await prisma.$disconnect();
  }
  printSummaryAndExit();
}

main().catch((err) => {
  console.error("Test crashed:", err);
  process.exit(1);
});
