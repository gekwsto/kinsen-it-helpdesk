/**
 * Department Company reassignment followed by REAL Microsoft Directory Sync
 * (runOrganizationDirectorySync with a mocked Graph `GET /users` — never a
 * real tenant). Establishes, with evidence, what happens to a Department
 * after an admin moves it to another Company through the Department
 * Settings form (PATCH /api/admin/departments/[id]):
 *
 *   - mapped Department (has an approved MicrosoftDepartmentMapping) moved
 *     directly under another Company;
 *   - unmapped Department with an identically-named Department in the
 *     target Company (direct move refused; move into a Business Unit);
 *   - existing users re-synced, newly discovered users carrying the
 *     ORIGINAL Microsoft Company/Department values, users of the NEW
 *     Company carrying the same Department value, repeated runs;
 *   - no duplicate named Department, no automatic reversal of the manual
 *     placement, no membership removal/reassignment of existing users;
 *   - the same after-move behavior through the SIGN-IN sync
 *     (syncMicrosoftUserDepartment, Graph /me mocked) — section 4.
 *
 * Primary placement here is Microsoft's (SQLGENERAL_PRIMARY_PLACEMENT_ENABLED
 * unset — the default); with that gate on, Microsoft never places primaries.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *          --experimental-test-module-mocks --import tsx scripts/test-department-reassignment-microsoft-sync.ts
 */
process.env.GRAPH_TENANT_ID = "aaaaaaaa-1111-2222-3333-444444444444";
process.env.GRAPH_CLIENT_ID = "bbbbbbbb-1111-2222-3333-444444444444";
process.env.GRAPH_CLIENT_SECRET = "mock-graph-client-secret-1234567890";
delete process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED;

import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { Role, DepartmentRole, MicrosoftMappingSourceType } from "@prisma/client";
import { normalizeCompanyName, normalizeDepartmentName, UNASSIGNED_NODE_NAME } from "@/lib/services/organization-normalization";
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

const RUN = Date.now();
let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

