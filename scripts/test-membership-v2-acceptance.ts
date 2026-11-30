/**
 * Membership v2 acceptance — Organizational Placement vs source-owned
 * Department Access Grants. Real code paths only; external I/O mocked:
 *   - Microsoft login   = handleMicrosoftJwtSignIn (what lib/auth.ts's jwt callback calls), mocked Graph /me
 *   - Directory sync    = the exact wrapper calls runOrganizationDirectorySync makes per user (directory actor + run observedAt)
 *   - SQLGeneral worker = processClaimedSqlGeneralUserSync, mocked SQLGeneral API
 *   - Admin             = the real route handlers with a mocked admin session
 *
 * Covers: S1–S7, legitimate automatic cleanup, repeated sync (no writes, no
 * audit), out-of-order external results, concurrent writes, explicit revoke
 * (remove-manual vs persistent block), suppression vs placement / workspace /
 * RBAC / assignment eligibility, custom roles and legacy pinning, restored
 * memberships surviving every sync, audit atomicity, admin version conflicts.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-membership-v2-acceptance.ts
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";

const RUN = Date.now();
let adminSession: any = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => adminSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }), headers: async () => new Headers() } });

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const realClient = await import("@/lib/sqlgeneral-api-client");
  let findUserImpl: any = async () => ({ outcome: "not_found" });
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: { ...realClient, findSqlGeneralUserByUsername: (u: string) => findUserImpl(u), listAllSqlGeneralDepartments: async () => ({ ok: true, departments: [] }), listAllSqlGeneralUsers: async () => ({ ok: true, users: [] }) },
  });
  const { prisma } = await import("@/lib/prisma");
  const { Role, AuthProvider, DepartmentRole, OrganizationNodeSource, RoleScope } = await import("@prisma/client");
  const ms = await import("@/lib/services/microsoft-department-sync-service");
  const sg = await import("@/lib/services/sqlgeneral-user-sync-service");
  const dms = await import("@/lib/services/department-membership-service");
  const svc = await import("@/lib/services/membership/membership-service");
  const { resolveActiveWorkspace } = await import("@/lib/services/workspace-service");
  const { canActOnEntity, getAccessibleDepartmentSummaries } = await import("@/lib/services/department-scope-service");
  const { userHasAssignablePermissionForEntity } = await import("@/lib/services/assignment-eligibility-service");
  const { normalizeCompanyName, normalizeDepartmentName } = await import("@/lib/services/organization-normalization");
  const membersRoute = await import("@/app/api/admin/departments/[id]/members/route");
  const memberRoute = await import("@/app/api/admin/departments/[id]/members/[membershipId]/route");
  const userRoute = await import("@/app/api/admin/users/[id]/route");
  const actionsRoute = await import("@/app/api/admin/users/[id]/memberships/route");

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const companyIds: string[] = [];
  const roleIds: string[] = [];

  const adminUser = await prisma.user.create({ data: { email: `mv2-admin-${RUN}@kinsen.gr`, name: "MV2 Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  userIds.push(adminUser.id);
  adminSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null, isActive: true } };

  // Organization: a Microsoft company (Finance/Legal/Legal2) and a SQLGeneral company (A/B/X).
  const MS_COMPANY = `MV2 Kinsen ${RUN}`;
  const SG_COMPANY = `MV2 SG ${RUN}`;
  const msCo = await prisma.company.create({ data: { name: MS_COMPANY, normalizedName: normalizeCompanyName(MS_COMPANY) } });
  const sgCo = await prisma.company.create({ data: { name: SG_COMPANY, normalizedName: normalizeCompanyName(SG_COMPANY), importSource: OrganizationNodeSource.SQLGENERAL } });
  companyIds.push(msCo.id, sgCo.id);
  const mkDept = async (n: string, companyId: string, sgOwned = false) => {
    const d = await prisma.department.create({ data: { name: `${n} ${RUN}`, normalizedName: normalizeDepartmentName(`${n} ${RUN}`), slug: `mv2-${n.toLowerCase()}-${RUN}`, companyId, ...(sgOwned ? { importSource: OrganizationNodeSource.SQLGENERAL } : {}) } });
    deptIds.push(d.id);
    return d;
  };
  const finance = await mkDept("Finance", msCo.id);
  const legal = await mkDept("Legal", msCo.id);
  const legal2 = await mkDept("Legal2", msCo.id);
  const deptA = await mkDept("SGA", sgCo.id, true);
  const deptB = await mkDept("SGB", sgCo.id, true);
  const deptX = await mkDept("SGX", sgCo.id, true);
  const sgRec = (d: { name: string }, id: string) => ({ id, description: d.name, isActive: true, parentDepartmentId: null, country: null, company: SG_COMPANY, companyShortname: null, creationDate: null, updateTimestamp: null });
  const SG_A = sgRec(deptA, `mv2a-${RUN}`), SG_B = sgRec(deptB, `mv2b-${RUN}`), SG_X = sgRec(deptX, `mv2x-${RUN}`);
  const hr = (username: string, depId: string) => ({ outcome: "unique", user: { username, mail: null, hrDepartmentId: depId, department: null, companyId: null, company: SG_COMPANY, active: true, managerAMAccountName: null, manager2AMAccountName: null, manager3AMAccountName: null } });

  let graphDelay = 0;
  const graph = (department: string, email: string, oid: string, delayMs = 0) => {
    (global as any).fetch = async (url: any) => {
      if (String(url).includes("/photo")) return new Response("", { status: 404 });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return new Response(JSON.stringify({ id: oid, displayName: "MV2", mail: email, userPrincipalName: email, userType: "Member", companyName: MS_COMPANY, department, jobTitle: null }), { status: 200 });
    };
  };
  const login = async (u: { id: string; email: string }, department: string, delayMs = graphDelay) => {
    graph(department, u.email, `oid-${u.id}`, delayMs);
    const dbUser = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    await ms.handleMicrosoftJwtSignIn({ dbUser: dbUser as any, accessToken: "fake", oid: `oid-${u.id}`, providerAccountId: `oid-${u.id}`, userEmail: u.email, userName: "MV2" });
  };
  const directorySync = async (u: { id: string }, departmentId: string | null, observedAt = new Date()) => {
    // Exactly the two calls runOrganizationDirectorySync makes per user.
    const actor = { type: "MICROSOFT_DIRECTORY_SYNC" as const, correlationId: `directory-sync:${observedAt.getTime()}` };
    if (departmentId) await dms.setPrimaryDepartmentMembership(u.id, departmentId, "MICROSOFT_DEPARTMENT", { role: DepartmentRole.REQUESTER, actor, observedAt });
    await dms.syncDepartmentMemberships(u.id, [], { autoPromoteSoleActiveMembership: false }, { actor, observedAt });
  };
  const worker = async (userId: string, username: string) => {
    await sg.enqueueOrRecoverSqlGeneralUserSync(userId, username);
    const row = await prisma.sqlGeneralUserSyncAttempt.findUniqueOrThrow({ where: { userId } });
    const token = `t-${userId}-${row.attemptCount}-${Math.random()}`;
    await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId }, data: { status: "PROCESSING", claimedAt: new Date(), claimToken: token } });
    return sg.processClaimedSqlGeneralUserSync(row.id, token, new Date(), [SG_A, SG_B, SG_X]);
  };
  const json = (method: string, url: string, body?: unknown) => new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const addMembership = async (userId: string, departmentId: string, body: Record<string, unknown>) =>
    (await membersRoute.POST(json("POST", `http://x/api/admin/departments/${departmentId}/members`, { userId, ...body }), { params: Promise.resolve({ id: departmentId }) } as any)).status;
  const patchUser = async (userId: string, extra: Record<string, unknown>) => {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const res = await userRoute.PATCH(json("PATCH", `http://x/api/admin/users/${userId}`, { role: u.role, customRoleId: u.customRoleId, email: u.email, businessUnitId: u.businessUnitId, isActive: u.isActive, ...extra }), { params: Promise.resolve({ id: userId }) } as any);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const action = async (userId: string, body: Record<string, unknown>) => {
    const res = await actionsRoute.POST(json("POST", `http://x/api/admin/users/${userId}/memberships`, body), { params: Promise.resolve({ id: userId }) } as any);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const version = async (userId: string) => (await svc.getMembershipState(userId)).version;
  const row = (userId: string, departmentId: string) => prisma.departmentMembership.findUnique({ where: { userId_departmentId: { userId, departmentId } } });
  const placement = (userId: string) => prisma.userDepartmentPlacement.findUnique({ where: { userId } });
  const auditCount = (userId: string) => prisma.membershipAuditEvent.count({ where: { userId } });
  const mkUser = async (tag: string, role: (typeof Role)[keyof typeof Role] = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `mv2-${tag}-${RUN}@kinsen.gr`, name: `MV2 ${tag}`, role, authProvider: AuthProvider.MICROSOFT, isActive: true } });
    userIds.push(u.id);
    return { id: u.id, email: u.email };
  };
  const gate = (on: boolean) => { process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED = on ? "true" : "false"; };

  try {
    gate(false);
    console.log("\n=== S1. Admin primary change keeps the old department; logins and directory syncs don't revoke it ===\n");
    {
      const u = await mkUser("s1");
      await login(u, finance.name);
      check("S1. login #1: Microsoft placement in Finance", (await placement(u.id))?.departmentId === finance.id && (await placement(u.id))?.source === "MICROSOFT");
      const r = await patchUser(u.id, { primaryDepartmentId: legal.id });
      check("S1. admin Save with Primary = Legal (keep previous access default ON): 200", r.status === 200, r);
      await login(u, finance.name);
      await directorySync(u, finance.id);
      const f = await row(u.id, finance.id);
      check("S1. after logout/login + directory sync: Finance STILL active (retained MANUAL grant), Legal primary", f?.isActive === true && f.source === "MANUAL" && (await row(u.id, legal.id))?.isPrimary === true);
      check("S1. Microsoft never overrode the admin's MANUAL placement", (await placement(u.id))?.departmentId === legal.id && (await placement(u.id))?.source === "MANUAL");
      const u2 = await mkUser("s1b");
      await login(u2, finance.name);
      await patchUser(u2.id, { primaryDepartmentId: legal.id, keepPreviousDepartmentAccess: false });
      check("S1. without keep-access: Finance (placement-only access) ends — legitimate", (await row(u2.id, finance.id))?.isActive === false);
    }

    console.log("\n=== S2. SQLGeneral HR grant survives logins; worker re-establishes it; obsolete HR grant replaced ===\n");
    {
      const u = await mkUser("s2");
      await login(u, finance.name);
      findUserImpl = async () => hr("s2user", SG_A.id);
      check("S2. worker #1 succeeds", (await worker(u.id, "s2user")) === "succeeded");
      check("S2. SQLGeneral HR grant in A active", (await row(u.id, deptA.id))?.isActive === true && (await row(u.id, deptA.id))?.source === "SQLGENERAL_DEPARTMENT");
      await login(u, finance.name);
      await login(u, finance.name);
      check("S2. after two logins: A still active (Microsoft never touches another source)", (await row(u.id, deptA.id))?.isActive === true);
      const before = await auditCount(u.id);
      await worker(u.id, "s2user");
      await login(u, finance.name);
      check("S2. repeated worker + login with unchanged data: zero new audit events", (await auditCount(u.id)) === before);
      findUserImpl = async () => hr("s2user", SG_B.id);
      await worker(u.id, "s2user");
      check("S2. HR department A -> B: obsolete A grant replaced by B", (await row(u.id, deptA.id))?.isActive === false && (await row(u.id, deptB.id))?.isActive === true);
      const removed = await prisma.membershipAuditEvent.findFirst({ where: { userId: u.id, departmentId: deptA.id, action: "GRANT_REMOVED" } });
      check("S2. audit: GRANT_REMOVED reason hr_department_changed, actor SQLGENERAL_WORKER", removed?.reason === "hr_department_changed" && removed.actorType === "SQLGENERAL_WORKER");
    }

    console.log("\n=== S3. Admin role change on a Microsoft-placed department never alters placement provenance ===\n");
    {
      const u = await mkUser("s3");
      await login(u, finance.name);
      check("S3. Add Membership (Finance, Agent/Assignee): 201", (await addMembership(u.id, finance.id, { role: "AGENT_ASSIGNEE" })) === 201);
      const p = await placement(u.id);
      const f = await row(u.id, finance.id);
      check("S3. placement still MICROSOFT; effective role = the admin's MANUAL Agent/Assignee", p?.source === "MICROSOFT" && f?.role === "AGENT_ASSIGNEE" && f.isPrimary);
      await login(u, legal2.name);
      check("S3. Entra department -> Legal2: Microsoft CAN still move the placement", (await placement(u.id))?.departmentId === legal2.id);
      const f2 = await row(u.id, finance.id);
      check("S3. Finance access kept by the admin grant (Agent/Assignee), no longer primary", f2?.isActive === true && f2.role === "AGENT_ASSIGNEE" && !f2.isPrimary);
    }

    gate(true);
    console.log("\n=== S4. Admin grant adopted by SQLGeneral placement survives the next HR move (gate ON) ===\n");
    {
      const u = await mkUser("s4");
      await addMembership(u.id, deptA.id, { role: "AGENT_ASSIGNEE" });
      findUserImpl = async () => hr("s4user", SG_A.id);
      await worker(u.id, "s4user");
      check("S4. placed in A (SQLGENERAL); A effective role still the admin's Agent/Assignee", (await placement(u.id))?.departmentId === deptA.id && (await row(u.id, deptA.id))?.role === "AGENT_ASSIGNEE");
      findUserImpl = async () => hr("s4user", SG_B.id);
      await worker(u.id, "s4user");
      const a = await row(u.id, deptA.id);
      check("S4. HR move to B: A STILL active with Agent/Assignee; B is primary", a?.isActive === true && a.role === "AGENT_ASSIGNEE" && !a.isPrimary && (await row(u.id, deptB.id))?.isPrimary === true);
    }

    console.log("\n=== S5. Admin role change on the SQLGeneral primary survives an HR move (gate ON) ===\n");
    {
      const u = await mkUser("s5");
      findUserImpl = async () => hr("s5user", SG_A.id);
      await worker(u.id, "s5user");
      await addMembership(u.id, deptA.id, { role: "DEPARTMENT_MANAGER" });
      check("S5. placement provenance unchanged (SQLGENERAL) after the admin role change", (await placement(u.id))?.source === "SQLGENERAL");
      findUserImpl = async () => hr("s5user", SG_B.id);
      await worker(u.id, "s5user");
      const a = await row(u.id, deptA.id);
      check("S5. HR move to B: Department Manager access in A remains", a?.isActive === true && a.role === "DEPARTMENT_MANAGER");
    }

    console.log("\n=== S6. Legitimate behaviour preserved (controls) ===\n");
    {
      const u = await mkUser("s6");
      findUserImpl = async () => hr("s6user", SG_A.id);
      await worker(u.id, "s6user");
      findUserImpl = async () => hr("s6user", SG_B.id);
      await worker(u.id, "s6user");
      check("S6. purely automatic placement A -> B: A access ends (legitimate cleanup)", (await row(u.id, deptA.id))?.isActive === false);
      const v = await mkUser("s6b");
      await addMembership(v.id, deptX.id, { role: "VIEWER" });
      findUserImpl = async () => hr("s6buser", SG_A.id);
      await worker(v.id, "s6buser");
      check("S6. untouched MANUAL secondary survives placement", (await row(v.id, deptX.id))?.isActive === true);
      const w = await mkUser("s6c");
      findUserImpl = async () => hr("s6cuser", SG_A.id);
      await worker(w.id, "s6cuser");
      await patchUser(w.id, { primaryDepartmentLocked: true });
      findUserImpl = async () => hr("s6cuser", SG_B.id);
      const outcome = await worker(w.id, "s6cuser");
      check("S6. explicit lock blocks SQLGeneral (placement stays A, worker records the lock reason)", (await placement(w.id))?.departmentId === deptA.id && outcome !== "succeeded");
      gate(false);
      const z = await mkUser("s6d");
      await login(z, finance.name);
      await patchUser(z.id, { primaryDepartmentId: legal.id });
      await login(z, legal2.name);
      check("S6. Microsoft never overrides a MANUAL placement", (await placement(z.id))?.departmentId === legal.id);
      gate(true);
    }

    console.log("\n=== S7. Concurrency: an admin write and a login can never overwrite each other ===\n");
    {
      gate(false);
      const u = await mkUser("s7");
      await login(u, finance.name);
      await svc.mutateMemberships(u.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: deptA.id, role: DepartmentRole.VIEWER }] }]);
      let loginDone = false;
      let loginStartedWhileLocked = false;
      await prisma.$transaction(
        async (tx) => {
          // Admin mutation holds the user lock; a login starts and must WAIT, then read fresh.
          await svc.mutateMemberships(u.id, { type: "ADMIN", userId: adminUser.id }, [{ kind: "setManualGrant", departmentId: deptA.id, role: DepartmentRole.AGENT_ASSIGNEE }], { tx });
          const p = login(u, finance.name).then(() => { loginDone = true; });
          (globalThis as any).__mv2LoginPromise = p;
          await new Promise((r) => setTimeout(r, 700));
          loginStartedWhileLocked = !loginDone;
        },
        { timeout: 20000 }
      );
      await (globalThis as any).__mv2LoginPromise;
      const a = await row(u.id, deptA.id);
      check("S7. the login waited for the admin's locked transaction", loginStartedWhileLocked && loginDone);
      check("S7. the admin's MANUAL grant is intact after the login (no stale overwrite)", a?.isActive === true && a.source === "MANUAL" && a.role === "AGENT_ASSIGNEE");

      const c = await mkUser("s7c");
      await login(c, finance.name);
      const ops = Array.from({ length: 24 }, (_, i) => {
        const d = [deptA.id, deptB.id, deptX.id][i % 3];
        if (i % 4 === 0) return svc.mutateMemberships(c.id, { type: "ADMIN", userId: adminUser.id }, [{ kind: "setManualGrant", departmentId: d, role: DepartmentRole.VIEWER }]);
        if (i % 4 === 1) return svc.mutateMemberships(c.id, { type: "ADMIN", userId: adminUser.id }, [{ kind: "removeManualGrant", departmentId: d }]);
        if (i % 4 === 2) return svc.mutateMemberships(c.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: d, role: DepartmentRole.REQUESTER }] }]);
        return login(c, finance.name);
      });
      await Promise.all(ops);
      const state = await svc.getMembershipState(c.id);
      const consistent = state.departments.every((d) => !!d.row?.isActive === d.effective.isActive && (!d.effective.isActive || (d.row?.role === d.effective.role && d.row?.customRoleId === d.effective.customRoleId && d.row?.isPrimary === d.effective.isPrimary)));
      check("S7. 24 concurrent admin/sync/login mutations: every effective row equals the resolver's result for the final sources", consistent, state.departments.map((d) => [d.departmentName, d.row?.isActive, d.effective.isActive]));
    }

    console.log("\n=== Out-of-order external results ===\n");
    {
      gate(false);
      const u = await mkUser("ooo");
      // Two logins: the FIRST starts earlier but its Graph call is slow (old data: Finance);
      // the SECOND starts later and finishes first (new data: Legal2).
      const slow = (async () => { graph(finance.name, u.email, `oid-${u.id}`, 900); const db = await prisma.user.findUniqueOrThrow({ where: { id: u.id } }); await ms.handleMicrosoftJwtSignIn({ dbUser: db as any, accessToken: "x", oid: `oid-${u.id}`, providerAccountId: `oid-${u.id}`, userEmail: u.email, userName: "MV2" }); })();
      await new Promise((r) => setTimeout(r, 150));
      graph(legal2.name, u.email, `oid-${u.id}`, 0);
      const db2 = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      await ms.handleMicrosoftJwtSignIn({ dbUser: db2 as any, accessToken: "x", oid: `oid-${u.id}`, providerAccountId: `oid-${u.id}`, userEmail: u.email, userName: "MV2" });
      await slow;
      check("OOO. a slower, OLDER login result arriving last does not override the newer placement (stays Legal2)", (await placement(u.id))?.departmentId === legal2.id);
      const stale = await dms.setPrimaryDepartmentMembership(u.id, finance.id, "MICROSOFT_DEPARTMENT", { role: DepartmentRole.REQUESTER, observedAt: new Date(Date.now() - 60_000) });
      check("OOO. a directory-sync result observed before the last applied login is ignored (stale_ignored)", stale.outcome === "stale_ignored" && (await placement(u.id))?.departmentId === legal2.id);
      gate(true);
      const v = await mkUser("ooo-sg");
      const fresh = await svc.mutateMemberships(v.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "setPlacement", departmentId: deptB.id, source: "SQLGENERAL", role: DepartmentRole.REQUESTER }], { observed: { source: "SQLGENERAL", observedAt: new Date() } });
      const late = await svc.mutateMemberships(v.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "setPlacement", departmentId: deptA.id, source: "SQLGENERAL", role: DepartmentRole.REQUESTER }], { observed: { source: "SQLGENERAL", observedAt: new Date(Date.now() - 30_000) } });
      check("OOO. an older SQLGeneral result applied after a newer one is ignored", fresh.status === "applied" && late.status === "stale_ignored" && (await placement(v.id))?.departmentId === deptB.id);
    }

    console.log("\n=== Explicit revoke: remove-manual vs persistent block ===\n");
    {
      gate(false);
      const u = await mkUser("rev");
      await login(u, finance.name);
      await svc.mutateMemberships(u.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: deptX.id, role: DepartmentRole.REQUESTER }] }]);
      await addMembership(u.id, deptX.id, { role: "AGENT_ASSIGNEE" });
      const m = (await row(u.id, deptX.id))!;
      const res1 = await memberRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${deptX.id}/members/${m.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: deptX.id, membershipId: m.id }) } as any);
      const after1 = await row(u.id, deptX.id);
      check("REV. remove manual (default mode): manual grant gone, access continues via SQLGeneral HR (200 stillActive)", res1.status === 200 && after1?.isActive === true && after1.source === "SQLGENERAL_DEPARTMENT");
      const res2 = await memberRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${deptX.id}/members/${m.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: deptX.id, membershipId: m.id }) } as any);
      check("REV. no manual grant left and no mode: 409 revoke_mode_required", res2.status === 409 && (await res2.json()).code === "revoke_mode_required");
      const res3 = await memberRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${deptX.id}/members/${m.id}?mode=block&reason=left%20project`, { method: "DELETE" }), { params: Promise.resolve({ id: deptX.id, membershipId: m.id }) } as any);
      check("REV. block: 204 and inactive", res3.status === 204 && (await row(u.id, deptX.id))?.isActive === false);
      await svc.mutateMemberships(u.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: deptX.id, role: DepartmentRole.VIEWER }] }]);
      await login(u, finance.name);
      check("REV. the block survives later syncs (SQLGeneral re-asserts, Microsoft login)", (await row(u.id, deptX.id))?.isActive === false);
      const pr = (await row(u.id, finance.id))!;
      const res4 = await memberRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${finance.id}/members/${pr.id}?mode=block&reason=x`, { method: "DELETE" }), { params: Promise.resolve({ id: finance.id, membershipId: pr.id }) } as any);
      check("REV. the current primary department can't be blocked/removed from the members page", res4.status === 409);
      const un = await action(u.id, { action: "unblock", departmentId: deptX.id, expectedVersion: await version(u.id) });
      check("REV. unblock restores the automatically justified access", un.status === 200 && (await row(u.id, deptX.id))?.isActive === true);
    }

    console.log("\n=== Suppression beats placement, workspace, RBAC, assignment eligibility, User.departmentId ===\n");
    {
      gate(true);
      const u = await mkUser("sup");
      findUserImpl = async () => hr("supuser", SG_A.id);
      await worker(u.id, "supuser");
      const blk = await action(u.id, { action: "block", departmentId: deptB.id, reason: "audit hold", expectedVersion: await version(u.id) });
      check("SUP. admin blocks department B (not the primary): 200", blk.status === 200, blk.body);
      findUserImpl = async () => hr("supuser", SG_B.id);
      await worker(u.id, "supuser");
      const p = await placement(u.id);
      const b = await row(u.id, deptB.id);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      check("SUP. HR moves the user to the BLOCKED department: placement recorded (org truth)", p?.departmentId === deptB.id);
      check("SUP. ...but B is not effective: no active row, not primary", !b?.isActive && !b?.isPrimary);
      check("SUP. ...User.departmentId is NOT the blocked department", user.departmentId !== deptB.id);
      const ws = await resolveActiveWorkspace(u.id, Role.USER, deptB.id);
      check("SUP. ...workspace selection can't resolve to the blocked department (even when requested)", ws.departmentId !== deptB.id && !ws.departments.some((d: any) => d.id === deptB.id));
      check("SUP. ...department RBAC denies (canActOnEntity ticket.view in B; B not among accessible departments)",
        !(await canActOnEntity(u.id, Role.USER, deptB.id, "ticket.view")) && !(await getAccessibleDepartmentSummaries(u.id, Role.USER, "ticket.view")).some((d: any) => d.id === deptB.id));
      check("SUP. ...assignment eligibility denies", !(await userHasAssignablePermissionForEntity(u.id, "ticket", deptB.id)));
      const state = await svc.getMembershipState(u.id);
      check("SUP. ...admin state flags the conflict (placement in a blocked department)", state.placementSuppressed === true);
      await action(u.id, { action: "unblock", departmentId: deptB.id, expectedVersion: state.version });
      const b2 = await row(u.id, deptB.id);
      check("SUP. unblock: B active and primary, User.departmentId = B, department RBAC allows again (positive control)",
        b2?.isActive === true && b2.isPrimary && (await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).departmentId === deptB.id && (await canActOnEntity(u.id, Role.USER, deptB.id, "ticket.view")));
      const blkPrimary = await action(u.id, { action: "block", departmentId: deptB.id, reason: "x", expectedVersion: await version(u.id) });
      check("SUP. blocking the current primary directly is rejected (409)", blkPrimary.status === 409 && blkPrimary.body?.code === "cannot_block_primary");
    }

    console.log("\n=== Custom roles and legacy pinning ===\n");
    {
      const cr = await prisma.customRole.create({ data: { key: `MV2_CR_${RUN}`, name: `MV2 custom ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
      roleIds.push(cr.id);
      gate(true);
      const u = await mkUser("cr");
      findUserImpl = async () => hr("cruser", SG_A.id);
      await worker(u.id, "cruser");
      await addMembership(u.id, deptA.id, { customRoleId: cr.id });
      const a = await row(u.id, deptA.id);
      check("CR. MANUAL custom role wins over the placement role (role = VIEWER placeholder + customRoleId)", a?.customRoleId === cr.id && a.role === "VIEWER" && a.isPrimary);
      const roleDelete = await (await import("@/app/api/admin/roles/[id]/route")).DELETE(new NextRequest(`http://x/api/admin/roles/${cr.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: cr.id }) } as any);
      check("CR. a custom role used by a grant can't be deleted", roleDelete.status >= 400);
      // Legacy pin: a migrated LEGACY_UNVERIFIED grant keeps its role when an automatic grant arrives.
      const l = await mkUser("legacy");
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer','v2',true)`);
        await tx.departmentAccessGrant.create({ data: { userId: l.id, departmentId: deptX.id, source: "LEGACY_UNVERIFIED", role: DepartmentRole.VIEWER, customRoleId: cr.id, sourceDetail: "MICROSOFT_GROUP", reason: "migration_backfill" } });
        await tx.departmentMembership.create({ data: { userId: l.id, departmentId: deptX.id, role: DepartmentRole.VIEWER, customRoleId: cr.id, source: "MICROSOFT_GROUP" } });
      });
      await svc.mutateMemberships(l.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: deptX.id, role: DepartmentRole.AGENT_ASSIGNEE }] }]);
      const lx = await row(l.id, deptX.id);
      const legacyGrant = await prisma.departmentAccessGrant.findUnique({ where: { userId_departmentId_source: { userId: l.id, departmentId: deptX.id, source: "LEGACY_UNVERIFIED" } } });
      check("CR. legacy pin: a new automatic grant does NOT change the preserved legacy custom role", lx?.customRoleId === cr.id && lx.source === "MICROSOFT_GROUP");
      check("CR. the legacy grant is never deleted or superseded by the sync", !!legacyGrant);
      await svc.mutateMemberships(l.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [] }]);
      check("CR. ...nor when the automatic grant goes away again (access preserved)", (await row(l.id, deptX.id))?.isActive === true);
      const conv = await action(l.id, { action: "confirm_legacy", departmentId: deptX.id, role: "DEPARTMENT_MANAGER", expectedVersion: await version(l.id) });
      const lx2 = await row(l.id, deptX.id);
      check("CR. admin confirms legacy access as MANUAL with a new role", conv.status === 200 && lx2?.role === "DEPARTMENT_MANAGER" && lx2.customRoleId === null && lx2.source === "MANUAL");
      check("CR. legacy grant removed only by that explicit admin action", !(await prisma.departmentAccessGrant.findUnique({ where: { userId_departmentId_source: { userId: l.id, departmentId: deptX.id, source: "LEGACY_UNVERIFIED" } } })));
    }

    console.log("\n=== Manually restored memberships survive every sync and placement change ===\n");
    {
      gate(false);
      const u = await mkUser("restore");
      await login(u, finance.name);
      // An inactive (revoked) membership, as left behind by the old bug.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer','v2',true)`);
        await tx.departmentMembership.create({ data: { userId: u.id, departmentId: deptA.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "SQLGENERAL_DEPARTMENT", isActive: false } });
      });
      const restore = await action(u.id, { action: "set_manual", departmentId: deptA.id, role: "AGENT_ASSIGNEE", expectedVersion: await version(u.id) });
      check("RESTORE. owner restores the membership in Edit User (set_manual): active, MANUAL", restore.status === 200 && (await row(u.id, deptA.id))?.isActive === true && (await row(u.id, deptA.id))?.source === "MANUAL");
      for (let i = 0; i < 3; i++) await login(u, finance.name);
      await directorySync(u, finance.id);
      findUserImpl = async () => hr("restoreuser", SG_B.id);
      await worker(u.id, "restoreuser");
      gate(true);
      await worker(u.id, "restoreuser");
      findUserImpl = async () => hr("restoreuser", SG_X.id);
      await worker(u.id, "restoreuser");
      gate(false);
      await login(u, legal2.name);
      const a = await row(u.id, deptA.id);
      check("RESTORE. after 4 logins, a directory sync, SQLGeneral (gate OFF and ON) and two placement moves: still active, MANUAL, Agent/Assignee", a?.isActive === true && a.source === "MANUAL" && a.role === "AGENT_ASSIGNEE");
    }

    console.log("\n=== Audit trail: atomic, attributed, no noise ===\n");
    {
      const u = await mkUser("audit");
      const v0 = await auditCount(u.id);
      const r = await action(u.id, { action: "set_manual", departmentId: deptA.id, role: "VIEWER", expectedVersion: await version(u.id) });
      const ev = await prisma.membershipAuditEvent.findMany({ where: { userId: u.id }, orderBy: { createdAt: "asc" } });
      const created = ev.find((e) => e.action === "GRANT_CREATED");
      check("AUDIT. admin grant: GRANT_CREATED + EFFECTIVE_CHANGED with actor, source, reason, before/after", r.status === 200 && !!created && created.actorType === "ADMIN" && created.actorUserId === adminUser.id && created.source === "MANUAL" && created.before === null && (created.after as any)?.role === "VIEWER" && ev.some((e) => e.action === "EFFECTIVE_CHANGED"));
      const v1 = await auditCount(u.id);
      await action(u.id, { action: "set_manual", departmentId: deptA.id, role: "VIEWER", expectedVersion: await version(u.id) });
      check("AUDIT. re-applying the identical grant writes no audit event", (await auditCount(u.id)) === v1 && v1 > v0);
      const bad = await svc.mutateMemberships(u.id, { type: "ADMIN", userId: adminUser.id }, [{ kind: "setManualGrant", departmentId: "does-not-exist", role: DepartmentRole.VIEWER }]).then(() => "ok").catch(() => "failed");
      check("AUDIT. a failing mutation (FK violation) rolls back atomically: no grant, no audit event", bad === "failed" && (await auditCount(u.id)) === v1 && (await prisma.departmentAccessGrant.count({ where: { userId: u.id } })) === 1);
      const stale = await action(u.id, { action: "remove_manual", departmentId: deptA.id, expectedVersion: "stale-version" });
      check("VERSION. a stale admin view gets 409 with the fresh state and changes nothing", stale.status === 409 && stale.body?.code === "membership_version_conflict" && !!stale.body.state && (await row(u.id, deptA.id))?.isActive === true);
      const stalePatch = await patchUser(u.id, { primaryDepartmentId: deptB.id, expectedMembershipVersion: "stale-version" });
      check("VERSION. user PATCH with a stale membership version: 409, primary unchanged", stalePatch.status === 409 && !(await placement(u.id)));
    }

    console.log("\n=== Writer guard (database) ===\n");
    {
      const u = await mkUser("guard");
      const direct = await prisma.departmentMembership.create({ data: { userId: u.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: "MANUAL" } }).then(() => "written").catch((e: Error) => e.message);
      check("GUARD. a direct (legacy-style) DepartmentMembership write is rejected by the database", typeof direct === "string" && direct.includes("membership_v2_writer_guard"));
      const directUser = await prisma.user.update({ where: { id: u.id }, data: { departmentId: deptA.id } }).then(() => "written").catch((e: Error) => e.message);
      check("GUARD. a direct User.departmentId write is rejected by the database", directUser.includes("membership_v2_writer_guard"));
    }
  } finally {
    delete process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED;
    await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e: Error) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e: Error) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
