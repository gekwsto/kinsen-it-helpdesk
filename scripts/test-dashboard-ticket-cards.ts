/**
 * Verifies the Tickets Dashboard's clickable KPI cards against the CURRENT
 * (post status-group-dropdown-removal) contract of app/(main)/tickets/page.tsx:
 *
 *  - "all" (Total Tickets card): still produces an exact parity match with
 *    the Dashboard's own count — lifts the default non-closed scope so
 *    closed-status tickets are included too.
 *  - absent / "open" (Open card): still produces an exact parity match —
 *    the page's own implicit default (isClosed:false) is identical to what
 *    the old "open" group used to mean.
 *  - "closed" (Closed card): no longer filters the All Tickets list at
 *    all — it now REDIRECTS to the dedicated /tickets/closed page (the
 *    actual fix for the Finance/"In Progress" bug: closed scoping and a
 *    specific statusId selection used to be two independently-computed
 *    conditions that could silently contradict each other and zero out a
 *    real match; there is now exactly one page for "closed").
 *  - "in_progress" (In Progress card): exact parity with the Dashboard's
 *    count — commit 6d075b7 deliberately re-introduced the narrowing, so the
 *    list ANDs in the same buildTicketStatusGroupCondition("in_progress")
 *    the card counts with.
 *
 * Must run with --experimental-test-module-mocks.
 * Usage: npx tsx --experimental-test-module-mocks scripts/test-dashboard-ticket-cards.ts
 */
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { buildTicketStatusGroupCondition, type TicketStatusGroup } from "@/lib/services/ticket-status-groups";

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

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  // Dynamically imported (never a static top-level import in this file) so
  // that mock.module("next/headers", ...) above has already registered
  // before department-scope-service.ts's own transitive import of
  // lib/services/workspace-service.ts (which calls next/headers's cookies())
  // is first resolved — a static import here would load the real,
  // unmocked cookies() first and lock that binding in for every later
  // importer sharing the module cache, including the dynamically-imported
  // page below.
  const { buildTicketListWhere } = await import("@/lib/services/department-scope-service");
  const { default: AllTicketsPage } = await import("@/app/(main)/tickets/page");
  const { TicketTable } = await import("@/components/tickets/ticket-table");

  const userIds: string[] = [];
  const departmentIds: string[] = [];
  const statusIds: string[] = [];
  const priorityIds: string[] = [];
  const ticketIds: string[] = [];
  const mergedChildIds: string[] = [];
  const cancelReasonIds: string[] = [];

  try {
    const dept = await createDepartment({ name: `Dash Ticket Cards Dept ${RUN_ID}`, slug: `dash-ticket-cards-dept-${RUN_ID}` });
    departmentIds.push(dept.id);
    // createDepartment() now also creates its own starter TicketStatus set
    // (STARTER_STATUSES: Open/In Progress/Pending User/Resolved/Closed/
    // Cancelled) — cleared here so this test's own three custom-semantics
    // statuses below (in particular "Resolved" deliberately marked
    // isClosed:true, unlike the starter one) can be created under the same
    // names without colliding with @@unique([departmentId, name]).
    await prisma.ticketStatus.deleteMany({ where: { departmentId: dept.id } });

    const openStatus = await prisma.ticketStatus.create({ data: { name: "Open", color: "#3b82f6", departmentId: dept.id, isClosed: false, isDefault: true, order: 1 } });
    statusIds.push(openStatus.id);
    const inProgressStatus = await prisma.ticketStatus.create({ data: { name: "In Progress", color: "#f59e0b", departmentId: dept.id, isClosed: false, order: 2 } });
    statusIds.push(inProgressStatus.id);
    // Deliberately named "Resolved" (not containing "Progress") — proves the
    // "closed" group is defined by isClosed, never by name matching.
    const closedStatus = await prisma.ticketStatus.create({ data: { name: "Resolved", color: "#10b981", departmentId: dept.id, isClosed: true, order: 3 } });
    statusIds.push(closedStatus.id);

    const priority = await prisma.ticketPriority.create({ data: { name: `Dash Test Priority ${RUN_ID}`, color: "#888", level: 1, departmentId: dept.id } });
    priorityIds.push(priority.id);

    const requester = await prisma.user.create({ data: { email: `dash-ticket-requester-${RUN_ID}@example.com`, authProvider: AuthProvider.CREDENTIALS, role: Role.USER, departmentId: dept.id } });
    userIds.push(requester.id);
    const adminUser = await prisma.user.create({ data: { email: `dash-ticket-admin-${RUN_ID}@example.com`, authProvider: AuthProvider.CREDENTIALS, role: Role.ADMIN } });
    userIds.push(adminUser.id);

    const mkTicket = (statusId: string, source: "WEB" | "EMAIL") =>
      prisma.ticket.create({
        data: {
          title: `Dash Test Ticket ${RUN_ID} ${statusId}-${source}-${Math.random()}`,
          description: "fixture",
          departmentId: dept.id,
          requesterId: requester.id,
          statusId,
          priorityId: priority.id,
          source: source as any,
        },
      });

    const t1 = await mkTicket(openStatus.id, "WEB");
    const t2 = await mkTicket(inProgressStatus.id, "WEB");
    const t3 = await mkTicket(closedStatus.id, "WEB");
    const t4 = await mkTicket(openStatus.id, "EMAIL");
    ticketIds.push(t1.id, t2.id, t3.id, t4.id);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    currentCookieDepartmentId = dept.id;

    const ticketScope = await buildTicketListWhere(adminUser.id, Role.ADMIN, dept.id);
    const ticketWhere = "denied" in ticketScope ? { id: { in: [] as string[] } } : ticketScope;

    const callList = async (params: Record<string, string>): Promise<{ total: number; ids: string[] } | { redirectTo: string }> => {
      try {
        const element = await AllTicketsPage({ searchParams: Promise.resolve(params) });
        const [tableEl] = findElementsByType(element, TicketTable);
        // TicketTable now receives a single `pagination: PaginationMeta`
        // prop (lib/pagination.ts) instead of a separate `total` — see
        // components/tickets/ticket-table.tsx.
        return { total: tableEl?.props.pagination?.totalCount as number, ids: (tableEl?.props.tickets as any[])?.map((t) => t.id) ?? [] };
      } catch (err: any) {
        if (typeof err?.digest === "string" && err.digest.startsWith("NEXT_REDIRECT")) {
          return { redirectTo: err.digest.split(";")[2] ?? "" };
        }
        throw err;
      }
    };

    // "all" and absent/"open" still guarantee exact Dashboard-count/List-result
    // parity — both are still real, single, unambiguous scope decisions.
    const parityGroups: { group: Extract<TicketStatusGroup, "all" | "open">; expectedIds: string[] }[] = [
      { group: "all", expectedIds: [t1.id, t2.id, t3.id, t4.id] },
      { group: "open", expectedIds: [t1.id, t2.id, t4.id] },
    ];
    for (const { group, expectedIds } of parityGroups) {
      console.log(`\nGroup "${group}"...\n`);
      const dashboardCount = await prisma.ticket.count({ where: { AND: [ticketWhere, buildTicketStatusGroupCondition(group) ?? {}] } });
      check(`Dashboard count for "${group}" matches the expected fixture count (${expectedIds.length})`, dashboardCount === expectedIds.length);

      // Explicit departmentId=dept.id (not the active-workspace cookie, which
      // no longer influences list scope — see app/(main)/tickets/page.tsx's
      // effectiveDepartmentId doc comment) is what represents "viewing this
      // dashboard's department" now; ADMIN with no departmentId at all means
      // the true company-wide union, which would also see fixtures from
      // other tests/departments in a shared dev DB and break this parity
      // check for an unrelated reason.
      const listResult = await callList(group === "open" ? { departmentId: dept.id } : { status: group, departmentId: dept.id });
      if (!("total" in listResult)) { check(`List result for "${group}" did not unexpectedly redirect`, false); continue; }
      check(`List result for "${group}" has the same total as the dashboard count`, listResult.total === dashboardCount);
      check(`List result for "${group}" contains exactly the expected tickets`, listResult.ids.slice().sort().join(",") === expectedIds.slice().sort().join(","));
    }

    console.log("\nGroup \"closed\" — the list page no longer filters, it redirects to the dedicated Closed Tickets page...\n");
    const closedDashboardCount = await prisma.ticket.count({ where: { AND: [ticketWhere, buildTicketStatusGroupCondition("closed")!] } });
    check("Dashboard count for \"closed\" matches the expected fixture count (1)", closedDashboardCount === 1);
    const closedListResult = await callList({ status: "closed", departmentId: dept.id });
    check("?status=closed on All Tickets redirects (never silently returns an empty/wrong scope)", "redirectTo" in closedListResult);
    if ("redirectTo" in closedListResult) {
      check("...specifically to /tickets/closed (the actual canonical closed-tickets page)", closedListResult.redirectTo.startsWith("/tickets/closed"));
    }

    console.log("\nGroup \"in_progress\" — the List page narrows to exactly the Dashboard's own condition (owner commit 6d075b7)...\n");
    const inProgressDashboardCount = await prisma.ticket.count({ where: { AND: [ticketWhere, buildTicketStatusGroupCondition("in_progress")!] } });
    check("Dashboard count for \"in_progress\" matches the expected fixture count (1)", inProgressDashboardCount === 1);
    const inProgressListResult = await callList({ status: "in_progress", departmentId: dept.id });
    if (!("total" in inProgressListResult)) {
      check("?status=in_progress on All Tickets does not redirect", false);
    } else {
      // Commit 6d075b7 ("quick fix for in progress tickets bug") deliberately
      // re-introduced the narrowing: ?status=in_progress ANDs in the same
      // buildTicketStatusGroupCondition("in_progress") the Dashboard counts
      // with (and narrows the Status dropdown's options to match), so the
      // card's count and the list behind it are the same population.
      check("?status=in_progress has the same total as the Dashboard's In Progress count", inProgressListResult.total === inProgressDashboardCount);
      check("?status=in_progress shows exactly the In Progress ticket (t2) — not the broader Open view", inProgressListResult.ids.slice().sort().join(",") === [t2.id].join(","));
    }

    console.log("\nSource = EMAIL...\n");
    const dashboardEmailCount = await prisma.ticket.count({ where: { ...ticketWhere, source: "EMAIL" } });
    check("Dashboard email-source count matches the expected fixture count (1)", dashboardEmailCount === 1);
    const emailListResult = await callList({ source: "EMAIL", departmentId: dept.id });
    if (!("total" in emailListResult)) {
      check("List result for source=EMAIL did not unexpectedly redirect", false);
    } else {
      check("List result for source=EMAIL has the same total as the dashboard count", emailListResult.total === dashboardEmailCount);
      check("List result for source=EMAIL contains exactly t4", emailListResult.ids.join(",") === t4.id);
    }

    // ── Owner decision: Total = every authorized ticket, incl. Cancelled and Merged ──
    console.log("\nTotal card vs All Tickets (?status=all) incl. Cancelled and Merged...\n");
    const { ensureMergedStatusForDepartment } = await import("@/lib/services/ticket-merge-status");
    const { CLOSED_TICKETS_POPULATION } = await import("@/lib/services/ticket-status-groups");
    const cancelledStatus = await prisma.ticketStatus.create({ data: { name: "Cancelled", color: "#6b7280", departmentId: dept.id, isClosed: true, order: 4 } });
    statusIds.push(cancelledStatus.id);
    const cancelReason = await prisma.ticketCancelReason.create({ data: { name: `Dash Cancel ${RUN_ID}`, departmentId: dept.id, isActive: true } as any });
    cancelReasonIds.push(cancelReason.id);
    const t5 = await prisma.ticket.create({ data: { title: `Dash Test Ticket ${RUN_ID} cancelled`, description: "fixture", departmentId: dept.id, requesterId: requester.id, statusId: cancelledStatus.id, priorityId: priority.id, cancelReasonId: cancelReason.id } });
    ticketIds.push(t5.id);
    const mergedStatus = await ensureMergedStatusForDepartment(prisma, dept.id);
    const t6 = await prisma.ticket.create({ data: { title: `Dash Test Ticket ${RUN_ID} merged child`, description: "fixture", departmentId: dept.id, requesterId: requester.id, statusId: mergedStatus.id, priorityId: priority.id, mergedIntoId: t1.id, mergedAt: new Date() } });
    mergedChildIds.push(t6.id);
    ticketIds.push(t6.id);

    const totalCard = await prisma.ticket.count({ where: ticketWhere }); // exactly the dashboard page's Total query
    check("Total card counts every authorized ticket incl. the cancelled and the merged one (6)", totalCard === 6);
    const allList = await callList({ status: "all", departmentId: dept.id, pageSize: "100" });
    if (!("total" in allList)) {
      check("?status=all did not unexpectedly redirect", false);
    } else {
      check("Total card and ?status=all list have the same total", allList.total === totalCard);
      check("?status=all lists exactly the same tickets (incl. Cancelled t5 and Merged t6)", allList.ids.slice().sort().join(",") === [t1.id, t2.id, t3.id, t4.id, t5.id, t6.id].sort().join(","));
    }
    const activeQueue = await callList({ departmentId: dept.id });
    check("Default active queue unchanged: no closed, cancelled or merged ticket", "ids" in activeQueue && activeQueue.ids.slice().sort().join(",") === [t1.id, t2.id, t4.id].sort().join(","));
    const mergedFilter = await callList({ status: "all", statusId: mergedStatus.id, departmentId: dept.id });
    check("Merged status filter within All Tickets lists exactly the merged child", "ids" in mergedFilter && mergedFilter.ids.join(",") === t6.id);
    const cancelledFilter = await callList({ status: "all", statusId: cancelledStatus.id, departmentId: dept.id });
    check("Cancelled status filter within All Tickets lists exactly the cancelled ticket", "ids" in cancelledFilter && cancelledFilter.ids.join(",") === t5.id);
    const closedPop = await prisma.ticket.findMany({ where: { AND: [ticketWhere, CLOSED_TICKETS_POPULATION] }, select: { id: true } });
    check("Closed population (card + /tickets/closed) still excludes the merged child: resolved/closed t3 + cancelled t5 only", closedPop.map((t) => t.id).sort().join(",") === [t3.id, t5.id].sort().join(","));
    const t6Row = await prisma.ticket.findUniqueOrThrow({ where: { id: t6.id } });
    check("Merged child keeps closedAt null (no fabricated resolution timestamp)", t6Row.closedAt === null);

    console.log("\nKeyboard accessibility of the KPI cards (structural check)...\n");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const kpiCardsSource = readFileSync(join(process.cwd(), "components/dashboard/kpi-cards.tsx"), "utf-8");
    check("Each card is wrapped in a next/link <Link> (a real, natively keyboard-focusable/Enter-activatable anchor)", kpiCardsSource.includes('<Link\n') || kpiCardsSource.includes("<Link "));
    check("Each card link has a descriptive aria-label", kpiCardsSource.includes("aria-label={card.ariaLabel}"));
    check("Each card link has a visible focus-visible ring (not just a mouse hover state)", kpiCardsSource.includes("focus-visible:ring-2"));
    check("Total Tickets card links to ?status=all", kpiCardsSource.includes('href: "/tickets?status=all"'));
    check("Open card links directly to the dedicated /tickets/open page", kpiCardsSource.includes('href: "/tickets/open"'));
    check("In Progress card links to ?status=in_progress", kpiCardsSource.includes('href: "/tickets?status=in_progress"'));
    check("Closed card links directly to the dedicated /tickets/closed page", kpiCardsSource.includes('href: "/tickets/closed"'));
    check("From Email card links to ?source=EMAIL", kpiCardsSource.includes('href: "/tickets?source=EMAIL"'));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.ticket.deleteMany({ where: { id: { in: mergedChildIds } } });
      await prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } });
      await prisma.ticketCancelReason.deleteMany({ where: { id: { in: cancelReasonIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: departmentIds } } });
      // By departmentId, not just priorityIds — createDepartment() also
      // seeds its own starter TicketPriority rows (RESTRICT FK), not just
      // the one this fixture explicitly created.
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.department.deleteMany({ where: { id: { in: departmentIds } } });
    } catch (err) {
      console.warn("Cleanup failed (non-fatal):", err instanceof Error ? err.message : err);
    }
    await prisma.$disconnect();
  }

  printSummaryAndExit();
}

main();
