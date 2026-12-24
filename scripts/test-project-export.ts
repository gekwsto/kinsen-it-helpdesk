/**
 * Focused verification for the Projects Excel export feature:
 *   - GET /api/projects/export (All Projects list export)
 *   - GET /api/projects/[id]/export (single Project detail export)
 *
 * Exercises the REAL route handlers (not a reimplementation) against a real
 * local database, with a mocked @/lib/auth session — same convention as
 * scripts/test-project-attachments.ts. Verifies: valid .xlsx parses back
 * with ExcelJS, exported rows match the exact filters/department-scope the
 * on-screen list would show, no pagination truncation, unauthorized
 * requests never receive project/financial data, and user-controlled
 * strings that start with a formula-trigger character (=, +, -, @) come
 * back defused (see lib/services/project-export-service.ts's
 * sanitizeExcelString) rather than as a live formula.
 *
 * Usage: npx tsx --experimental-test-module-mocks scripts/test-project-export.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { mock } from "node:test";
import ExcelJS from "exceljs";
import { prisma } from "@/lib/prisma";
import { Role, ProjectStatus, ProjectRequestStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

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

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => new Headers(),
  },
});

const RUN_ID = Date.now();

async function readSheetTitles(buffer: Buffer | ExcelJS.Buffer, sheetName: string): Promise<string[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = workbook.getWorksheet(sheetName);
  if (!sheet) return [];
  const titles: string[] = [];
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const value = row.getCell(1).value;
    if (typeof value === "string") titles.push(value);
  });
  return titles;
}

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  const { GET: listExportGET } = await import("@/app/api/projects/export/route");
  const { GET: detailExportGET } = await import("@/app/api/projects/[id]/export/route");
  const { NextRequest } = await import("next/server");

  const departmentIds: string[] = [];
  const userIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const taskSubTypeIds: string[] = [];
  const projectRequestIds: string[] = [];

  try {
    const deptA = await createDepartment({ name: `Export Test Dept A ${RUN_ID}`, slug: `export-test-dept-a-${RUN_ID}` });
    departmentIds.push(deptA.id);
    const deptB = await createDepartment({ name: `Export Test Dept B ${RUN_ID}`, slug: `export-test-dept-b-${RUN_ID}` });
    departmentIds.push(deptB.id);

    const adminUser = await prisma.user.create({ data: { email: `pexp-admin-${RUN_ID}@example.com`, role: Role.ADMIN, name: `Export Admin ${RUN_ID}` } });
    userIds.push(adminUser.id);
    const memberUser = await prisma.user.create({ data: { email: `pexp-member-${RUN_ID}@example.com`, role: Role.USER, name: `Export Member ${RUN_ID}` } });
    userIds.push(memberUser.id);
    const unauthorizedUser = await prisma.user.create({ data: { email: `pexp-unauth-${RUN_ID}@example.com`, role: Role.USER, name: `Unauthorized User ${RUN_ID}` } });
    userIds.push(unauthorizedUser.id);

    const costSubType = await prisma.taskSubType.create({ data: { name: `Export Fixed Cost ${RUN_ID}`, cost: 100 } });
    taskSubTypeIds.push(costSubType.id);
    const noCostSubType = await prisma.taskSubType.create({ data: { name: `Export Manual Cost ${RUN_ID}`, cost: null } });
    taskSubTypeIds.push(noCostSubType.id);

    const pr = await prisma.projectRequest.create({
      data: {
        title: `Export Test Request ${RUN_ID}`,
        description: "fixture",
        importance: 2,
        teamConcerned: "IT",
        expectedBenefits: "fixture",
        requesterId: adminUser.id,
        departmentId: deptA.id,
        status: ProjectRequestStatus.APPROVED,
      },
    });
    projectRequestIds.push(pr.id);

    const p1 = await fixtureCreateProject(prisma, {
      data: {
        title: `Export Manual Project ${RUN_ID}`,
        status: ProjectStatus.PLANNING,
        priority: 1,
        progress: 40,
        ownerId: adminUser.id,
        departmentId: deptA.id,
        members: { connect: [{ id: memberUser.id }] },
        startDate: new Date("2026-01-01"),
        endDate: new Date("2026-02-01"),
      },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p1.id] });
    projectIds.push(p1.id);

    const p2 = await fixtureCreateProject(prisma, {
      data: {
        title: `Export Request-Origin Project ${RUN_ID}`,
        status: ProjectStatus.IN_PROGRESS,
        priority: 3,
        ownerId: adminUser.id,
        departmentId: deptA.id,
        projectRequestId: pr.id,
      },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p2.id] });
    projectIds.push(p2.id);

    const p3 = await fixtureCreateProject(prisma, {
      data: {
        title: `Export DeptB Project ${RUN_ID}`,
        status: ProjectStatus.PLANNING,
        priority: 2,
        ownerId: adminUser.id,
        departmentId: deptB.id,
      },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p3.id] });
    projectIds.push(p3.id);

    const a1 = await fixtureCreateActivity(prisma, {
      data: {
        title: `Export Activity Fixed Cost ${RUN_ID}`,
        projectId: p1.id,
        departmentId: deptA.id,
        taskSubTypeId: costSubType.id,
        taskSubTypeCost: 100,
        expectedDays: 5,
        actualDays: 3,
        // Actual Cost is recognized only while COMPLETED.
        status: "COMPLETED",
        isCompleted: true,
        completedAt: new Date("2026-10-01T10:00:00Z"),
      },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [a1.id] });
    const a2 = await fixtureCreateActivity(prisma, {
      data: {
        title: `Export Activity Manual Cost ${RUN_ID}`,
        projectId: p1.id,
        departmentId: deptA.id,
        taskSubTypeId: noCostSubType.id,
        taskSubTypeCost: 250,
        expectedDays: 2,
        actualDays: 2,
        // Actual Cost is recognized only while COMPLETED.
        status: "COMPLETED",
        isCompleted: true,
        completedAt: new Date("2026-10-01T10:00:00Z"),
      },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [a2.id] });
    activityIds.push(a1.id, a2.id);

    // Dedicated fixture for the Expected/Actual Days TOTAL row: a mix of
    // null expectedDays, null actualDays, and fully-populated rows — null
    // durations must count as 0 in the total WITHOUT the original cell
    // itself ever being coerced away from null.
    const p5 = await fixtureCreateProject(prisma, {
      data: { title: `Export Days Totals Project ${RUN_ID}`, status: ProjectStatus.PLANNING, priority: 2, ownerId: adminUser.id, departmentId: deptA.id },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p5.id] });
    projectIds.push(p5.id);
    const b1 = await fixtureCreateActivity(prisma, {
      data: { title: `Export Days b1 (null actual) ${RUN_ID}`, projectId: p5.id, departmentId: deptA.id, expectedDays: 10, actualDays: null },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [b1.id] });
    const b2 = await fixtureCreateActivity(prisma, {
      data: { title: `Export Days b2 (null expected) ${RUN_ID}`, projectId: p5.id, departmentId: deptA.id, expectedDays: null, actualDays: 4 },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [b2.id] });
    const b3 = await fixtureCreateActivity(prisma, {
      data: { title: `Export Days b3 (both set) ${RUN_ID}`, projectId: p5.id, departmentId: deptA.id, expectedDays: 3, actualDays: 3 },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [b3.id] });
    activityIds.push(b1.id, b2.id, b3.id);

    // 25 manual projects (> DEFAULT_PAGE_SIZE of 20) sharing a unique search
    // term, to prove the export never truncates to one pagination page.
    const pagTag = `ExportPagTest-${RUN_ID}`;
    const pagProjects = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        fixtureCreateProject(prisma, { data: { title: `${pagTag} ${i}`, status: ProjectStatus.PLANNING, priority: 2, ownerId: adminUser.id, departmentId: deptA.id } })
      )
    );
    projectIds.push(...pagProjects.map((p) => p.id));
    await attachOwnDepartmentWorkspaces({ projectIds: pagProjects.map((p) => p.id) });

    // Formula-injection fixture — Project title/description, a Member's
    // name, and an Activity title that each start with a classic
    // CSV/formula-injection trigger character (=, +, @). Real user-
    // controllable fields (title, description, User.name), deliberately
    // not a "safe" admin-only field — proves the defense applies generically.
    const formulaTag = `FormulaInjTest-${RUN_ID}`;
    const formulaMember = await prisma.user.create({
      data: { email: `pexp-formula-${RUN_ID}@example.com`, role: Role.USER, name: `+1;cmd|'/c calc'!A1 ${RUN_ID}` },
    });
    userIds.push(formulaMember.id);
    const p4 = await fixtureCreateProject(prisma, {
      data: {
        title: `=HYPERLINK("http://evil.example") ${formulaTag}`,
        description: `@SUM(1,1) description ${formulaTag}`,
        status: ProjectStatus.PLANNING,
        priority: 2,
        ownerId: adminUser.id,
        departmentId: deptA.id,
        members: { connect: [{ id: formulaMember.id }] },
      },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p4.id] });
    projectIds.push(p4.id);
    const a3 = await fixtureCreateActivity(prisma, {
      data: { title: `-2+3 ${formulaTag}`, projectId: p4.id, departmentId: deptA.id },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [a3.id] });
    activityIds.push(a3.id);

    const callListExport = (query: string) => listExportGET(new NextRequest(`http://localhost/api/projects/export${query}`));
    const callDetailExport = (id: string) => detailExportGET(new NextRequest(`http://localhost/api/projects/${id}/export`), { params: Promise.resolve({ id }) });

    console.log("\n1. Unauthenticated / unauthorized requests never receive project data...\n");
    currentSession = null;
    let res = await callListExport("");
    check("No session -> 401, not a file", res.status === 401);

    currentSession = { user: { id: unauthorizedUser.id, role: Role.USER, customRoleId: null } };
    res = await callListExport("");
    check("USER with no department access -> 403 on list export, no workbook body", res.status === 403);
    res = await callDetailExport(p1.id);
    check("USER with no department access -> 403 on detail export", res.status === 403);

    console.log("\n2. Authorized export returns a valid, parseable .xlsx with the right rows...\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    res = await callListExport(`?search=${encodeURIComponent(`Export `)}&departmentId=${deptA.id}`);
    check("List export responds 200", res.status === 200);
    check(
      "Content-Type is the real .xlsx media type",
      res.headers.get("Content-Type") === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    const buf1 = Buffer.from(await res.arrayBuffer());
    const titlesScoped = await readSheetTitles(buf1, "Projects");
    check("Scoped-to-deptA export includes the manual + request-origin deptA projects", titlesScoped.includes(p1.title) && titlesScoped.includes(p2.title));
    check("Scoped-to-deptA export excludes the deptB project (department narrowing honored)", !titlesScoped.includes(p3.title));

    console.log("\n3. Origin filter is honored identically to the on-screen list...\n");
    res = await callListExport(`?origin=request&departmentId=${deptA.id}`);
    let titles = await readSheetTitles(Buffer.from(await res.arrayBuffer()), "Projects");
    check("origin=request returns only the request-origin project", titles.includes(p2.title) && !titles.includes(p1.title));

    res = await callListExport(`?origin=manual&departmentId=${deptA.id}&search=Export%20Manual`);
    titles = await readSheetTitles(Buffer.from(await res.arrayBuffer()), "Projects");
    check("origin=manual returns only the manual project (not the request-origin one)", titles.includes(p1.title) && !titles.includes(p2.title));

    console.log("\n4. Status filter is honored...\n");
    res = await callListExport(`?status=IN_PROGRESS&departmentId=${deptA.id}`);
    titles = await readSheetTitles(Buffer.from(await res.arrayBuffer()), "Projects");
    check("status=IN_PROGRESS returns only p2", titles.join(",") === p2.title || (titles.includes(p2.title) && !titles.includes(p1.title)));

    console.log("\n5. No pagination truncation — all 25 matching rows exported, not just one page...\n");
    res = await callListExport(`?search=${encodeURIComponent(pagTag)}&departmentId=${deptA.id}`);
    titles = await readSheetTitles(Buffer.from(await res.arrayBuffer()), "Projects");
    check(`All 25 fixture rows present in the export (found ${titles.length})`, titles.length === 25);

    console.log("\n5b. Expected date filters + Expected Date Range sort are honored, full set, columns unchanged...\n");
    {
      const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
      const [q0, q1, q2, q3] = pagProjects;
      await prisma.project.update({ where: { id: q0.id }, data: { expectedStartDate: D("2031-03-01"), expectedFinishDate: D("2031-03-31") } });
      await prisma.project.update({ where: { id: q1.id }, data: { expectedStartDate: D("2031-03-10") } });
      await prisma.project.update({ where: { id: q2.id }, data: { expectedStartDate: D("2031-02-15"), expectedFinishDate: D("2031-03-01") } });
      await prisma.project.update({ where: { id: q3.id }, data: { expectedFinishDate: D("2031-04-15"), startDate: D("2031-03-05") } });
      const base = `?search=${encodeURIComponent(pagTag)}&departmentId=${deptA.id}`;
      const exportTitles = async (q: string) => readSheetTitles(Buffer.from(await (await callListExport(base + q)).arrayBuffer()), "Projects");
      const same = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");

      check("X1 expectedStartDateAfter=2031-03-01 -> exactly q0 (inclusive), q1", same(await exportTitles("&expectedStartDateAfter=2031-03-01"), [q0.title, q1.title]));
      check("X2 expectedStartDateBefore=2031-03-01 & expectedFinishDateAfter=2031-03-01 -> q0, q2 (inclusive)", same(await exportTitles("&expectedStartDateBefore=2031-03-01&expectedFinishDateAfter=2031-03-01"), [q0.title, q2.title]));
      check("X3 expectedFinishDateBefore=2031-04-15 -> q0, q2, q3 (null finish excluded; actual dates never substituted)", same(await exportTitles("&expectedFinishDateBefore=2031-04-15"), [q0.title, q2.title, q3.title]));
      check("X4 malformed expected param ignored -> all 25", (await exportTitles("&expectedStartDateAfter=not-a-date")).length === 25);
      const asc = await exportTitles("&sortBy=expectedStartDate&sortOrder=asc");
      check("X5 sortBy=expectedStartDate asc -> q2, q0, q1 first, nulls last, all 25 rows (no pagination)", asc.length === 25 && asc.slice(0, 3).join("|") === [q2.title, q0.title, q1.title].join("|"));
      const desc = await exportTitles("&sortBy=expectedStartDate&sortOrder=desc");
      check("X6 sortBy=expectedStartDate desc -> q1, q0, q2 first, nulls last, all 25 rows", desc.length === 25 && desc.slice(0, 3).join("|") === [q1.title, q0.title, q2.title].join("|"));
      // Parity with the canonical list query (same where + orderBy, no skip/take).
      const { buildProjectListQuery } = await import("@/lib/services/project-query-service");
      const listQ = await buildProjectListQuery(adminUser.id, Role.ADMIN, deptA.id, { search: pagTag, expectedStartDateAfter: "2031-02-01", sortBy: "expectedStartDate", sortOrder: "asc" });
      if (!listQ.denied) {
        const rows = await prisma.project.findMany({ where: listQ.where, orderBy: listQ.orderBy as any, select: { title: true } });
        const ex = await exportTitles("&expectedStartDateAfter=2031-02-01&sortBy=expectedStartDate&sortOrder=asc");
        check("X7 export rows/order == canonical list query rows/order", rows.map((r) => r.title).join("|") === ex.join("|") && ex.length === 3);
      } else check("X7 canonical list query parity (could not build query — see signature)", false);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await (await callListExport(base + "&expectedStartDateAfter=2031-03-01")).arrayBuffer()) as any);
      const header = (wb.getWorksheet("Projects")!.getRow(1).values as any[]).filter(Boolean).map(String);
      const iM = header.indexOf("Members"), iR = header.indexOf("Requester"), iA = header.indexOf("Activities");
      check("X8 export columns unchanged (Expected Start/Finish present; Requester between Members and Activities)", header.includes("Expected Start") && header.includes("Expected Finish") && iR === iM + 1 && iA === iR + 1 && !header.includes("Expected Date Range"));
    }

    console.log("\n5c. Actual / Expected Date Status filters are honored, full set, parity with the list query...\n");
    {
      const [q0, q1, q2, q3] = pagProjects;
      const base = `?search=${encodeURIComponent(pagTag)}&departmentId=${deptA.id}`;
      const exportTitles = async (q: string) => readSheetTitles(Buffer.from(await (await callListExport(base + q)).arrayBuffer()), "Projects");
      const same = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");
      // Expected dates as set in 5b: q0, q2 both; q1 start only; q3 finish only; the other 21 none.
      check("XS1 expectedDateStatus=complete -> q0, q2", same(await exportTitles("&expectedDateStatus=complete"), [q0.title, q2.title]));
      check("XS2 expectedDateStatus=partial -> q1, q3", same(await exportTitles("&expectedDateStatus=partial"), [q1.title, q3.title]));
      check("XS3 expectedDateStatus=none -> the other 21 (no pagination)", (await exportTitles("&expectedDateStatus=none")).length === 21);
      check("XS4 unsupported value ignored -> all 25", (await exportTitles("&expectedDateStatus=bogus&actualDateStatus=1")).length === 25);
      const { buildProjectListQuery } = await import("@/lib/services/project-query-service");
      let parity = true;
      const detail: string[] = [];
      for (const actual of ["", "none", "partial", "complete"]) {
        for (const expected of ["", "none", "partial", "complete"]) {
          const listQ = await buildProjectListQuery(adminUser.id, Role.ADMIN, deptA.id, { search: pagTag, actualDateStatus: actual || undefined, expectedDateStatus: expected || undefined, sortBy: "expectedStartDate", sortOrder: "asc" });
          if (listQ.denied) { parity = false; continue; }
          const rows = (await prisma.project.findMany({ where: listQ.where, orderBy: listQ.orderBy as any, select: { title: true } })).map((r) => r.title);
          const ex = await exportTitles(`${actual ? `&actualDateStatus=${actual}` : ""}${expected ? `&expectedDateStatus=${expected}` : ""}&sortBy=expectedStartDate&sortOrder=asc`);
          if (rows.join("|") !== ex.join("|")) { parity = false; detail.push(`${actual}/${expected}: list ${rows.length} vs export ${ex.length}`); }
        }
      }
      check("XS5 all 16 Actual x Expected status combinations: export rows/order == canonical list query", parity, detail.join("; "));
      check("XS6 contradictory URL (expectedDateStatus=none + expectedStartDateAfter) never widens -> 0", (await exportTitles("&expectedDateStatus=none&expectedStartDateAfter=2000-01-01")).length === 0);
    }

    console.log("\n6. Detail export — 3 worksheets, correct Financials totals, Activities rows...\n");
    res = await callDetailExport(p1.id);
    check("Detail export responds 200", res.status === 200);
    const detailBuf = Buffer.from(await res.arrayBuffer());
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(detailBuf as any);
    const sheetNames = workbook.worksheets.map((s) => s.name);
    check(
      "Workbook has exactly the 3 expected sheets",
      sheetNames.includes("Project Details") && sheetNames.includes("Financials") && sheetNames.includes("Activities")
    );

    const detailsSheet = workbook.getWorksheet("Project Details")!;
    let titleRowValue: unknown;
    detailsSheet.eachRow((row) => {
      if (row.getCell(1).value === "Title") titleRowValue = row.getCell(2).value;
    });
    check("Project Details sheet's Title row matches the Project", titleRowValue === p1.title);

    const financialsSheet = workbook.getWorksheet("Financials")!;
    let totalEstimated: unknown;
    let totalActual: unknown;
    let financialsTotalExpectedDays: ExcelJS.CellValue;
    let financialsTotalActualDays: ExcelJS.CellValue;
    let financialsDataRows = 0;
    financialsSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      if (row.getCell(1).value === "TOTAL") {
        financialsTotalExpectedDays = row.getCell(4).value;
        financialsTotalActualDays = row.getCell(5).value;
        totalEstimated = row.getCell(6).value;
        totalActual = row.getCell(7).value;
      } else {
        financialsDataRows++;
      }
    });
    // a1: 100/day * 3 actual days = 300, 100*5 expected = 500. a2: 250*2=500 expected, 250*2=500 actual.
    check("Financials sheet has one data row per Activity (2)", financialsDataRows === 2);
    check(`Financials TOTAL estimated cost is correct (500+500=1000, got ${totalEstimated})`, totalEstimated === 1000);
    check(`Financials TOTAL actual cost is correct (300+500=800, got ${totalActual})`, totalActual === 800);
    check(
      `Financials TOTAL Expected Days is a SUM formula over its own column, result 7 (5+2) (got ${JSON.stringify(financialsTotalExpectedDays)})`,
      typeof financialsTotalExpectedDays === "object" &&
        financialsTotalExpectedDays !== null &&
        "formula" in financialsTotalExpectedDays &&
        (financialsTotalExpectedDays as any).formula === "SUM(D2:D3)" &&
        (financialsTotalExpectedDays as any).result === 7
    );
    check(
      `Financials TOTAL Actual Days is a SUM formula over its own column, result 5 (3+2) (got ${JSON.stringify(financialsTotalActualDays)})`,
      typeof financialsTotalActualDays === "object" &&
        financialsTotalActualDays !== null &&
        "formula" in financialsTotalActualDays &&
        (financialsTotalActualDays as any).formula === "SUM(E2:E3)" &&
        (financialsTotalActualDays as any).result === 5
    );

    const activitiesSheet = workbook.getWorksheet("Activities")!;
    const activityTitles = await readSheetTitles(detailBuf, "Activities");
    check("Activities sheet lists both fixture Activities", activityTitles.includes(a1.title) && activityTitles.includes(a2.title));
    let activitiesTotalExpectedDays: ExcelJS.CellValue;
    let activitiesTotalActualDays: ExcelJS.CellValue;
    activitiesSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      if (row.getCell(1).value === "TOTAL") {
        activitiesTotalExpectedDays = row.getCell(10).value;
        activitiesTotalActualDays = row.getCell(11).value;
      }
    });
    check(
      `Activities sheet TOTAL row has its own Expected Days SUM formula, result 7 (got ${JSON.stringify(activitiesTotalExpectedDays)})`,
      typeof activitiesTotalExpectedDays === "object" &&
        activitiesTotalExpectedDays !== null &&
        "formula" in activitiesTotalExpectedDays &&
        (activitiesTotalExpectedDays as any).formula === "SUM(J2:J3)" &&
        (activitiesTotalExpectedDays as any).result === 7
    );
    check(
      `Activities sheet TOTAL row has its own Actual Days SUM formula, result 5 (got ${JSON.stringify(activitiesTotalActualDays)})`,
      typeof activitiesTotalActualDays === "object" &&
        activitiesTotalActualDays !== null &&
        "formula" in activitiesTotalActualDays &&
        (activitiesTotalActualDays as any).formula === "SUM(K2:K3)" &&
        (activitiesTotalActualDays as any).result === 5
    );

    console.log("\n6b. Null durations count as 0 in the total WITHOUT the original cell being coerced...\n");
    res = await callDetailExport(p5.id);
    const p5Buf = Buffer.from(await res.arrayBuffer());
    const p5Workbook = new ExcelJS.Workbook();
    await p5Workbook.xlsx.load(p5Buf as any);
    const p5Activities = p5Workbook.getWorksheet("Activities")!;
    let b1ExpectedCell: ExcelJS.CellValue, b1ActualCell: ExcelJS.CellValue, b2ExpectedCell: ExcelJS.CellValue, b2ActualCell: ExcelJS.CellValue;
    let p5TotalExpected: ExcelJS.CellValue, p5TotalActual: ExcelJS.CellValue;
    p5Activities.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const title = row.getCell(1).value;
      if (title === b1.title) {
        b1ExpectedCell = row.getCell(10).value;
        b1ActualCell = row.getCell(11).value;
      } else if (title === b2.title) {
        b2ExpectedCell = row.getCell(10).value;
        b2ActualCell = row.getCell(11).value;
      } else if (title === "TOTAL") {
        p5TotalExpected = row.getCell(10).value;
        p5TotalActual = row.getCell(11).value;
      }
    });
    check(`b1's own Actual Days cell stays blank/null, never coerced to 0 (got ${JSON.stringify(b1ActualCell)})`, b1ActualCell == null);
    check(`b2's own Expected Days cell stays blank/null, never coerced to 0 (got ${JSON.stringify(b2ExpectedCell)})`, b2ExpectedCell == null);
    check(`b1's Expected Days cell is untouched at 10 (got ${JSON.stringify(b1ExpectedCell)})`, b1ExpectedCell === 10);
    check(`b2's Actual Days cell is untouched at 4 (got ${JSON.stringify(b2ActualCell)})`, b2ActualCell === 4);
    check(
      `TOTAL Expected Days treats b2's null as 0: 10+0+3=13 (got ${JSON.stringify(p5TotalExpected)})`,
      typeof p5TotalExpected === "object" && p5TotalExpected !== null && (p5TotalExpected as any).result === 13
    );
    check(
      `TOTAL Actual Days treats b1's null as 0: 0+4+3=7 (got ${JSON.stringify(p5TotalActual)})`,
      typeof p5TotalActual === "object" && p5TotalActual !== null && (p5TotalActual as any).result === 7
    );

    console.log("\n6c. Empty dataset (Project with zero Activities) — totals are 0, no formula-range crash...\n");
    res = await callDetailExport(p3.id);
    check("Empty-activities detail export still responds 200", res.status === 200);
    const p3Buf = Buffer.from(await res.arrayBuffer());
    const p3Workbook = new ExcelJS.Workbook();
    await p3Workbook.xlsx.load(p3Buf as any);
    const p3Financials = p3Workbook.getWorksheet("Financials")!;
    const p3ActivitiesSheet = p3Workbook.getWorksheet("Activities")!;
    let p3FinTotalExpected: ExcelJS.CellValue, p3FinTotalActual: ExcelJS.CellValue;
    p3Financials.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      if (row.getCell(1).value === "TOTAL") {
        p3FinTotalExpected = row.getCell(4).value;
        p3FinTotalActual = row.getCell(5).value;
      }
    });
    let p3ActTotalExpected: ExcelJS.CellValue, p3ActTotalActual: ExcelJS.CellValue, p3ActRowCount = 0;
    p3ActivitiesSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      if (row.getCell(1).value === "TOTAL") {
        p3ActTotalExpected = row.getCell(10).value;
        p3ActTotalActual = row.getCell(11).value;
      } else {
        p3ActRowCount++;
      }
    });
    check("Empty-activities Project has zero data rows in the Activities sheet", p3ActRowCount === 0);
    check(`Empty Financials TOTAL Expected Days is a plain 0, not a broken formula (got ${JSON.stringify(p3FinTotalExpected)})`, p3FinTotalExpected === 0);
    check(`Empty Financials TOTAL Actual Days is a plain 0 (got ${JSON.stringify(p3FinTotalActual)})`, p3FinTotalActual === 0);
    check(`Empty Activities TOTAL Expected Days is a plain 0 (got ${JSON.stringify(p3ActTotalExpected)})`, p3ActTotalExpected === 0);
    check(`Empty Activities TOTAL Actual Days is a plain 0 (got ${JSON.stringify(p3ActTotalActual)})`, p3ActTotalActual === 0);

    console.log("\n7. Unknown Project id -> 404, not a crash or empty file...\n");
    res = await callDetailExport("nonexistent-id-12345");
    check("Unknown id returns 404", res.status === 404);

    console.log("\n8. Formula-injection defense-in-depth — leading =/+/-/@ strings come back defused, never as a live formula...\n");
    res = await callListExport(`?departmentId=${deptA.id}&search=${encodeURIComponent(formulaTag)}`);
    check("Formula-fixture list export responds 200", res.status === 200);
    const formulaListBuf = Buffer.from(await res.arrayBuffer());
    const formulaListWb = new ExcelJS.Workbook();
    await formulaListWb.xlsx.load(formulaListBuf as any);
    const projectsSheet = formulaListWb.getWorksheet("Projects")!;
    let titleCellValue: unknown;
    let titleCellType: ExcelJS.ValueType | undefined;
    let membersCellValue: unknown;
    projectsSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const cell = row.getCell(1);
      if (typeof cell.value === "string" && cell.value.includes(formulaTag)) {
        titleCellValue = cell.value;
        titleCellType = cell.type;
        // Multi-Workspace: "Department" (Belongs to) is column 5, "Implemented by" column 6 — Members moved to 8.
        membersCellValue = row.getCell(8).value;
      }
    });
    const headerRow = projectsSheet.getRow(1);
    check("List export has 'Department' (Belongs to) immediately followed by 'Implemented by'", headerRow.getCell(5).value === "Department" && headerRow.getCell(6).value === "Implemented by", JSON.stringify([headerRow.getCell(5).value, headerRow.getCell(6).value]) as any);
    check(
      `List export Title cell is defused with a leading apostrophe (got ${JSON.stringify(titleCellValue)})`,
      typeof titleCellValue === "string" && titleCellValue === `'=HYPERLINK("http://evil.example") ${formulaTag}`
    );
    check("List export Title cell's stored type is still a plain string, never a live Formula cell", titleCellType === ExcelJS.ValueType.String);
    check(
      `List export Members cell (joined with the =-leading Member name) is defused too (got ${JSON.stringify(membersCellValue)})`,
      typeof membersCellValue === "string" && (membersCellValue as string).startsWith("'+1;cmd|")
    );

    res = await callDetailExport(p4.id);
    check("Formula-fixture detail export responds 200", res.status === 200);
    const formulaDetailBuf = Buffer.from(await res.arrayBuffer());
    const formulaDetailWb = new ExcelJS.Workbook();
    await formulaDetailWb.xlsx.load(formulaDetailBuf as any);
    const formulaDetailsSheet = formulaDetailWb.getWorksheet("Project Details")!;
    let detailTitleValue: unknown;
    let detailDescriptionValue: unknown;
    formulaDetailsSheet.eachRow((row) => {
      if (row.getCell(1).value === "Title") detailTitleValue = row.getCell(2).value;
      if (row.getCell(1).value === "Description") detailDescriptionValue = row.getCell(2).value;
    });
    check(
      `Detail export's Title row is defused (got ${JSON.stringify(detailTitleValue)})`,
      detailTitleValue === `'=HYPERLINK("http://evil.example") ${formulaTag}`
    );
    check(
      `Detail export's Description row (leading @) is defused (got ${JSON.stringify(detailDescriptionValue)})`,
      detailDescriptionValue === `'@SUM(1,1) description ${formulaTag}`
    );

    const formulaActivitiesSheet = formulaDetailWb.getWorksheet("Activities")!;
    let activityTitleValue: unknown;
    let activityTitleType: ExcelJS.ValueType | undefined;
    formulaActivitiesSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const cell = row.getCell(1);
      if (typeof cell.value === "string" && cell.value.includes(formulaTag)) {
        activityTitleValue = cell.value;
        activityTitleType = cell.type;
      }
    });
    check(`Activity title (leading -) is defused (got ${JSON.stringify(activityTitleValue)})`, activityTitleValue === `'-2+3 ${formulaTag}`);
    check("Activity title cell's stored type is still a plain string, never a live Formula cell", activityTitleType === ExcelJS.ValueType.String);

    check(
      "A title NOT starting with a trigger character is left byte-for-byte unchanged (no over-escaping)",
      p1.title === `Export Manual Project ${RUN_ID}` &&
        (await readSheetTitles(Buffer.from(await (await callDetailExport(p1.id)).arrayBuffer()), "Activities")).includes(a1.title)
    );
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: projectRequestIds } } });
      await prisma.taskSubType.deleteMany({ where: { id: { in: taskSubTypeIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.department.deleteMany({ where: { id: { in: departmentIds } } });
    } catch (err) {
      console.warn("Cleanup failed (non-fatal):", err instanceof Error ? err.message : err);
    }
    await prisma.$disconnect();
  }

  printSummaryAndExit();
}

main();