const originalFetch = global.fetch;
function graphReturns(users: unknown[]) {
  global.fetch = (async (input: any) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("login.microsoftonline.com")) return new Response(JSON.stringify({ access_token: "mock" }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ value: users }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

async function main() {
  const { PATCH } = await import("@/app/api/admin/departments/[id]/route");
  const { runOrganizationDirectorySync } = await import("@/lib/services/organization-directory-sync-service");
  const { createMapping } = await import("@/lib/services/microsoft-mapping-service");

  const companyIds: string[] = [];
  const businessUnitIds: string[] = [];
  const departmentIds: string[] = [];
  const mappingIds: string[] = [];
  const globalUnassignedWhere = { companyId: null, businessUnitId: null, normalizedName: normalizeDepartmentName(UNASSIGNED_NODE_NAME) };
  const globalUnassignedBefore = new Set((await prisma.department.findMany({ where: globalUnassignedWhere, select: { id: true } })).map((d) => d.id));

  const patch = (id: string, body: unknown) =>
    PATCH(new NextRequest("http://localhost/api/admin/departments/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const userByOid = (oid: string) => prisma.user.findUnique({ where: { microsoftUserId: oid }, include: { department: true } });
  const activeMembership = (userId: string, departmentId: string) => prisma.departmentMembership.findFirst({ where: { userId, departmentId, isActive: true } });
  const countNamed = (name: string) => prisma.department.count({ where: { normalizedName: normalizeDepartmentName(name) } });

  try {
    // ── Fixture ──
    const mkCompany = async (label: string) => {
      const name = `MSR ${label} ${RUN}`;
      const c = await prisma.company.create({ data: { name, normalizedName: normalizeCompanyName(name) } });
      companyIds.push(c.id);
      return c;
    };
    const companyA = await mkCompany("Alpha");
    const companyB = await mkCompany("Beta");
    const buB = await prisma.businessUnit.create({ data: { name: `MSR BU Beta ${RUN}`, companyId: companyB.id } });
    businessUnitIds.push(buB.id);
    const FIELD = `Field Ops ${RUN}`;
    const WAREHOUSE = `Warehouse ${RUN}`;
    const mk = async (name: string, companyId: string) => {
      const d = await createDepartment({ name, companyId });
      departmentIds.push(d.id);
      return d;
    };
    const mappedDept = await mk(FIELD, companyA.id); // A / Field Ops — has a Microsoft mapping
    const unmappedDept = await mk(WAREHOUSE, companyA.id); // A / Warehouse — no mapping
    const warehouseB = await mk(WAREHOUSE, companyB.id); // B / Warehouse — identical name, other company
    const mapping = await createMapping({ sourceType: MicrosoftMappingSourceType.PROFILE_DEPARTMENT, microsoftValue: FIELD, departmentId: mappedDept.id, role: Role.USER, departmentRole: DepartmentRole.AGENT_ASSIGNEE });
    mappingIds.push(mapping.id);

    const g = (key: string, company: string, department: string) => ({
      id: `msr-${key}-${RUN}`, userType: "Member", mail: `msr-${key}-${RUN}@kinsen.gr`, displayName: `MSR ${key}`, companyName: company, department, accountEnabled: true,
    });
    const existing = [g("e1", companyA.name, FIELD), g("e2", companyA.name, WAREHOUSE), g("e3", companyB.name, WAREHOUSE)];

    console.log("\n=== 0. Baseline sync before any reassignment ===\n");
    graphReturns(existing);
    check("0. Baseline sync ok", (await runOrganizationDirectorySync()).ok === true);
    const e1 = (await userByOid(`msr-e1-${RUN}`))!;
    const e2 = (await userByOid(`msr-e2-${RUN}`))!;
    const e3 = (await userByOid(`msr-e3-${RUN}`))!;
    check("0. e1 (A / Field Ops) placed in the mapped department", e1.departmentId === mappedDept.id && e1.companyId === companyA.id);
    check("0. e2 (A / Warehouse) placed in A's Warehouse", e2.departmentId === unmappedDept.id);
    check("0. e3 (B / Warehouse) placed in B's own Warehouse (same name, isolated)", e3.departmentId === warehouseB.id);
    const e1MembershipBefore = await prisma.departmentMembership.findMany({ where: { userId: e1.id, isActive: true }, select: { id: true, departmentId: true, isPrimary: true, source: true } });

    console.log("\n=== 1. Reassignment through the Department Settings API ===\n");
    const admin = await prisma.user.create({ data: { email: `msr-admin-${RUN}@example.com`, role: Role.ADMIN } });
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    try {
      let res = await patch(mappedDept.id, { companyId: companyB.id });
      check("1. Mapped department A/Field Ops -> directly under B: 200", res.status === 200);
      res = await patch(unmappedDept.id, { companyId: companyB.id });
      check("1. Unmapped A/Warehouse -> directly under B is refused: B already has a 'Warehouse' directly under it (409)", res.status === 409 && (await res.json()).code === "department_name_conflict");
      res = await patch(unmappedDept.id, { companyId: companyB.id, businessUnitId: buB.id });
      check("1. Unmapped A/Warehouse -> B's Business Unit: 200", res.status === 200);
    } finally {
      await prisma.user.delete({ where: { id: admin.id } });
    }

    console.log("\n=== 2. Sync after the move: existing users + newly discovered users ===\n");
    const after = [
      ...existing,
      g("n1", companyA.name, FIELD), // new, ORIGINAL company + mapped department value
      g("n2", companyA.name, WAREHOUSE), // new, ORIGINAL company + unmapped department value
      g("n3", companyB.name, WAREHOUSE), // new, B + Warehouse
      g("n4", companyB.name, FIELD), // new, NEW company + the moved department's name
    ];
    graphReturns(after);
    check("2. Post-move sync ok", (await runOrganizationDirectorySync()).ok === true);

    const unassignedA = await prisma.department.findFirst({ where: { companyId: companyA.id, normalizedName: normalizeDepartmentName(UNASSIGNED_NODE_NAME) } });
    if (unassignedA) departmentIds.push(unassignedA.id);

    const e1b = (await userByOid(`msr-e1-${RUN}`))!;
    const e2b = (await userByOid(`msr-e2-${RUN}`))!;
    const e3b = (await userByOid(`msr-e3-${RUN}`))!;
    check("2. Existing e1 keeps its primary in the moved (mapped) department — no reversal, no Unassigned downgrade", e1b.departmentId === mappedDept.id && !!(await prisma.departmentMembership.findFirst({ where: { userId: e1.id, departmentId: mappedDept.id, isActive: true, isPrimary: true } })));
    const e1MembershipAfter = await prisma.departmentMembership.findMany({ where: { userId: e1.id, isActive: true }, select: { id: true, departmentId: true, isPrimary: true, source: true } });
    check("2. e1's active memberships are unchanged", JSON.stringify(e1MembershipAfter.map((m) => [m.departmentId, m.isPrimary, m.source]).sort()) === JSON.stringify(e1MembershipBefore.map((m) => [m.departmentId, m.isPrimary, m.source]).sort()), JSON.stringify(e1MembershipAfter));
    check("2. e1's own companyId is untouched (still A)", e1b.companyId === companyA.id);
    check("2. Existing e2 keeps its primary in the moved (unmapped) department", e2b.departmentId === unmappedDept.id && !!(await activeMembership(e2.id, unmappedDept.id)));
    check("2. Existing e3 (B / Warehouse) still in B's own Warehouse — never redirected to the moved one", e3b.departmentId === warehouseB.id);

    const n1 = (await userByOid(`msr-n1-${RUN}`))!;
    const n2 = (await userByOid(`msr-n2-${RUN}`))!;
    const n3 = (await userByOid(`msr-n3-${RUN}`))!;
    const n4 = (await userByOid(`msr-n4-${RUN}`))!;
    check("2. NEW n1 (A / Field Ops): primary routed to A's Unassigned — company-scoped name match no longer finds the moved department", !!unassignedA && n1.departmentId === unassignedA.id && n1.companyId === companyA.id);
    check("2. ...but the Microsoft mapping still grants n1 a SECONDARY membership in the moved department (mapping is keyed by department ID)", !!(await prisma.departmentMembership.findFirst({ where: { userId: n1.id, departmentId: mappedDept.id, isActive: true, isPrimary: false } })));
    check("2. NEW n2 (A / Warehouse, unmapped): primary routed to A's Unassigned", n2.departmentId === unassignedA?.id);
    check("2. ...and gets NO membership at all in the moved unmapped department", !(await activeMembership(n2.id, unmappedDept.id)));
    check("2. NEW n3 (B / Warehouse) goes to B's own direct Warehouse, not the moved one (which sits in a Business Unit)", n3.departmentId === warehouseB.id);
    check("2. NEW n4 (B / Field Ops) now matches the moved department by (B, name) — it is B's department now", n4.departmentId === mappedDept.id && n4.companyId === companyB.id);

    check("2. No duplicate 'Field Ops' department was created under A", (await countNamed(FIELD)) === 1);
    check("2. No duplicate 'Warehouse' department was created (still A's moved one + B's own)", (await countNamed(WAREHOUSE)) === 2);
    const mappedRow = await prisma.department.findUnique({ where: { id: mappedDept.id } });
    const unmappedRow = await prisma.department.findUnique({ where: { id: unmappedDept.id } });
    check("2. Manual placement not reversed: mapped department still directly under B", mappedRow?.companyId === companyB.id && mappedRow?.businessUnitId === null);
    check("2. Manual placement not reversed: unmapped department still in B's Business Unit", unmappedRow?.businessUnitId === buB.id && unmappedRow?.companyId === null);
    check("2. Microsoft mapping still points at the moved department", (await prisma.microsoftDepartmentMapping.findUnique({ where: { id: mapping.id } }))?.departmentId === mappedDept.id);

    console.log("\n=== 3. Repeated sync is stable ===\n");
    check("3. Repeat sync ok", (await runOrganizationDirectorySync()).ok === true);
    check("3. Still no duplicate departments", (await countNamed(FIELD)) === 1 && (await countNamed(WAREHOUSE)) === 2);
    check("3. Exactly one Unassigned bucket under A", (await prisma.department.count({ where: { companyId: companyA.id, normalizedName: normalizeDepartmentName(UNASSIGNED_NODE_NAME) } })) === 1);
    const e1c = (await userByOid(`msr-e1-${RUN}`))!;
    const n1c = (await userByOid(`msr-n1-${RUN}`))!;
    const n4c = (await userByOid(`msr-n4-${RUN}`))!;
    check("3. Placements identical after the repeat (e1 moved dept, n1 A/Unassigned, n4 moved dept)", e1c.departmentId === mappedDept.id && n1c.departmentId === unassignedA?.id && n4c.departmentId === mappedDept.id);
    const finalRows = await prisma.department.findMany({ where: { id: { in: [mappedDept.id, unmappedDept.id] } }, select: { id: true, companyId: true, businessUnitId: true } });
    check("3. Placement still not reversed after the repeat", finalRows.find((r) => r.id === mappedDept.id)?.companyId === companyB.id && finalRows.find((r) => r.id === unmappedDept.id)?.businessUnitId === buB.id);

    // ── 4. Sign-in sync (syncMicrosoftUserDepartment, Graph /me mocked) ──
    // Same resolver and Unassigned guard as the directory sync — verified
    // here directly, after the same move.
    console.log("\n=== 4. Sign-in sync after the move ===\n");
    const { syncMicrosoftUserDepartment } = await import("@/lib/services/microsoft-department-sync-service");
    const graphMe = (oid: string, company: string, department: string) => {
      global.fetch = (async () =>
        new Response(JSON.stringify({ id: oid, displayName: "MSR sign-in", mail: null, userPrincipalName: null, userType: "Member", companyName: company, department, jobTitle: null }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    };
    const signIn = async (u: { id: string; email: string }, oid: string, company: string, department: string) => {
      graphMe(oid, company, department);
      await syncMicrosoftUserDepartment({ accessToken: "mock", userId: u.id, oid, email: u.email, name: "MSR sign-in" });
      return prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { departmentId: true, companyId: true } });
    };
    const e1Memberships = async () => JSON.stringify((await prisma.departmentMembership.findMany({ where: { userId: e1.id, isActive: true }, select: { departmentId: true, isPrimary: true, source: true } })).map((m) => [m.departmentId, m.isPrimary, m.source]).sort());
    const e1MembershipsBeforeSignIn = await e1Memberships();
    const e1s = await signIn(e1, `msr-e1-${RUN}`, companyA.name, FIELD);
    check("4. Existing e1 signs in with the ORIGINAL Microsoft values (A / Field Ops): keeps its primary in the moved department", e1s.departmentId === mappedDept.id && e1s.companyId === companyA.id);
    check("4. ...e1's active memberships unchanged by the sign-in", (await e1Memberships()) === e1MembershipsBeforeSignIn);
    const mkSignInUser = (key: string) => prisma.user.create({ data: { email: `msr-${key}-${RUN}@kinsen.gr`, microsoftUserId: `msr-${key}-${RUN}`, authProvider: "MICROSOFT", isActive: true } });
    const s1 = await mkSignInUser("s1");
    const s1a = await signIn(s1, `msr-s1-${RUN}`, companyA.name, FIELD);
    check("4. NEW user signing in with A / Field Ops: primary in A's Unassigned", !!unassignedA && s1a.departmentId === unassignedA.id && s1a.companyId === companyA.id);
    check("4. ...and a SECONDARY membership in the moved department through the approved Microsoft mapping", !!(await prisma.departmentMembership.findFirst({ where: { userId: s1.id, departmentId: mappedDept.id, isActive: true, isPrimary: false } })));
    const s2 = await mkSignInUser("s2");
    const s2a = await signIn(s2, `msr-s2-${RUN}`, companyB.name, FIELD);
    check("4. NEW user signing in with B / Field Ops: matched to the moved department", s2a.departmentId === mappedDept.id && s2a.companyId === companyB.id);
    const s1b = await signIn(s1, `msr-s1-${RUN}`, companyA.name, FIELD);
    check("4. Repeated sign-in is stable (A's Unassigned), no duplicate department, placement not reversed", s1b.departmentId === unassignedA?.id && (await countNamed(FIELD)) === 1 && (await prisma.department.findUnique({ where: { id: mappedDept.id } }))?.companyId === companyB.id);
    check("4. Microsoft mapping unchanged after sign-ins", (await prisma.microsoftDepartmentMapping.findUnique({ where: { id: mapping.id } }))?.departmentId === mappedDept.id);
  } finally {
    global.fetch = originalFetch;
    console.log("\nCleaning up test data...\n");
    try {
      const users = await prisma.user.findMany({ where: { microsoftUserId: { contains: String(RUN) } }, select: { id: true } });
      const userIds = users.map((u) => u.id);
      await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.microsoftDepartmentMapping.deleteMany({ where: { id: { in: mappingIds } } });
      const extra = await prisma.department.findMany({ where: { OR: [{ companyId: { in: companyIds } }, { businessUnitId: { in: businessUnitIds } }] }, select: { id: true } });
      const globalNow = await prisma.department.findMany({ where: globalUnassignedWhere, select: { id: true, _count: { select: { users: true, memberships: true, tickets: true } } } });
      const ids = Array.from(new Set([...departmentIds, ...extra.map((d) => d.id)]));
      for (const d of globalNow) if (!globalUnassignedBefore.has(d.id) && Object.values(d._count).every((n) => n === 0)) ids.push(d.id);
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids } } });
      await prisma.department.deleteMany({ where: { id: { in: ids } } });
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
