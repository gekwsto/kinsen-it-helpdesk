/**
 * Focused verification of the system "Merged" status recreation
 * (lib/services/ticket-merge-status.ts ensureMergedStatusForDepartment),
 * complementing test-ticket-merge.ts (1c/1d, 11m, 11o-11r):
 *
 *   A. Conflict on the (departmentId, name) unique index — the path a
 *      concurrent recreation can take — handled deterministically: a stale
 *      "name is free" read while a custom "Merged" exists ends in the
 *      fallback "Merged (System)", never an error, never the custom row.
 *   B. A custom status named "Merged" is never returned as the system
 *      status, and is left unchanged.
 *   C. Unrelated database errors are NOT swallowed (FK violation surfaces).
 *   D. A failed recreation inside a merge cannot leave an inconsistent
 *      merge: the whole transaction rolls back (no child merged, statuses
 *      unchanged, no system status persisted).
 *   E. Repeated concurrent recreation (separate transactions), with and
 *      without a custom "Merged": every caller succeeds, exactly one system
 *      status, all callers get the same row.
 *   F. Repeated concurrent first merges in departments whose unused system
 *      status was deleted: every merge succeeds, exactly one system status,
 *      every child uses it.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *          --experimental-test-module-mocks --import tsx scripts/test-ticket-merge-status-recreation.ts
 */
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

