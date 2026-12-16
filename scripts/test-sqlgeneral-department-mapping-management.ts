/**
 * SQLGeneral Department Mappings management (Organization -> SQLGeneral
 * Users) and the complete approved reassignment workflow, all through the
 * real route handlers:
 *   GET  /api/admin/sqlgeneral-user-sync/department-mappings   (new, read-only)
 *   POST /api/admin/sqlgeneral-user-sync/department-mapping    (existing approval)
 *   PATCH /api/admin/departments/[id]                          (placement guard)
 * plus the REAL SQLGeneral sync worker (processClaimedSqlGeneralUserSync).
 * The SQLGeneral API client is mocked — the real service is never called.
 *
 *   M. Mapping management: authorization (list + approve), validation
 *      (invalid source, invalid / inactive / Business-Unit-placed target,
 *      target Company without a Company mapping), conflicts, idempotent and
 *      concurrent approvals, display of approved mappings, cross-company.
 *   W. End-to-end: unmapped department -> move blocked -> approve via API ->
 *      move -> real worker -> memberships, new users, no duplicate, mapping
 *      unchanged, ID / ticket / project intact.
 *   P. Business Unit moves blocked for mapped and unmapped departments,
 *      unrelated settings still editable; ordinary departments unaffected.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *          --experimental-test-module-mocks --import tsx scripts/test-sqlgeneral-department-mapping-management.ts
 */
