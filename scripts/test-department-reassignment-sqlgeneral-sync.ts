/**
 * Department Company reassignment followed by the REAL SQLGeneral user-sync
 * worker (processClaimedSqlGeneralUserSync, SQLGeneral API mocked — never
 * the real service). Establishes, with evidence, whether the Department
 * Settings guard for SQLGeneral-imported departments
 * (lib/services/department-placement-service.ts, codes
 * sync_managed_department / sync_managed_department_business_unit) is
 * necessary, and that the admin workflow it points to works.
 *
 * Where the guard refuses a move through the API, the same move is then
 * SIMULATED with a direct database update (exactly what the move would have
 * written) purely to observe what the next sync does with it — that is the
 * evidence for the guard. Every simulated move is on a throwaway fixture.
 *
 * Scenarios
 *   A. Unmapped department moved to another Company  -> guard 409; simulated:
 *      next sync auto-creates a duplicate under the source Company and moves
 *      the user's primary there (primary mode) / moves the HR grant there
 *      (secondary mode); repeated sync stable; moved row not reversed.
 *   B. Unmapped department moved into a Business Unit of the SAME Company
 *      -> guard 409; simulated: duplicate under the Company as well.
 *   C. Mapped department moved to another Company (direct) -> allowed;
 *      existing + new users keep landing in it, no duplicate, mapping and
 *      memberships preserved, user's own Company untouched, repeat stable.
 *   D. Mapped department moved into a Business Unit -> guard 409; simulated:
 *      the sync refuses the user ("approved_department_mapping_company_missing"),
 *      membership preserved but the user no longer syncs.
 *   E. Admin workflow: approve the SQLGeneral Department mapping first, then
 *      move -> allowed and sync keeps the department.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *          --experimental-test-module-mocks --import tsx scripts/test-department-reassignment-sqlgeneral-sync.ts
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, OrganizationNodeSource } from "@prisma/client";
import { normalizeCompanyName, normalizeDepartmentName } from "@/lib/services/organization-normalization";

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

const RUN = Date.now();
let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

async function main() {
  const realClient = await import("@/lib/sqlgeneral-api-client");
  let hrUsers: Record<string, { hr: string; company: string; companyId: string }> = {};
  let hrDepartments: any[] = [];
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: {
      ...realClient,
      findSqlGeneralUserByUsername: async (username: string) => {
        const u = hrUsers[username];
        if (!u) return { outcome: "not_found" as const };
        return { outcome: "unique" as const, user: { username, mail: null, hrDepartmentId: u.hr, department: null, companyId: u.companyId, company: u.company, active: true, managerAMAccountName: null, manager2AMAccountName: null, manager3AMAccountName: null } };
      },
      listAllSqlGeneralDepartments: async () => ({ ok: true, departments: hrDepartments }),
      verifySqlGeneralCompanyIdExists: async () => ({ ok: true, exists: true }),
      verifySqlGeneralDepartmentIdExists: async () => ({ ok: true, exists: true }),
    },
  });
  const svc = await import("@/lib/services/sqlgeneral-user-sync-service");
  const { PATCH } = await import("@/app/api/admin/departments/[id]/route");

  const userIds: string[] = [];
  const companyIds: string[] = [];
  const businessUnitIds: string[] = [];
  const C = (name: string) => `${name} ${RUN}`;

  const patch = (id: string, body: unknown) =>
    PATCH(new NextRequest("http://localhost/api/admin/departments/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const makeUser = async (tag: string) => {
    const u = await prisma.user.create({ data: { email: `sgr-${tag}-${RUN}@kinsen.gr`, name: `SGR ${tag}`, role: Role.USER, authProvider: AuthProvider.MICROSOFT, isActive: true } });
    userIds.push(u.id);
    return u.id;
  };
  let tick = 0;
  async function sync(userId: string, username: string) {
    const now = new Date(Date.now() + ++tick * 1000);
    await svc.enqueueOrRecoverSqlGeneralUserSync(userId, username);
    const row = await prisma.sqlGeneralUserSyncAttempt.findUniqueOrThrow({ where: { userId } });
    const token = `sgr-${userId}-${tick}`;
    await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId }, data: { status: "PROCESSING", claimedAt: now, claimToken: token } });
    const outcome = await svc.processClaimedSqlGeneralUserSync(row.id, token, now, hrDepartments);
    return { outcome, attempt: await prisma.sqlGeneralUserSyncAttempt.findUniqueOrThrow({ where: { userId } }) };
  }
  const user = (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, select: { departmentId: true, companyId: true } });
  const named = (name: string) => prisma.department.findMany({ where: { normalizedName: normalizeDepartmentName(name) }, select: { id: true, companyId: true, businessUnitId: true, importSource: true } });
  const activeIn = (userId: string, departmentId: string) => prisma.departmentMembership.findFirst({ where: { userId, departmentId, isActive: true }, select: { isPrimary: true, source: true } });

  try {
    // ── Fixture: two SQLGeneral-owned Companies with approved Company mappings, one Business Unit each ──
    const SG_A = `sgr-coA-${RUN}`;
    const SG_B = `sgr-coB-${RUN}`;
    const mkCompany = async (name: string) => {
      const c = await prisma.company.create({ data: { name, normalizedName: normalizeCompanyName(name), importSource: OrganizationNodeSource.SQLGENERAL } });
      companyIds.push(c.id);
      return c;
    };
    const coA = await mkCompany(C("SGR Alpha"));
    const coB = await mkCompany(C("SGR Beta"));
    const buA = await prisma.businessUnit.create({ data: { name: C("SGR BU Alpha"), companyId: coA.id } });
    const buB = await prisma.businessUnit.create({ data: { name: C("SGR BU Beta"), companyId: coB.id } });
    businessUnitIds.push(buA.id, buB.id);
    const admin = await prisma.user.create({ data: { email: `sgr-admin-${RUN}@example.com`, role: Role.ADMIN } });
    userIds.push(admin.id);
    check("Setup: SQLGeneral Company A mapping approved", (await svc.approveSqlGeneralCompanyMapping(SG_A, coA.id, admin.id)).ok === true);
    check("Setup: SQLGeneral Company B mapping approved", (await svc.approveSqlGeneralCompanyMapping(SG_B, coB.id, admin.id)).ok === true);

    const hrDept = (key: string, description: string) => ({ id: `sgr-hr-${key}-${RUN}`, description, isActive: true, parentDepartmentId: null, country: null, company: coA.name, companyShortname: "SGA", creationDate: null, updateTimestamp: null });
    const LOG = C("SGR Logistics");
    const PAY = C("SGR Payroll");
    const FIN = C("SGR Finance");
    const FIN2 = C("SGR Finance BU");
    const WRK = C("SGR Workflow");
    const HR = { log: hrDept("log", LOG), pay: hrDept("pay", PAY), fin: hrDept("fin", FIN), fin2: hrDept("fin2", FIN2), wrk: hrDept("wrk", WRK) };
    hrDepartments = Object.values(HR);
    const inA = (hr: string) => ({ hr, company: coA.name, companyId: SG_A });

    process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED = "true";
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };

    // Baseline: one user per HR department -> sync auto-creates each department directly under A.
    const users: Record<string, string> = {};
    for (const key of Object.keys(HR) as (keyof typeof HR)[]) {
      users[key] = await makeUser(key);
      hrUsers[`sgr-${key}`] = inA(HR[key].id);
      const { outcome } = await sync(users[key], `sgr-${key}`);
      check(`Baseline: ${key} user synced`, outcome === "succeeded");
    }
    const deptOf = async (name: string) => (await named(name))[0];
    const dLog = await deptOf(LOG);
    const dPay = await deptOf(PAY);
    const dFin = await deptOf(FIN);
    const dFin2 = await deptOf(FIN2);
    const dWrk = await deptOf(WRK);
    check("Baseline: every department auto-created directly under A, importSource SQLGENERAL", [dLog, dPay, dFin, dFin2, dWrk].every((d) => d.companyId === coA.id && d.businessUnitId === null && d.importSource === OrganizationNodeSource.SQLGENERAL));

    // ══════════ A. Unmapped -> other Company ══════════
    console.log("\n=== A. Unmapped SQLGeneral department moved to another Company ===\n");
    let res = await patch(dLog.id, { companyId: coB.id });
    check("A1. Guard: API refuses the move (409 sync_managed_department)", res.status === 409 && (await res.json()).code === "sync_managed_department");
    await prisma.department.update({ where: { id: dLog.id }, data: { companyId: coB.id } }); // simulate the move
    const logUserBefore = await user(users.log);
    let r = await sync(users.log, "sgr-log");
    const logRows = await named(LOG);
    const logDup = logRows.find((d) => d.id !== dLog.id);
    check("A2. Next sync succeeds but auto-creates a DUPLICATE 'Logistics' under the source Company A", r.outcome === "succeeded" && logRows.length === 2 && logDup?.companyId === coA.id && logDup?.importSource === OrganizationNodeSource.SQLGENERAL);
    const logUserAfter = await user(users.log);
    check("A3. The synced user's primary placement is moved OFF the reassigned department onto the duplicate", logUserBefore.departmentId === dLog.id && logUserAfter.departmentId === logDup?.id);
    check("A4. ...their membership in the reassigned department is no longer active (membership NOT preserved)", !(await activeIn(users.log, dLog.id)));
    check("A5. The reassigned department row itself is not moved back (still under B) — it is simply emptied", (await prisma.department.findUnique({ where: { id: dLog.id } }))?.companyId === coB.id);
    const newLog = await makeUser("log-new");
    hrUsers["sgr-log-new"] = inA(HR.log.id);
    await sync(newLog, "sgr-log-new");
    check("A6. A newly synced user of the same HR department lands in the duplicate, not the reassigned department", (await user(newLog)).departmentId === logDup?.id);
    await sync(users.log, "sgr-log");
    check("A7. Repeated sync: no further duplicate (stable at 2)", (await named(LOG)).length === 2);
    process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED = "false";
    const secLog = await makeUser("log-secondary");
    hrUsers["sgr-log-secondary"] = inA(HR.log.id);
    await sync(secLog, "sgr-log-secondary");
    check("A8. Secondary mode (primary gate off): the HR grant also goes to the duplicate, never the reassigned department", !!(await activeIn(secLog, logDup!.id)) && !(await activeIn(secLog, dLog.id)));
    process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED = "true";

    // ══════════ B. Unmapped -> Business Unit of the SAME Company ══════════
    console.log("\n=== B. Unmapped SQLGeneral department moved into a Business Unit of its own Company ===\n");
    res = await patch(dPay.id, { businessUnitId: buA.id });
    check("B1. Guard: API refuses it (409 sync_managed_department)", res.status === 409 && (await res.json()).code === "sync_managed_department");
    await prisma.department.update({ where: { id: dPay.id }, data: { businessUnitId: buA.id, companyId: null } }); // simulate
    r = await sync(users.pay, "sgr-pay");
    const payRows = await named(PAY);
    check("B2. Simulated: next sync auto-creates a duplicate 'Payroll' directly under A (lookup is by DIRECT company)", r.outcome === "succeeded" && payRows.length === 2 && payRows.some((d) => d.id !== dPay.id && d.companyId === coA.id));
    check("B3. ...and moves the user's primary onto it", (await user(users.pay)).departmentId !== dPay.id);

    // ══════════ C. Mapped -> other Company (direct) ══════════
    console.log("\n=== C. Mapped SQLGeneral department moved to another Company ===\n");
    const approveFin = await svc.approveSqlGeneralDepartmentMapping(HR.fin.id, dFin.id, admin.id);
    check("C0. SQLGeneral Department mapping approved for Finance", approveFin.ok === true, approveFin.ok ? undefined : (approveFin as { reason: string }).reason);
    const finMembershipBefore = await activeIn(users.fin, dFin.id);
    res = await patch(dFin.id, { companyId: coB.id });
    check("C1. API allows the move (approved mapping) -> 200, directly under B", res.status === 200 && (await prisma.department.findUnique({ where: { id: dFin.id } }))?.companyId === coB.id);
    r = await sync(users.fin, "sgr-fin");
    check("C2. Existing user re-synced: succeeds and stays in the moved department", r.outcome === "succeeded" && (await user(users.fin)).departmentId === dFin.id);
    const finMembershipAfter = await activeIn(users.fin, dFin.id);
    check("C3. ...membership preserved (same primary, same source)", !!finMembershipAfter && finMembershipAfter.isPrimary === finMembershipBefore?.isPrimary && finMembershipAfter.source === finMembershipBefore?.source);
    check("C4. ...user's own Company stays A (SQLGeneral resolves it from the user's HR company, independently)", (await user(users.fin)).companyId === coA.id);
    const newFin = await makeUser("fin-new");
    hrUsers["sgr-fin-new"] = inA(HR.fin.id);
    r = await sync(newFin, "sgr-fin-new");
    check("C5. Newly synced user with the ORIGINAL HR Company/Department lands in the moved department", r.outcome === "succeeded" && (await user(newFin)).departmentId === dFin.id);
    await sync(users.fin, "sgr-fin");
    check("C6. No duplicate 'Finance' created, repeated sync included", (await named(FIN)).length === 1);
    check("C7. Mapping still points at the moved department; placement not reversed", (await prisma.sqlGeneralDepartmentMapping.findUnique({ where: { sqlGeneralDepartmentId: HR.fin.id } }))?.departmentId === dFin.id && (await prisma.department.findUnique({ where: { id: dFin.id } }))?.companyId === coB.id);

    // ══════════ D. Mapped -> Business Unit ══════════
    console.log("\n=== D. Mapped SQLGeneral department moved into a Business Unit ===\n");
    check("D0. SQLGeneral Department mapping approved for Finance BU", (await svc.approveSqlGeneralDepartmentMapping(HR.fin2.id, dFin2.id, admin.id)).ok === true);
    res = await patch(dFin2.id, { businessUnitId: buB.id });
    check("D1. Guard: API refuses it (409 sync_managed_department_business_unit)", res.status === 409 && (await res.json()).code === "sync_managed_department_business_unit");
    await prisma.department.update({ where: { id: dFin2.id }, data: { businessUnitId: buB.id, companyId: null } }); // simulate
    r = await sync(users.fin2, "sgr-fin2");
    check("D2. Simulated: the sync REFUSES the user (mapped target has no direct Company)", r.outcome !== "succeeded" && /no longer has a Company/i.test(r.attempt.lastError ?? ""), `${r.outcome}: ${r.attempt.lastError}`);
    check("D3. ...existing membership is left in place (not removed), but the user no longer syncs", !!(await activeIn(users.fin2, dFin2.id)));
    const newFin2 = await makeUser("fin2-new");
    hrUsers["sgr-fin2-new"] = inA(HR.fin2.id);
    r = await sync(newFin2, "sgr-fin2-new");
    check("D4. ...and a new user of that HR department cannot be placed at all", r.outcome !== "succeeded" && (await user(newFin2)).departmentId === null);
    check("D5. No duplicate created in the mapped case", (await named(FIN2)).length === 1);

    // ══════════ E. Admin workflow ══════════
    console.log("\n=== E. Required admin workflow: approve the mapping first, then move ===\n");
    res = await patch(dWrk.id, { companyId: coB.id });
    check("E1. Before approval: move refused (409)", res.status === 409);
    check("E2. Approve the SQLGeneral Department mapping for the department", (await svc.approveSqlGeneralDepartmentMapping(HR.wrk.id, dWrk.id, admin.id)).ok === true);
    res = await patch(dWrk.id, { companyId: coB.id });
    check("E3. After approval: move allowed (200)", res.status === 200);
    r = await sync(users.wrk, "sgr-wrk");
    check("E4. Sync keeps the user in the moved department, no duplicate", r.outcome === "succeeded" && (await user(users.wrk)).departmentId === dWrk.id && (await named(WRK)).length === 1);
  } finally {
    delete process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED;
    console.log("\nCleaning up test data...\n");
    try {
      const depts = await prisma.department.findMany({ where: { name: { contains: String(RUN) } }, select: { id: true } });
      const deptIds = depts.map((d) => d.id);
      await prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { departmentId: { in: deptIds } }] } });
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.sqlGeneralDepartmentMapping.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.sqlGeneralCompanyMapping.deleteMany({ where: { companyId: { in: companyIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.department.deleteMany({ where: { id: { in: deptIds } } });
      await prisma.businessUnit.deleteMany({ where: { id: { in: businessUnitIds } } });
      await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
      check("Cleanup: no fixtures left", (await prisma.department.count({ where: { name: { contains: String(RUN) } } })) === 0 && (await prisma.company.count({ where: { name: { contains: String(RUN) } } })) === 0);
    } catch (err) {
      console.error("Cleanup failed:", err instanceof Error ? err.message : err);
      failed++;
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