const RUN = Date.now();
const T = `TMSR${RUN}`;
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0, failedCount: 0 }) } });

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: () => {} } });
  // Failure injection for D only: the REAL recreation runs, then an error is
  // thrown for the flagged department — simulating a failure after the insert.
  const realStatus = await import("@/lib/services/ticket-merge-status");
  let failForDepartmentId: string | null = null;
  mock.module("@/lib/services/ticket-merge-status", {
    namedExports: {
      ...realStatus,
      ensureMergedStatusForDepartment: async (db: any, departmentId: string) => {
        const s = await realStatus.ensureMergedStatusForDepartment(db, departmentId);
        if (departmentId === failForDepartmentId) throw new Error("injected recreation failure");
        return s;
      },
    },
  });
  const { prisma } = await import("@/lib/prisma");
  const { Role, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const mergeSvc = await import("@/lib/services/ticket-merge-service");
  const ensure = realStatus.ensureMergedStatusForDepartment;
  const SYS = realStatus.MERGED_STATUS_SYSTEM_KEY;

  const ids = { users: [] as string[], depts: [] as string[], tickets: [] as string[] };
  const systemRows = (departmentId: string) => prisma.ticketStatus.findMany({ where: { departmentId, systemKey: SYS } });
  const dropUnusedSystem = async (departmentId: string) => {
    for (const s of await systemRows(departmentId)) await prisma.$executeRawUnsafe(`DELETE FROM "TicketStatus" WHERE "id" = $1`, s.id);
  };
  const mkDept = async (label: string) => {
    const d = await createDepartment({ name: `${T} ${label}` });
    ids.depts.push(d.id);
    return d;
  };
  const openStatus = (departmentId: string) => prisma.ticketStatus.findFirstOrThrow({ where: { departmentId, isClosed: false, systemKey: null }, orderBy: { order: "asc" } });

  try {
    const admin = await prisma.user.create({ data: { email: `tmsr-admin-${RUN}@example.com`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    const requester = await prisma.user.create({ data: { email: `tmsr-req-${RUN}@example.com`, name: `${T} requester`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(admin.id, requester.id);
    const actor = { userId: admin.id, role: Role.ADMIN, customRoleId: null };
    const mkTicket = async (departmentId: string, key: string) => {
      const t = await prisma.ticket.create({ data: { title: `${T} ${key}`, description: "fixture", requesterId: requester.id, departmentId, statusId: (await openStatus(departmentId)).id } });
      ids.tickets.push(t.id);
      return t;
    };

    // ══════════ A + B. Name-index conflict, custom "Merged" ══════════
    console.log("\n=== A/B. Conflict on the name index; custom \"Merged\" ===\n");
    const dA = await mkDept("Name conflict");
    await dropUnusedSystem(dA.id);
    const custom = await prisma.ticketStatus.create({ data: { name: "Merged", color: "#123456", departmentId: dA.id, order: 7 } });
    // Stale read: the "is the name free?" lookup reports free although the
    // custom "Merged" exists — exactly what a racing caller can observe.
    const staleDb = new Proxy(prisma, {
      get(target, prop) {
        if (prop !== "ticketStatus") return (target as any)[prop];
        const ts = (target as any).ticketStatus;
        return new Proxy(ts, {
          get(t2, p2) {
            if (p2 === "findFirst") return async (args: any) => (args?.where?.name !== undefined ? null : ts.findFirst(args));
            return (t2 as any)[p2];
          },
        });
      },
    }) as typeof prisma;
    let a: Awaited<ReturnType<typeof ensure>> | null = null;
    let aErr: unknown = null;
    try { a = await ensure(staleDb, dA.id); } catch (e) { aErr = e; }
    check("A1. Insert colliding on (departmentId, name) does not throw", aErr === null, String(aErr));
    check("A2. ...falls back to the system 'Merged (System)' status", a?.name === "Merged (System)" && a?.systemKey === SYS && a?.isClosed === true);
    check("B1. The custom 'Merged' is never returned as the system status", !!a && a.id !== custom.id);
    const customAfter = await prisma.ticketStatus.findUniqueOrThrow({ where: { id: custom.id } });
    check("B2. Custom 'Merged' unchanged (name, color, order, not system)", customAfter.name === "Merged" && customAfter.color === "#123456" && customAfter.order === 7 && customAfter.systemKey === null);
    check("A3. Exactly one system status in the department", (await systemRows(dA.id)).length === 1);
    const again = await ensure(prisma, dA.id);
    check("B3. With both present, the system one is returned (idempotent)", again.id === a?.id);

    // ══════════ C. Unrelated errors surface ══════════
    console.log("\n=== C. Unrelated database errors are not swallowed ===\n");
    let cErr: unknown = null;
    try { await ensure(prisma, `missing-department-${RUN}`); } catch (e) { cErr = e; }
    check("C1. Recreation for a non-existent department throws (FK violation surfaces)", cErr !== null);
    check("C2. ...and writes nothing", (await prisma.ticketStatus.count({ where: { departmentId: `missing-department-${RUN}` } })) === 0);

    // ══════════ D. Failed recreation inside a merge ══════════
    console.log("\n=== D. Failed recreation cannot leave an inconsistent merge ===\n");
    const dD = await mkDept("Injected failure");
    await dropUnusedSystem(dD.id);
    const parent = await mkTicket(dD.id, "D parent");
    const child = await mkTicket(dD.id, "D child");
    failForDepartmentId = dD.id;
    let dErr: unknown = null;
    try { await mergeSvc.mergeTickets(actor, { parentTicketId: parent.id, childTicketIds: [child.id] }); } catch (e) { dErr = e; }
    failForDepartmentId = null;
    const childAfter = await prisma.ticket.findUniqueOrThrow({ where: { id: child.id } });
    const parentAfter = await prisma.ticket.findUniqueOrThrow({ where: { id: parent.id } });
    check("D1. The merge fails", dErr !== null);
    check("D2. Child not merged, its status unchanged", childAfter.mergedIntoId === null && childAfter.mergedAt === null && childAfter.statusId === child.statusId);
    check("D3. Parent unchanged", parentAfter.statusId === parent.statusId && parentAfter.updatedAt.getTime() === parent.updatedAt.getTime());
    check("D4. The status inserted before the failure was rolled back with the merge", (await systemRows(dD.id)).length === 0);
    const retry = await mergeSvc.mergeTickets(actor, { parentTicketId: parent.id, childTicketIds: [child.id] });
    const sysD = await systemRows(dD.id);
    check("D5. Retrying without the failure succeeds with exactly one system status", !!retry && sysD.length === 1 && (await prisma.ticket.findUniqueOrThrow({ where: { id: child.id } })).statusId === sysD[0].id);

    // ══════════ E. Repeated concurrent recreation ══════════
    console.log("\n=== E. Repeated concurrent recreation (10 rounds x 6 transactions, twice) ===\n");
    const dE = await mkDept("Concurrent plain");
    const dE2 = await mkDept("Concurrent custom");
    await dropUnusedSystem(dE2.id);
    const custom2 = await prisma.ticketStatus.create({ data: { name: "Merged", color: "#654321", departmentId: dE2.id, order: 8 } });
    for (const [label, dept, expectedName] of [["plain", dE, "Merged"], ["custom present", dE2, "Merged (System)"]] as const) {
      const problems: string[] = [];
      for (let round = 1; round <= 10; round++) {
        await dropUnusedSystem(dept.id);
        const results = await Promise.allSettled(Array.from({ length: 6 }, () => prisma.$transaction((tx) => ensure(tx, dept.id))));
        const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof ensure>>> => r.status === "fulfilled").map((r) => r.value);
        const rows = await systemRows(dept.id);
        if (ok.length !== 6) problems.push(`round ${round}: ${6 - ok.length} rejected (${results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason?.code ?? (r as PromiseRejectedResult).reason)).join(",")})`);
        else if (rows.length !== 1 || ok.some((s) => s.id !== rows[0].id) || rows[0].name !== expectedName) problems.push(`round ${round}: rows=${rows.length} names=${rows.map((r) => r.name)}`);
        else if (ok.some((s) => s.id === custom2.id)) problems.push(`round ${round}: custom returned`);
      }
      check(`E. (${label}) all 60 concurrent recreations succeed, one system '${expectedName}' per round, same row for every caller`, problems.length === 0, problems.join(" | "));
    }
    const custom2After = await prisma.ticketStatus.findUniqueOrThrow({ where: { id: custom2.id } });
    check("E. Custom 'Merged' untouched after all rounds", custom2After.name === "Merged" && custom2After.color === "#654321" && custom2After.systemKey === null);

    // ══════════ F. Repeated concurrent first merges ══════════
    console.log("\n=== F. Repeated concurrent first merges (5 rounds x 3 merges) ===\n");
    const fProblems: string[] = [];
    for (let round = 1; round <= 5; round++) {
      const dF = await mkDept(`Concurrent merges ${round}`);
      await dropUnusedSystem(dF.id);
      const pairs = [] as { parentId: string; childId: string }[];
      for (let i = 0; i < 3; i++) pairs.push({ parentId: (await mkTicket(dF.id, `F${round} p${i}`)).id, childId: (await mkTicket(dF.id, `F${round} c${i}`)).id });
      const results = await Promise.allSettled(pairs.map((p) => mergeSvc.mergeTickets(actor, { parentTicketId: p.parentId, childTicketIds: [p.childId] })));
      const rows = await systemRows(dF.id);
      const children = await prisma.ticket.findMany({ where: { id: { in: pairs.map((p) => p.childId) } }, select: { statusId: true, mergedIntoId: true } });
      const rejected = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason?.code ?? (r as PromiseRejectedResult).reason));
      if (rejected.length) fProblems.push(`round ${round}: rejected ${rejected.join(",")}`);
      else if (rows.length !== 1 || children.some((c) => c.statusId !== rows[0].id || !c.mergedIntoId)) fProblems.push(`round ${round}: rows=${rows.length}`);
    }
    check("F. 15 concurrent first merges over 5 rounds: all succeed, one system status per department, every child uses it", fProblems.length === 0, fProblems.join(" | "));
  } finally {
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.error("cleanup children", e.message));
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.error("cleanup tickets", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    for (const t of ["ticketCategory", "slaPolicy", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      if (t === "slaPolicy") { await (prisma as any).slaPolicy?.deleteMany({ where: { priority: { departmentId: { in: ids.depts } } } }).catch(() => {}); continue; }
      await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.department.count({ where: { name: { startsWith: T } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } }));
    check("Cleanup: no fixtures left", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("crashed:", e); process.exit(1); });
