/**
 * End-to-end verification of the All Activities list's URL-driven filtering
 * (app/(main)/activities/page.tsx) — exercises the REAL Server Component
 * function directly (not a reimplementation) with a mocked @/lib/auth
 * session and a mocked next/headers cookies(). The page's returned React
 * element tree is walked as plain data (never rendered/hydrated) to read
 * exactly which activities ActivityList was given.
 *
 * Must run with --experimental-test-module-mocks.
 * Usage: npx tsx --experimental-test-module-mocks scripts/test-activity-filters.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import { prisma } from "@/lib/prisma";
import { Role, RoleScope, ActivityStatus, ActivityPriority, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}
function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const RUN_ID = Date.now();

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
let currentCookieDepartmentId: string | null = null;

mock.module("@/lib/auth", {
  namedExports: {
    auth: async () => currentSession,
    handlers: {},
    signIn: async () => {},
    signOut: async () => {},
  },
});
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => (name === "active_department_id" && currentCookieDepartmentId ? { value: currentCookieDepartmentId } : undefined),
    }),
    headers: async () => new Headers(),
  },
});

function findElementsByType(node: any, type: any, results: any[] = []): any[] {
  if (node == null || typeof node !== "object") return results;
  if (node.type === type) results.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) for (const c of children) findElementsByType(c, type, results);
  else if (children) findElementsByType(children, type, results);
  return results;
}
function findText(node: any, text: string): boolean {
  if (node == null) return false;
  if (typeof node === "string") return node.includes(text);
  if (Array.isArray(node)) return node.some((n) => findText(n, text));
  if (typeof node === "object" && node.props?.children !== undefined) return findText(node.props.children, text);
  return false;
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

  const { default: ActivitiesPage } = await import("@/app/(main)/activities/page");
  const { ActivityList } = await import("@/components/activities/activity-list");

  const userIds: string[] = [];
  const departmentIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const membershipIds: string[] = [];

  const callPage = async (params: Record<string, string>): Promise<{ element: any } | { redirectTo: string }> => {
    try {
      const element = await ActivitiesPage({ searchParams: Promise.resolve(params) });
      return { element };
    } catch (err: any) {
      if (typeof err?.digest === "string" && err.digest.startsWith("NEXT_REDIRECT")) {
        const parts = err.digest.split(";");
        return { redirectTo: parts[2] ?? "" };
      }
      throw err;
    }
  };

  const getActivityIds = (result: { element: any } | { redirectTo: string }): string[] => {
    if (!("element" in result)) return [];
    const [listEl] = findElementsByType(result.element, ActivityList);
    if (!listEl) return [];
    return (listEl.props.activities as any[]).map((a) => a.id);
  };

  try {
    const deptA = await createDepartment({ name: `Activity Filters Dept A ${RUN_ID}`, slug: `activity-filters-dept-a-${RUN_ID}` });
    departmentIds.push(deptA.id);
    const deptB = await createDepartment({ name: `Activity Filters Dept B ${RUN_ID}`, slug: `activity-filters-dept-b-${RUN_ID}` });
    departmentIds.push(deptB.id);

    const adminUser = await prisma.user.create({ data: { email: `af-admin-${RUN_ID}@example.com`, role: Role.ADMIN } });
    userIds.push(adminUser.id);
    const assigneeA = await prisma.user.create({ data: { email: `af-assignee-a-${RUN_ID}@example.com`, role: Role.IT_AGENT, name: `Assignee A ${RUN_ID}` } });
    userIds.push(assigneeA.id);
    const assigneeB = await prisma.user.create({ data: { email: `af-assignee-b-${RUN_ID}@example.com`, role: Role.IT_AGENT, name: `Assignee B ${RUN_ID}` } });
    userIds.push(assigneeB.id);

    const project = await fixtureCreateProject(prisma, { data: { title: `Activity Filters Project ${RUN_ID}`, ownerId: adminUser.id, departmentId: deptA.id } });
    projectIds.push(project.id);

    const now = new Date();
    const past = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const future = new Date(now.getTime() + 10 * 24 * 60 * 60 * 1000);
    const beforeCreate = new Date();

    const a1 = await fixtureCreateActivity(prisma, {
      data: { title: `AF Todo Activity ${RUN_ID}`, status: ActivityStatus.TODO, priority: ActivityPriority.LOW, projectId: project.id, departmentId: deptA.id, startDate: future, dueDate: future, assignedUsers: { connect: [{ id: assigneeA.id }] } },
    });
    const a2 = await fixtureCreateActivity(prisma, {
      data: { title: `AF InProgress Activity ${RUN_ID}`, status: ActivityStatus.IN_PROGRESS, priority: ActivityPriority.HIGH, projectId: project.id, departmentId: deptA.id, dueDate: past, assignedUsers: { connect: [{ id: assigneeA.id }, { id: assigneeB.id }] } },
    });
    const a3 = await fixtureCreateActivity(prisma, {
      data: { title: `AF Completed Activity ${RUN_ID}`, status: ActivityStatus.COMPLETED, priority: ActivityPriority.MEDIUM, projectId: project.id, departmentId: deptA.id, dueDate: past },
    });
    const a4 = await fixtureCreateActivity(prisma, {
      data: { title: `AF Cancelled Standalone Activity ${RUN_ID}`, status: ActivityStatus.CANCELLED, priority: ActivityPriority.URGENT, departmentId: deptA.id },
    });
    const a5 = await fixtureCreateActivity(prisma, {
      data: { title: `AF Zephyr Migration Activity ${RUN_ID}`, description: `special-activity-term-xyz-${RUN_ID}`, status: ActivityStatus.TODO, priority: ActivityPriority.LOW, projectId: project.id, departmentId: deptA.id },
    });
    activityIds.push(a1.id, a2.id, a3.id, a4.id, a5.id);
    const allIds = [a1.id, a2.id, a3.id, a4.id, a5.id];
    const afterCreate = new Date();

    // RBAC fixture: real membership in deptB only, global IT_AGENT (passes
    // canManageProjects + global activity.view), used to prove requesting
    // deptA explicitly is denied and default browsing never leaks deptA rows.
    const rbacUser = await prisma.user.create({ data: { email: `af-rbac-${RUN_ID}@example.com`, role: Role.IT_AGENT } });
    userIds.push(rbacUser.id);
    const rbacMembership = await membershipFixture.create({
      data: { userId: rbacUser.id, departmentId: deptB.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isActive: true },
    });
    membershipIds.push(rbacMembership.id);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    currentCookieDepartmentId = deptA.id;

    console.log("\n1. Total Activities -> canonical unfiltered route...\n");
    let result = await callPage({});
    check("No filters returns all 5 fixture activities", getActivityIds(result).sort().join(",") === [...allIds].sort().join(","));

    console.log("\n2. Completed Activities -> statusGroup=completed...\n");
    result = await callPage({ statusGroup: "completed" });
    check("statusGroup=completed returns exactly a3, a4 (terminal)", getActivityIds(result).sort().join(",") === [a3.id, a4.id].sort().join(","));

    console.log("\n3. Overdue Activities -> overdue=true...\n");
    result = await callPage({ overdue: "true" });
    check("overdue=true returns exactly a2 (a3 excluded despite past due — it's terminal)", getActivityIds(result).join(",") === a2.id);

    console.log("\n7. Terminal activity is never overdue / 8. no due date is never overdue...\n");
    check("a3 (terminal, past due date) does not appear in overdue=true results", !getActivityIds(await callPage({ overdue: "true" })).includes(a3.id));
    check("a1 (non-terminal, future due date) does not appear in overdue=true results", !getActivityIds(await callPage({ overdue: "true" })).includes(a1.id));
    check("a4 (non-terminal... actually terminal/CANCELLED, no due date at all) does not appear in overdue=true results", !getActivityIds(await callPage({ overdue: "true" })).includes(a4.id));

    console.log("\nSearch...\n");
    result = await callPage({ search: `special-activity-term-xyz-${RUN_ID}` });
    check("Search matches only the activity whose description contains the term", getActivityIds(result).join(",") === a5.id);

    console.log("\nExact status / statusGroup incomplete...\n");
    result = await callPage({ status: "TODO" });
    check("status=TODO returns exactly a1, a5", getActivityIds(result).sort().join(",") === [a1.id, a5.id].sort().join(","));
    result = await callPage({ statusGroup: "incomplete" });
    check("statusGroup=incomplete returns exactly a1, a2, a5 (non-terminal)", getActivityIds(result).sort().join(",") === [a1.id, a2.id, a5.id].sort().join(","));

    console.log("\nPriority...\n");
    result = await callPage({ priority: "URGENT" });
    check("priority=URGENT returns exactly a4", getActivityIds(result).join(",") === a4.id);

    console.log("\nAssignee / unassigned...\n");
    result = await callPage({ assignedUserId: assigneeB.id });
    check("assignedUserId=assigneeB returns exactly a2", getActivityIds(result).join(",") === a2.id);
    result = await callPage({ unassigned: "true" });
    // a5 also has no assignedUsers set in this fixture (only a1/a2 do).
    check("unassigned=true returns exactly a3, a4, a5", getActivityIds(result).sort().join(",") === [a3.id, a4.id, a5.id].sort().join(","));

    console.log("\nProject...\n");
    result = await callPage({ projectId: project.id });
    check("projectId filter returns exactly a1, a2, a3, a5 (a4 is standalone)", getActivityIds(result).sort().join(",") === [a1.id, a2.id, a3.id, a5.id].sort().join(","));

    console.log("\nDate ranges...\n");
    result = await callPage({ dueDateBefore: new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10) });
    check("dueDateBefore=yesterday returns exactly a2, a3", getActivityIds(result).sort().join(",") === [a2.id, a3.id].sort().join(","));

    const createdBeforeBound = new Date(afterCreate.getTime() + 24 * 60 * 60 * 1000);
    result = await callPage({ createdAfter: beforeCreate.toISOString().slice(0, 10), createdBefore: createdBeforeBound.toISOString().slice(0, 10) });
    check("createdAfter/createdBefore bracketing fixture creation returns all 5", allIds.every((id) => getActivityIds(result).includes(id)));

    console.log("\n12. Combined filters (AND)...\n");
    result = await callPage({ statusGroup: "incomplete", overdue: "true" });
    check("statusGroup=incomplete AND overdue=true returns exactly a2", getActivityIds(result).join(",") === a2.id);

    console.log("\n11. Invalid query parameters are ignored...\n");
    check('priority="bogus" is ignored (returns all 5)', getActivityIds(await callPage({ priority: "bogus" })).length === 5);
    check("status=garbage is ignored (returns all 5)", getActivityIds(await callPage({ status: "NOT_A_REAL_STATUS" })).length === 5);
    check("dueDateBefore=not-a-date is ignored (returns all 5)", getActivityIds(await callPage({ dueDateBefore: "not-a-date" })).length === 5);

    console.log("\n13/14. Pagination + canonical redirect...\n");
    result = await callPage({ page: "5" });
    check("page=5 (out of range for 5 results on one page) redirects to the canonical last page", "redirectTo" in result && result.redirectTo.includes("page=1"));
    result = await callPage({ page: "5", priority: "URGENT" });
    check("Canonical redirect preserves other active filters", "redirectTo" in result && result.redirectTo.includes("priority=URGENT") && result.redirectTo.includes("page=1"));

    console.log("\nExpected date filters / sort (stored expected dates only)...\n");
    {
      const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
      // a1 both, a2 start only, a3 finish only, a4 (standalone) both earlier,
      // a5 none — but WITH actual dates inside every expected window, which
      // must never be used as a fallback.
      await prisma.projectActivity.update({ where: { id: a1.id }, data: { expectedStartDate: D("2031-03-01"), expectedFinishDate: D("2031-03-31") } });
      await prisma.projectActivity.update({ where: { id: a2.id }, data: { expectedStartDate: D("2031-03-10"), expectedFinishDate: null } });
      await prisma.projectActivity.update({ where: { id: a3.id }, data: { expectedStartDate: null, expectedFinishDate: D("2031-04-15") } });
      await prisma.projectActivity.update({ where: { id: a4.id }, data: { expectedStartDate: D("2031-02-15"), expectedFinishDate: D("2031-03-01") } });
      await prisma.projectActivity.update({ where: { id: a5.id }, data: { expectedStartDate: null, expectedFinishDate: null, startDate: D("2031-03-05"), dueDate: D("2031-03-20") } });
      const ids = async (q: Record<string, string>) => getActivityIds(await callPage(q));
      const same = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");

      check("E1 expectedStartDateAfter=2031-03-01 -> a1 (inclusive), a2; nulls and actual dates never match", same(await ids({ expectedStartDateAfter: "2031-03-01" }), [a1.id, a2.id]));
      check("E2 expectedStartDateBefore=2031-03-01 -> a1 (inclusive), a4 (standalone)", same(await ids({ expectedStartDateBefore: "2031-03-01" }), [a1.id, a4.id]));
      check("E3 expectedFinishDateAfter=2031-03-31 -> a1 (inclusive), a3", same(await ids({ expectedFinishDateAfter: "2031-03-31" }), [a1.id, a3.id]));
      check("E4 expectedFinishDateBefore=2031-03-01 -> a4 only (inclusive)", same(await ids({ expectedFinishDateBefore: "2031-03-01" }), [a4.id]));
      check("E5 start after 03-01 AND finish before 03-31 -> a1 (a2 has no finish)", same(await ids({ expectedStartDateAfter: "2031-03-01", expectedFinishDateBefore: "2031-03-31" }), [a1.id]));
      check("E6 all four together -> a1", same(await ids({ expectedStartDateAfter: "2031-03-01", expectedStartDateBefore: "2031-03-01", expectedFinishDateAfter: "2031-03-31", expectedFinishDateBefore: "2031-03-31" }), [a1.id]));
      check("E7 combined with status=IN_PROGRESS -> a2", same(await ids({ expectedStartDateAfter: "2031-03-01", status: "IN_PROGRESS" }), [a2.id]));
      check("E8 combined with assignedUserId=assigneeA -> a1, a2", same(await ids({ expectedStartDateAfter: "2031-03-01", assignedUserId: assigneeA.id }), [a1.id, a2.id]));
      check("E9 combined with projectId -> a1 (a4 is standalone)", same(await ids({ expectedStartDateBefore: "2031-03-01", projectId: project.id }), [a1.id]));
      check("E10 actual startDateAfter=2031-01-01 alone -> a5 (actual filter unchanged)", same(await ids({ startDateAfter: "2031-01-01" }), [a5.id]));
      check("E11 actual + expected (AND) -> none", same(await ids({ startDateAfter: "2031-01-01", expectedStartDateAfter: "2031-01-01" }), []));
      check("E12 malformed expected params are ignored (all 5)", same(await ids({ expectedStartDateAfter: "garbage", expectedFinishDateBefore: "2031-3-1", expectedStartDateBefore: "2031-13-45" }), allIds));
      check("E13 no expected filter -> rows with null expected dates remain (all 5)", same(await ids({}), allIds));
      const nullsTail = [a3.id, a5.id].sort();
      check("E14 sortBy=expectedStartDate asc -> a4, a1, a2, then nulls last (id tie-break)", (await ids({ sortBy: "expectedStartDate", sortOrder: "asc" })).join(",") === [a4.id, a1.id, a2.id, ...nullsTail].join(","));
      check("E15 sortBy=expectedStartDate desc -> a2, a1, a4, then nulls last (id tie-break)", (await ids({ sortBy: "expectedStartDate", sortOrder: "desc" })).join(",") === [a2.id, a1.id, a4.id, ...nullsTail].join(","));
      const r = await callPage({ page: "9", expectedFinishDateAfter: "2031-03-31" });
      check("E16 out-of-range page redirect keeps the expected filter in the URL", "redirectTo" in r && r.redirectTo.includes("expectedFinishDateAfter=2031-03-31") && r.redirectTo.includes("page=1"));
      // ── Actual / Expected Date Status (stored pairs only, never substituted) ──
      // Actual (startDate/dueDate): a1 none, a2 start only, a3 due only, a4 (standalone) both, a5 both.
      // Expected (from above): a1 both, a2 start only, a3 finish only, a4 both, a5 none.
      await prisma.projectActivity.update({ where: { id: a1.id }, data: { startDate: null, dueDate: null } });
      await prisma.projectActivity.update({ where: { id: a2.id }, data: { startDate: D("2030-05-01"), dueDate: null } });
      await prisma.projectActivity.update({ where: { id: a3.id }, data: { startDate: null, dueDate: D("2030-06-01") } });
      await prisma.projectActivity.update({ where: { id: a4.id }, data: { startDate: D("2030-01-01"), dueDate: D("2030-02-01") } });
      check("DS1 actualDateStatus=none -> a1", same(await ids({ actualDateStatus: "none" }), [a1.id]));
      check("DS2 actualDateStatus=partial -> a2 (start only), a3 (due only)", same(await ids({ actualDateStatus: "partial" }), [a2.id, a3.id]));
      check("DS3 actualDateStatus=complete -> a4 (standalone), a5", same(await ids({ actualDateStatus: "complete" }), [a4.id, a5.id]));
      check("DS4 expectedDateStatus=none -> a5 (its actual dates never count)", same(await ids({ expectedDateStatus: "none" }), [a5.id]));
      check("DS5 expectedDateStatus=partial -> a2, a3", same(await ids({ expectedDateStatus: "partial" }), [a2.id, a3.id]));
      check("DS6 expectedDateStatus=complete -> a1, a4", same(await ids({ expectedDateStatus: "complete" }), [a1.id, a4.id]));
      check("DS7 actual=complete AND expected=complete -> a4 (standalone included)", same(await ids({ actualDateStatus: "complete", expectedDateStatus: "complete" }), [a4.id]));
      check("DS8 actual=complete AND expected=none -> a5", same(await ids({ actualDateStatus: "complete", expectedDateStatus: "none" }), [a5.id]));
      check("DS9 actual=none AND expected=none -> none", same(await ids({ actualDateStatus: "none", expectedDateStatus: "none" }), []));
      check("DS10 combined with status=IN_PROGRESS -> a2", same(await ids({ expectedDateStatus: "partial", status: "IN_PROGRESS" }), [a2.id]));
      check("DS11 combined with projectId -> a1 (a4 is standalone)", same(await ids({ expectedDateStatus: "complete", projectId: project.id }), [a1.id]));
      check("DS12 combined with assignedUserId=assigneeA -> a2 (partial)", same(await ids({ actualDateStatus: "partial", assignedUserId: assigneeA.id }), [a2.id]));
      check("DS13 contradictory: actual=none + startDateAfter never widens -> none", same(await ids({ actualDateStatus: "none", startDateAfter: "2000-01-01" }), []));
      check("DS14 contradictory: expected=none + expectedStartDateAfter never widens -> none", same(await ids({ expectedDateStatus: "none", expectedStartDateAfter: "2000-01-01" }), []));
      check("DS15 unsupported values ignored (all 5)", same(await ids({ actualDateStatus: "bogus", expectedDateStatus: "" }), allIds));
      const rds = await callPage({ page: "9", actualDateStatus: "complete", expectedDateStatus: "none" });
      check("DS16 out-of-range page redirect keeps both date-status filters in the URL", "redirectTo" in rds && rds.redirectTo.includes("actualDateStatus=complete") && rds.redirectTo.includes("expectedDateStatus=none") && rds.redirectTo.includes("page=1"));
      check("DS17 sorting preserved: expected=complete + sortBy=expectedStartDate asc -> a4, a1", (await ids({ expectedDateStatus: "complete", sortBy: "expectedStartDate", sortOrder: "asc" })).join(",") === [a4.id, a1.id].join(","));
      const res = await callPage({ expectedStartDateAfter: "2031-03-01" });
      const [listEl] = "element" in res ? findElementsByType(res.element, ActivityList) : [];
      const row = (listEl?.props.activities as any[] | undefined)?.find((a) => a.id === a1.id);
      check("E17 serialized list rows carry the stored expected dates for the column", row?.expectedStartDate?.startsWith("2031-03-01") && row?.expectedFinishDate?.startsWith("2031-03-31"));
    }

    console.log("\n9/10. RBAC — department scope cannot be widened via query params...\n");
    currentSession = { user: { id: rbacUser.id, role: Role.IT_AGENT, customRoleId: null } };
    currentCookieDepartmentId = deptB.id;
    result = await callPage({});
    check("Default browsing on deptB (real membership) returns zero of deptA's fixture activities", getActivityIds(result).every((id) => !allIds.includes(id)));
    result = await callPage({ departmentId: deptA.id });
    check("Explicitly requesting deptA (not a member) via query params is denied, not leaked", "element" in result && findText(result.element, "Access denied"));
    result = await callPage({ departmentId: deptA.id, statusGroup: "completed", overdue: "true" });
    check("Explicit deptA + filters still denied — URL cannot widen access", "element" in result && findText(result.element, "Access denied"));
    result = await callPage({ departmentId: deptA.id, expectedStartDateAfter: "2000-01-01", expectedFinishDateBefore: "2100-01-01" });
    check("Expected date filters cannot widen access (explicit deptA still denied)", "element" in result && findText(result.element, "Access denied") && getActivityIds(result).length === 0);
    result = await callPage({ expectedStartDateAfter: "2000-01-01" });
    check("Expected date filter on deptB default browsing returns none of deptA's activities", getActivityIds(result).every((id) => !allIds.includes(id)));
    result = await callPage({ departmentId: deptA.id, actualDateStatus: "complete", expectedDateStatus: "complete" });
    check("Date Status filters cannot widen access (explicit deptA still denied)", "element" in result && findText(result.element, "Access denied") && getActivityIds(result).length === 0);
    result = await callPage({ actualDateStatus: "complete" });
    check("Date Status filter on deptB default browsing returns none of deptA's activities", getActivityIds(result).every((id) => !allIds.includes(id)));

    console.log("\n4. Keyboard accessibility / clickable card structure (structural check)...\n");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const cardsSource = readFileSync(join(process.cwd(), "components/dashboard/projects-kpi-cards.tsx"), "utf-8");
    check("Total Activities card links to /activities", cardsSource.includes('href: "/activities", ariaLabel'));
    check("Completed Activities card links to ?statusGroup=completed", cardsSource.includes('href: "/activities?statusGroup=completed"'));
    check("Overdue Activities card links to ?overdue=true", cardsSource.includes('href: "/activities?overdue=true"'));
    check("No card has href: null anymore (all 7 are clickable)", !cardsSource.includes("href: null"));
    check("Every clickable card has a focus-visible ring", cardsSource.includes("focus-visible:ring-2"));

    console.log("\n15. Clear filters returns to the canonical route (structural check)...\n");
    const filtersSource = readFileSync(join(process.cwd(), "components/activities/activity-filters.tsx"), "utf-8");
    // Reset clears every committed + still-pending param through the shared
    // useUrlFilterNavigation hook, which navigates to the bare pathname when
    // no param remains (verified end-to-end in the browser suite).
    const hookSource = readFileSync(join(process.cwd(), "hooks/use-url-filter-navigation.ts"), "utf-8");
    check(
      "Reset navigates to the bare pathname (no query string) — the canonical /activities route",
      /for \(const k of \[\.\.\.searchParams\.keys\(\), \.\.\.Object\.keys\(pending\)\]\) cleared\[k\] = null;\s*navigate\(cleared\)/.test(filtersSource) &&
        hookSource.includes("router.push(qs ? `${pathname}?${qs}` : pathname)")
    );
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.departmentMembership.deleteMany({ where: { id: { in: membershipIds } } });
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