// Fixture statuses exclude system-reserved ones (e.g. Merged) — canonical predicate.
import { ORDINARY_STATUS_WHERE } from "@/lib/services/ticket-merge-status";
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, OrganizationNodeSource } from "@prisma/client";
import { normalizeCompanyName, normalizeDepartmentName } from "@/lib/services/organization-normalization";
import { fixtureCreateProject } from "./workspace-test-fixture";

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
  let sourceAvailable = true;
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: {
      ...realClient,
      findSqlGeneralUserByUsername: async (username: string) => {
        const u = hrUsers[username];
        if (!u) return { outcome: "not_found" as const };
        return { outcome: "unique" as const, user: { username, mail: null, hrDepartmentId: u.hr, department: null, companyId: u.companyId, company: u.company, active: true, managerAMAccountName: null, manager2AMAccountName: null, manager3AMAccountName: null } };
      },
      listAllSqlGeneralDepartments: async () => (sourceAvailable ? { ok: true, departments: hrDepartments } : { ok: false, reason: "mock outage" }),
      verifySqlGeneralCompanyIdExists: async () => ({ ok: true, exists: true }),
      // Only identifiers present in the (mocked) SQLGeneral Departments list exist.
      verifySqlGeneralDepartmentIdExists: async (id: string) => ({ ok: true, exists: hrDepartments.some((d) => String(d.id) === id) }),
    },
  });
  const svc = await import("@/lib/services/sqlgeneral-user-sync-service");
  const { hasPermission } = await import("@/lib/permissions");
  const { PATCH } = await import("@/app/api/admin/departments/[id]/route");
  const { GET: LIST } = await import("@/app/api/admin/sqlgeneral-user-sync/department-mappings/route");
  const { POST: APPROVE } = await import("@/app/api/admin/sqlgeneral-user-sync/department-mapping/route");

  const userIds: string[] = [];
  const companyIds: string[] = [];
  const businessUnitIds: string[] = [];
  const ticketIds: string[] = [];
  const projectIds: string[] = [];
  const C = (name: string) => `${name} ${RUN}`;

  const patch = (id: string, body: unknown) =>
    PATCH(new NextRequest("http://localhost/api/admin/departments/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
  const list = (departmentId?: string) =>
    LIST(new NextRequest(`http://localhost/api/admin/sqlgeneral-user-sync/department-mappings${departmentId ? `?departmentId=${encodeURIComponent(departmentId)}` : ""}`));
  const approve = (sqlGeneralDepartmentId: string, targetDepartmentId: string) =>
    APPROVE(new NextRequest("http://localhost/api/admin/sqlgeneral-user-sync/department-mapping", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sqlGeneralDepartmentId, targetDepartmentId }) }));
  const as = (u: { id: string; role: Role }) => {
    currentSession = { user: { id: u.id, role: u.role, customRoleId: null } };
  };
  const mappingRows = (src: string) => prisma.sqlGeneralDepartmentMapping.findMany({ where: { sqlGeneralDepartmentId: src } });

  const makeUser = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `sgm-${tag}-${RUN}@kinsen.gr`, name: `SGM ${tag}`, role, authProvider: AuthProvider.MICROSOFT, isActive: true } });
    userIds.push(u.id);
    return u;
  };
  let tick = 0;
  async function sync(userId: string, username: string) {
    const now = new Date(Date.now() + ++tick * 1000);
    await svc.enqueueOrRecoverSqlGeneralUserSync(userId, username);
    const row = await prisma.sqlGeneralUserSyncAttempt.findUniqueOrThrow({ where: { userId } });
    const token = `sgm-${userId}-${tick}`;
    await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId }, data: { status: "PROCESSING", claimedAt: now, claimToken: token } });
    const outcome = await svc.processClaimedSqlGeneralUserSync(row.id, token, now, hrDepartments);
    return { outcome, attempt: await prisma.sqlGeneralUserSyncAttempt.findUniqueOrThrow({ where: { userId } }) };
  }
  const user = (id: string) => prisma.user.findUniqueOrThrow({ where: { id }, select: { departmentId: true, companyId: true } });
  const named = (name: string) => prisma.department.findMany({ where: { normalizedName: normalizeDepartmentName(name) }, select: { id: true, companyId: true, businessUnitId: true } });
  const activeIn = (userId: string, departmentId: string) => prisma.departmentMembership.findFirst({ where: { userId, departmentId, isActive: true }, select: { id: true, isPrimary: true, source: true, role: true } });

  try {
    // ── Fixture: SQLGeneral Companies A and B (Company mappings approved), C without one ──
    const SG_A = `sgm-coA-${RUN}`;
    const SG_B = `sgm-coB-${RUN}`;
    const mkCompany = async (name: string, source: OrganizationNodeSource | null = OrganizationNodeSource.SQLGENERAL) => {
      const c = await prisma.company.create({ data: { name, normalizedName: normalizeCompanyName(name), importSource: source } });
      companyIds.push(c.id);
      return c;
    };
    const coA = await mkCompany(C("SGM Alpha"));
    const coB = await mkCompany(C("SGM Beta"));
    const coC = await mkCompany(C("SGM Gamma"), null);
    const buA = await prisma.businessUnit.create({ data: { name: C("SGM BU Alpha"), companyId: coA.id } });
    const buB = await prisma.businessUnit.create({ data: { name: C("SGM BU Beta"), companyId: coB.id } });
    businessUnitIds.push(buA.id, buB.id);

    const admin = await makeUser("admin", Role.ADMIN);
    const plain = await makeUser("plain", Role.USER);
    const manager = await makeUser("manager", Role.DEPARTMENT_MANAGER);
    const director = await makeUser("director", Role.DIRECTOR);
    check("Setup: SQLGeneral Company A mapping approved", (await svc.approveSqlGeneralCompanyMapping(SG_A, coA.id, admin.id)).ok === true);
    check("Setup: SQLGeneral Company B mapping approved", (await svc.approveSqlGeneralCompanyMapping(SG_B, coB.id, admin.id)).ok === true);

    const hrDept = (key: string, description: string) => ({ id: `sgm-hr-${key}-${RUN}`, description, isActive: true, parentDepartmentId: null, country: null, company: coA.name, companyShortname: "SGA", creationDate: null, updateTimestamp: null });
    const NAMES = { ops: C("SGM Operations"), qa: C("SGM Quality"), conc: C("SGM Concurrent"), bu: C("SGM BU Target"), wf: C("SGM Workflow"), unm: C("SGM Unmapped") };
    const HR = { ops: hrDept("ops", NAMES.ops), qa: hrDept("qa", NAMES.qa), conc: hrDept("conc", NAMES.conc), wf: hrDept("wf", NAMES.wf), unm: hrDept("unm", NAMES.unm), spare: hrDept("spare", C("SGM Spare")) };
    hrDepartments = Object.values(HR);
    const inA = (hr: string) => ({ hr, company: coA.name, companyId: SG_A });

    process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED = "true";
    // Baseline: one user per HR department -> sync auto-creates the departments directly under A.
    const syncUsers: Record<string, string> = {};
    for (const key of ["ops", "qa", "conc", "wf", "unm"] as const) {
      syncUsers[key] = (await makeUser(key)).id;
      hrUsers[`sgm-${key}`] = inA(HR[key].id);
      check(`Setup: ${key} user synced`, (await sync(syncUsers[key], `sgm-${key}`)).outcome === "succeeded");
    }
    const dOps = (await named(NAMES.ops))[0];
    const dQa = (await named(NAMES.qa))[0];
    const dConc = (await named(NAMES.conc))[0];
    const dWf = (await named(NAMES.wf))[0];
    const dUnm = (await named(NAMES.unm))[0];
    check("Setup: sync auto-created the SQLGeneral departments directly under A", [dOps, dQa, dConc, dWf, dUnm].every((d) => d && d.companyId === coA.id && d.businessUnitId === null));

    // Manual (ordinary) departments used as targets / ordinary-move control.
    const mkDept = async (name: string, data: { companyId?: string; businessUnitId?: string; isActive?: boolean }) =>
      prisma.department.create({ data: { name, slug: `sgm-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, normalizedName: normalizeDepartmentName(name), ...data } });
    const dInactive = await mkDept(C("SGM Inactive"), { companyId: coA.id, isActive: false });
    const dInBu = await mkDept(NAMES.bu, { businessUnitId: buA.id });
    const dNoCompanyMapping = await mkDept(C("SGM Gamma Dept"), { companyId: coC.id });
    const dCrossTarget = await mkDept(C("SGM Beta Target"), { companyId: coB.id });
    const dOrdinary = await mkDept(C("SGM Ordinary"), { companyId: coA.id });

    // ════════ M. Mapping management ════════
    console.log("\n=== M. Mapping management (API) ===\n");
    for (const u of [plain, manager, director]) {
      check(`M0. Precondition: ${u.role} has no organization.sqlgeneralSync`, !(await hasPermission(u.role, "organization.sqlgeneralSync", null)));
      as(u);
      check(`M1. ${u.role}: mapping list -> 403`, (await list()).status === 403);
      const before = await mappingRows(HR.ops.id);
      check(`M2. ${u.role}: approval -> 403, nothing written`, (await approve(HR.ops.id, dOps.id)).status === 403 && before.length === 0 && (await mappingRows(HR.ops.id)).length === 0);
    }
    currentSession = null;
    check("M3. No session: list -> 401, approval -> 401", (await list()).status === 401 && (await approve(HR.ops.id, dOps.id)).status === 401);

    as(admin);
    let res: Response = await list();
    let body: any = await res.json();
    check("M4. Authorized list: 200 with source ok and every mocked SQLGeneral department", res.status === 200 && body.source.ok === true && hrDepartments.every((d) => body.sourceDepartments.some((s: any) => s.id === d.id && s.name === d.description && s.company === coA.name)));
    const tIds = new Set(body.targets.map((t: any) => t.id));
    check("M5. Targets: active + directly under a Company with a Company mapping only", tIds.has(dOps.id) && tIds.has(dCrossTarget.id) && !tIds.has(dInactive.id) && !tIds.has(dInBu.id) && !tIds.has(dNoCompanyMapping.id));
    check("M6. Targets carry Company names for Company-qualified display", body.targets.find((t: any) => t.id === dCrossTarget.id)?.company?.name === coB.name);
    check("M7. Unmapped source shows no mapping row yet", !body.mappings.some((m: any) => m.sqlGeneralDepartmentId === HR.ops.id));

    res = await approve(`sgm-hr-missing-${RUN}`, dOps.id);
    body = await res.json();
    check("M8. Invalid SQLGeneral source -> 409 mapping_rejected (not found), nothing written", res.status === 409 && body.code === "mapping_rejected" && /not found/i.test(body.error) && (await mappingRows(`sgm-hr-missing-${RUN}`)).length === 0, JSON.stringify(body));
    res = await approve(HR.ops.id, `missing-dept-${RUN}`);
    body = await res.json();
    check("M9. Invalid target department -> 409 (no Department exists)", res.status === 409 && /No Department exists/i.test(body.error));
    res = await approve(HR.ops.id, dInactive.id);
    body = await res.json();
    check("M10. Inactive target -> 409 (inactive)", res.status === 409 && /inactive/i.test(body.error));
    res = await approve(HR.ops.id, dInBu.id);
    body = await res.json();
    check("M11. Target placed in a Business Unit -> 409 (no direct Company)", res.status === 409 && /no Company/i.test(body.error));
    res = await approve(HR.ops.id, dNoCompanyMapping.id);
    body = await res.json();
    check("M12. Target whose Company has no SQLGeneral Company mapping -> 409", res.status === 409 && /no approved SqlGeneralCompanyMapping/i.test(body.error));
    check("M13. No mapping row written by any rejected request", (await mappingRows(HR.ops.id)).length === 0);
    res = await approve("", dOps.id);
    check("M14. Missing identifier -> 400", res.status === 400);

    res = await approve(HR.ops.id, dOps.id);
    body = await res.json();
    check("M15. Authorized approval -> 200 with source/target/approver", res.status === 200 && body.sqlGeneralDepartmentId === HR.ops.id && body.departmentId === dOps.id && body.approvedById === admin.id);
    res = await list();
    body = await res.json();
    const shown = body.mappings.find((m: any) => m.sqlGeneralDepartmentId === HR.ops.id);
    check("M16. Approved mapping listed with target, Company and approval metadata", !!shown && shown.department.id === dOps.id && shown.department.company?.name === coA.name && shown.approvedBy?.id === admin.id && !!shown.approvedAt);
    const firstApprovedAt = (await mappingRows(HR.ops.id))[0].approvedAt.getTime();
    res = await approve(HR.ops.id, dOps.id);
    check("M17. Repeated approval of the same pair: idempotent 200, still one row, metadata unchanged", res.status === 200 && (await mappingRows(HR.ops.id)).length === 1 && (await mappingRows(HR.ops.id))[0].approvedAt.getTime() === firstApprovedAt);
    res = await approve(HR.ops.id, dCrossTarget.id);
    body = await res.json();
    check("M18. Same source to a different target -> 409 conflict, existing mapping unchanged", res.status === 409 && /already mapped/i.test(body.error) && (await mappingRows(HR.ops.id))[0].departmentId === dOps.id);
    res = await approve(HR.spare.id, dOps.id);
    body = await res.json();
    check("M19. A second source onto an already-mapped target (many-to-one) -> 409, nothing written", res.status === 409 && /many-to-one/i.test(body.error) && (await mappingRows(HR.spare.id)).length === 0);
    res = await approve(HR.qa.id, dCrossTarget.id);
    check("M20. Cross-company mapping (source company A -> department under B) is allowed", res.status === 200 && (await mappingRows(HR.qa.id))[0]?.departmentId === dCrossTarget.id);

    const concurrent = await Promise.all(Array.from({ length: 5 }, () => approve(HR.conc.id, dConc.id)));
    check("M21. 5 concurrent approvals of one pair: all 200, exactly one mapping row", concurrent.every((r) => r.status === 200) && (await mappingRows(HR.conc.id)).length === 1, concurrent.map((r) => r.status).join(","));

    res = await list(dInBu.id);
    body = await res.json();
    check("M22. Focus on a Business-Unit department: reported ineligible with the reason", body.focusDepartment?.id === dInBu.id && body.focusDepartment.eligible === false && /directly under a company/i.test(body.focusDepartment.ineligibleReason));
    res = await list(dWf.id);
    body = await res.json();
    check("M23. Focus on an eligible SQLGeneral department: eligible, Company named", body.focusDepartment?.eligible === true && body.focusDepartment.company?.name === coA.name);
    sourceAvailable = false;
    res = await list();
    body = await res.json();
    check("M24. SQLGeneral unavailable: 200, source.ok false with reason, persisted mappings still listed", res.status === 200 && body.source.ok === false && !!body.source.reason && body.mappings.some((m: any) => m.sqlGeneralDepartmentId === HR.ops.id));
    sourceAvailable = true;

    // ════════ W. End-to-end workflow ════════
    console.log("\n=== W. End-to-end: approve, move, real sync ===\n");
    const wfUser = syncUsers.wf;
    const status = await prisma.ticketStatus.findFirst({ where: { departmentId: dWf.id, ...ORDINARY_STATUS_WHERE }, orderBy: { order: "asc" } });
    const priority = await prisma.ticketPriority.findFirst({ where: { departmentId: dWf.id } });
    check("W0. Department has its ticket configuration", !!status && !!priority);
    const ticket = await prisma.ticket.create({ data: { title: C("SGM Ticket"), description: "fixture", departmentId: dWf.id, requesterId: wfUser, statusId: status!.id, priorityId: priority!.id } });
    ticketIds.push(ticket.id);
    const project = await fixtureCreateProject(prisma, { data: { title: C("SGM Project"), ownerId: wfUser, departmentId: dWf.id } });
    projectIds.push(project.id);
    const wfBefore = await prisma.department.findUniqueOrThrow({ where: { id: dWf.id } });
    const membershipBefore = await activeIn(wfUser, dWf.id);
    check("W1. Start: unmapped SQLGeneral department with an active synced member", wfBefore.importSource === OrganizationNodeSource.SQLGENERAL && (await mappingRows(HR.wf.id)).length === 0 && !!membershipBefore);
    res = await patch(dWf.id, { companyId: coB.id });
    body = await res.json();
    check("W2. Company reassignment blocked (409 sync_managed_department)", res.status === 409 && body.code === "sync_managed_department" && (await prisma.department.findUnique({ where: { id: dWf.id } }))?.companyId === coA.id);
    res = await approve(HR.wf.id, dWf.id);
    check("W3. Mapping approved through the API", res.status === 200);
    const mappingAfterApproval = (await mappingRows(HR.wf.id))[0];
    res = await patch(dWf.id, { companyId: coB.id });
    check("W4. Company reassignment now allowed (200), directly under B", res.status === 200 && (await prisma.department.findUnique({ where: { id: dWf.id } }))?.companyId === coB.id);
    const r1 = await sync(wfUser, "sgm-wf");
    const membershipAfter = await activeIn(wfUser, dWf.id);
    check("W5. Real worker run for the existing member succeeds", r1.outcome === "succeeded", r1.attempt.lastError ?? undefined);
    check("W6. Existing membership intact (same row, primary, source, role)", !!membershipAfter && membershipAfter.id === membershipBefore!.id && membershipAfter.isPrimary === membershipBefore!.isPrimary && membershipAfter.source === membershipBefore!.source && membershipAfter.role === membershipBefore!.role);
    check("W6b. User stays placed in the moved department; their own Company unchanged", (await user(wfUser)).departmentId === dWf.id && (await user(wfUser)).companyId === coA.id);
    const wfNew = await makeUser("wf-new");
    hrUsers["sgm-wf-new"] = inA(HR.wf.id);
    const r2 = await sync(wfNew.id, "sgm-wf-new");
    check("W7. New user with the same SQLGeneral department resolves to the same department", r2.outcome === "succeeded" && (await user(wfNew.id)).departmentId === dWf.id);
    await sync(wfUser, "sgm-wf");
    check("W8. No duplicate department created (repeated sync included)", (await named(NAMES.wf)).length === 1);
    const mappingNow = (await mappingRows(HR.wf.id))[0];
    check("W9. Approved mapping unchanged (target, approver, approvedAt)", mappingNow.departmentId === dWf.id && mappingNow.approvedById === mappingAfterApproval.approvedById && mappingNow.approvedAt.getTime() === mappingAfterApproval.approvedAt.getTime());
    const wfAfter = await prisma.department.findUniqueOrThrow({ where: { id: dWf.id } });
    check("W10. Department ID, slug and name preserved; ticket and project still linked", wfAfter.id === wfBefore.id && wfAfter.slug === wfBefore.slug && wfAfter.name === wfBefore.name && (await prisma.ticket.findUnique({ where: { id: ticket.id } }))?.departmentId === dWf.id && (await prisma.project.findUnique({ where: { id: project.id } }))?.departmentId === dWf.id);

    // ════════ P. Business Unit placement ════════
    console.log("\n=== P. Business Unit placement and unrelated settings ===\n");
    res = await patch(dUnm.id, { businessUnitId: buA.id });
    check("P1. Unmapped SQLGeneral department -> Business Unit: 409 sync_managed_department", res.status === 409 && (await res.json()).code === "sync_managed_department");
    res = await patch(dUnm.id, { description: "edited while unmapped" });
    check("P2. ...unrelated settings still editable (200)", res.status === 200 && (await prisma.department.findUnique({ where: { id: dUnm.id } }))?.description === "edited while unmapped");
    res = await patch(dWf.id, { businessUnitId: buB.id });
    check("P3. Mapped SQLGeneral department -> Business Unit: 409 sync_managed_department_business_unit", res.status === 409 && (await res.json()).code === "sync_managed_department_business_unit");
    res = await patch(dWf.id, { description: "edited while mapped" });
    check("P4. ...unrelated settings still editable (200), placement unchanged", res.status === 200 && (await prisma.department.findUnique({ where: { id: dWf.id } }))?.businessUnitId === null);
    res = await patch(dWf.id, { companyId: coB.id, businessUnitId: buB.id });
    check("P5. Forged combined company+BU request on a mapped department: 409", res.status === 409);
    res = await patch(dOrdinary.id, { businessUnitId: buB.id });
    check("P6. Ordinary department -> Business Unit of another Company: allowed (200)", res.status === 200 && (await prisma.department.findUnique({ where: { id: dOrdinary.id } }))?.businessUnitId === buB.id);
    res = await patch(dOrdinary.id, { companyId: coA.id, businessUnitId: null });
    check("P7. Ordinary department -> back directly under A: allowed (200)", res.status === 200 && (await prisma.department.findUnique({ where: { id: dOrdinary.id } }))?.companyId === coA.id);
    // Stale state: the guard re-reads the mapping per request.
    await prisma.sqlGeneralDepartmentMapping.delete({ where: { sqlGeneralDepartmentId: HR.wf.id } });
    res = await patch(dWf.id, { companyId: coA.id });
    check("P8. Mapping removed after approval -> the next move is refused again (server-side state)", res.status === 409 && (await prisma.department.findUnique({ where: { id: dWf.id } }))?.companyId === coB.id);
  } finally {
    delete process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED;
    console.log("\nCleaning up test data...\n");
    try {
      const depts = await prisma.department.findMany({ where: { name: { contains: String(RUN) } }, select: { id: true } });
      const deptIds = depts.map((d) => d.id);
      await prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: userIds } }, { departmentId: { in: deptIds } }] } });
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.sqlGeneralDepartmentMapping.deleteMany({ where: { OR: [{ departmentId: { in: deptIds } }, { sqlGeneralDepartmentId: { contains: String(RUN) } }] } });
      await prisma.sqlGeneralCompanyMapping.deleteMany({ where: { companyId: { in: companyIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.department.deleteMany({ where: { id: { in: deptIds } } });
      await prisma.businessUnit.deleteMany({ where: { id: { in: businessUnitIds } } });
      await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
      check("Cleanup: no fixtures left", (await prisma.department.count({ where: { name: { contains: String(RUN) } } })) === 0 && (await prisma.company.count({ where: { name: { contains: String(RUN) } } })) === 0 && (await prisma.user.count({ where: { email: { contains: String(RUN) } } })) === 0);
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
