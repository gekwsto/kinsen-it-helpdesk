/**
 * Company reassignment from the Department Settings form
 * (PATCH /api/admin/departments/[id]) and Company / Business Unit selection
 * on Create Department (POST /api/admin/departments) — both through the one
 * shared validation path, lib/services/department-placement-service.ts.
 *
 * Covers:
 *  - authorization: changing the Company needs global department.update AND
 *    businessUnit.update (same gate as a Business Unit change); a
 *    department-scoped department.manageSettings holder can still rename
 *    but not move; plain users get 403; create needs department.create.
 *  - validation: unknown company/business unit, BU not under the chosen
 *    company, company can't be cleared, "" rejected, name clash directly
 *    under the target company, SQLGeneral sync safeguard (blocked without an
 *    approved SQLGeneral Department mapping, allowed with one).
 *  - placement outcomes: BU -> other company directly, BU -> other company's
 *    BU, direct -> BU, clearing the BU (direct under the same company),
 *    company-only change keeping a compatible BU / clearing an incompatible
 *    one, idempotent resubmit.
 *  - preservation: Department ID, members, memberships, tickets, projects,
 *    sub-departments, Microsoft and SQLGeneral mappings untouched; users'
 *    own company fields untouched; organization tree cache invalidated.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *          --experimental-test-module-mocks --import tsx scripts/test-department-company-reassignment.ts
 */
// Fixture statuses exclude system-reserved ones (e.g. Merged) — canonical predicate.
import { ORDINARY_STATUS_WHERE } from "@/lib/services/ticket-merge-status";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { Role, RoleScope, DepartmentRole, MembershipSource, MicrosoftMappingSourceType, OrganizationNodeSource } from "@prisma/client";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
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

const RUN_ID = Date.now();
let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;

mock.module("@/lib/auth", {
  namedExports: {
    auth: async () => currentSession,
    handlers: {},
    signIn: async () => {},
    signOut: async () => {},
  },
});

async function main() {
  const { PATCH } = await import("@/app/api/admin/departments/[id]/route");
  const { POST } = await import("@/app/api/admin/departments/route");
  const { getDepartmentTree, invalidateOrganizationTreeCache } = await import("@/lib/services/organization-tree-service");

  const companyIds: string[] = [];
  const businessUnitIds: string[] = [];
  const departmentIds: string[] = [];
  const userIds: string[] = [];
  const customRoleKeys: string[] = [];
  const membershipIds: string[] = [];
  const ticketIds: string[] = [];
  const projectIds: string[] = [];
  const subDepartmentIds: string[] = [];
  const mappingIds: string[] = [];
  const sqlMappingIds: string[] = [];

  const req = (method: string, body: unknown) =>
    new NextRequest("http://localhost/api/admin/departments/x", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const patch = (id: string, body: unknown) => PATCH(req("PATCH", body), { params: Promise.resolve({ id }) });
  const post = (body: unknown) => POST(req("POST", body));
  const place = (id: string) => prisma.department.findUnique({ where: { id }, select: { id: true, businessUnitId: true, companyId: true, name: true } });
  const newDept = async (name: string, placement: { businessUnitId?: string; companyId?: string }) => {
    const d = await createDepartment({ name: `${name} ${RUN_ID}`, ...placement });
    departmentIds.push(d.id);
    return d;
  };

  function treeLocation(nodes: any[], departmentId: string, company: string | null = null, bu: string | null = null): { companyId: string | null; businessUnitId: string | null } | null {
    for (const node of nodes) {
      if (node.type === "department" && node.id === departmentId) return { companyId: company, businessUnitId: bu };
      const nextCompany = node.type === "company" ? node.id : company;
      const nextBu = node.type === "businessUnit" ? node.id : bu;
      const found = treeLocation(node.children ?? [], departmentId, nextCompany, nextBu);
      if (found) return found;
    }
    return null;
  }

  try {
    const mkCompany = async (label: string) => {
      const name = `Reassign ${label} ${RUN_ID}`;
      const c = await prisma.company.create({ data: { name, domain: `reassign-${label.toLowerCase()}-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(name) } });
      companyIds.push(c.id);
      return c;
    };
    const companyA = await mkCompany("A");
    const companyB = await mkCompany("B");
    const mkBu = async (label: string, companyId: string) => {
      const bu = await prisma.businessUnit.create({ data: { name: `Reassign BU ${label} ${RUN_ID}`, companyId } });
      businessUnitIds.push(bu.id);
      return bu;
    };
    const buA1 = await mkBu("A1", companyA.id);
    const buA2 = await mkBu("A2", companyA.id);
    const buB1 = await mkBu("B1", companyB.id);

    // ── Actors ──
    const adminUser = await prisma.user.create({ data: { email: `reassign-admin-${RUN_ID}@example.com`, role: Role.ADMIN } });
    const plainUser = await prisma.user.create({ data: { email: `reassign-plain-${RUN_ID}@example.com`, role: Role.USER } });
    const deptAdminUser = await prisma.user.create({ data: { email: `reassign-deptadmin-${RUN_ID}@example.com`, role: Role.USER } });
    userIds.push(adminUser.id, plainUser.id, deptAdminUser.id);
    const [deptUpdate, buUpdate, deptCreate] = await Promise.all(
      ["department.update", "businessUnit.update", "department.create"].map((key) => prisma.permission.findUnique({ where: { key } }))
    );
    if (!deptUpdate || !buUpdate || !deptCreate) throw new Error("Seeded permission rows missing.");
    const fullRole = await prisma.customRole.create({ data: { key: `reassign-full-${RUN_ID}`, name: `Reassign Full ${RUN_ID}`, scope: RoleScope.GLOBAL } });
    const partialRole = await prisma.customRole.create({ data: { key: `reassign-partial-${RUN_ID}`, name: `Reassign Partial ${RUN_ID}`, scope: RoleScope.GLOBAL } });
    customRoleKeys.push(fullRole.key, partialRole.key);
    await prisma.rolePermission.createMany({
      data: [
        { roleKey: fullRole.key, permissionId: deptUpdate.id },
        { roleKey: fullRole.key, permissionId: buUpdate.id },
        { roleKey: partialRole.key, permissionId: deptUpdate.id },
      ],
    });
    const fullUser = await prisma.user.create({ data: { email: `reassign-full-${RUN_ID}@example.com`, role: Role.USER, customRoleId: fullRole.id } });
    const partialUser = await prisma.user.create({ data: { email: `reassign-partial-${RUN_ID}@example.com`, role: Role.USER, customRoleId: partialRole.id } });
    userIds.push(fullUser.id, partialUser.id);
    const as = (u: { id: string; role: Role; customRoleId: string | null }) => {
      currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } };
    };

    // ── Main department (under buA1) with every kind of dependent record ──
    const dept = await newDept("Reassign Main", { businessUnitId: buA1.id });
    const memberUser = await prisma.user.create({ data: { email: `reassign-member-${RUN_ID}@example.com`, role: Role.USER, departmentId: dept.id, companyId: companyA.id } });
    userIds.push(memberUser.id);
    const membership = await membershipFixture.create({
      data: { userId: memberUser.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isActive: true },
    });
    membershipIds.push(membership.id);
    for (const u of [fullUser, partialUser, deptAdminUser]) {
      const m = await membershipFixture.create({
        data: { userId: u.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isActive: true },
      });
      membershipIds.push(m.id);
    }
    const status = await prisma.ticketStatus.findFirst({ where: { departmentId: dept.id, ...ORDINARY_STATUS_WHERE }, orderBy: { order: "asc" } });
    const priority = await prisma.ticketPriority.findFirst({ where: { departmentId: dept.id } });
    const ticket = await prisma.ticket.create({
      data: { title: `Reassign Ticket ${RUN_ID}`, description: "fixture", departmentId: dept.id, requesterId: memberUser.id, statusId: status!.id, priorityId: priority!.id },
    });
    ticketIds.push(ticket.id);
    const project = await fixtureCreateProject(prisma, { data: { title: `Reassign Project ${RUN_ID}`, ownerId: memberUser.id, departmentId: dept.id } });
    projectIds.push(project.id);
    const subDept = await prisma.subDepartment.create({ data: { name: `Reassign Sub ${RUN_ID}`, departmentId: dept.id } });
    subDepartmentIds.push(subDept.id);
    const mappingValue = `reassign-mapping-${RUN_ID}`;
    const msMapping = await prisma.microsoftDepartmentMapping.create({
      data: { sourceType: MicrosoftMappingSourceType.PROFILE_DEPARTMENT, microsoftValue: mappingValue, domain: "", normalizedMicrosoftValue: mappingValue, departmentId: dept.id, departmentRole: DepartmentRole.AGENT_ASSIGNEE },
    });
    mappingIds.push(msMapping.id);

    // ════════ 1. Authorization ════════
    console.log("\n=== 1. Authorization ===\n");
    as(plainUser);
    check("1.1 Plain user, company change -> 403", (await patch(dept.id, { companyId: companyB.id })).status === 403);
    as(deptAdminUser);
    check("1.2 Department Admin (department.manageSettings only), company change -> 403", (await patch(dept.id, { companyId: companyB.id })).status === 403);
    check("1.3 Department Admin, clearing the business unit -> 403", (await patch(dept.id, { businessUnitId: null })).status === 403);
    const renameRes = await patch(dept.id, { description: "edited by department admin" });
    check("1.4 Department Admin can still edit description (settings unaffected)", renameRes.status === 200);
    as(partialUser);
    check("1.5 department.update without businessUnit.update, company change -> 403", (await patch(dept.id, { companyId: companyB.id })).status === 403);
    check("1.6 Placement unchanged after every rejected attempt", (await place(dept.id))?.businessUnitId === buA1.id);
    as(plainUser);
    check("1.7 Plain user cannot create a department with a company -> 403", (await post({ name: `Reassign NoPerm ${RUN_ID}`, companyId: companyA.id })).status === 403);

    // ════════ 2. Validation ════════
    console.log("\n=== 2. Validation ===\n");
    as(adminUser);
    let res: Response = await patch(dept.id, { companyId: `missing-company-${RUN_ID}` });
    check("2.1 Unknown company -> 400 company_not_found", res.status === 400 && (await res.json()).code === "company_not_found");
    res = await patch(dept.id, { businessUnitId: `missing-bu-${RUN_ID}` });
    check("2.2 Unknown business unit -> 400 business_unit_not_found", res.status === 400 && (await res.json()).code === "business_unit_not_found");
    res = await patch(dept.id, { companyId: companyB.id, businessUnitId: buA2.id });
    check("2.3 Business unit of another company -> 400 business_unit_company_mismatch", res.status === 400 && (await res.json()).code === "business_unit_company_mismatch");
    check("2.4 companyId: \"\" -> 422", (await patch(dept.id, { companyId: "" })).status === 422);
    check("2.5 companyId: null (clearing the company) -> 422", (await patch(dept.id, { companyId: null })).status === 422);
    check("2.6 businessUnitId: \"\" -> 422 (null is the only way to clear)", (await patch(dept.id, { businessUnitId: "" })).status === 422);
    check("2.7 Placement unchanged after every rejected attempt", (await place(dept.id))?.businessUnitId === buA1.id);

    const clashName = `Reassign Clash ${RUN_ID}`;
    const clashUnderB = await newDept("Reassign Clash", { companyId: companyB.id });
    const clashMover = await newDept("Reassign Clash", { businessUnitId: buA1.id }); // same name, different placement: allowed
    res = await patch(clashMover.id, { companyId: companyB.id });
    check("2.8 Same-named department already directly under the target company -> 409 department_name_conflict", res.status === 409 && (await res.json()).code === "department_name_conflict");
    res = await patch(clashMover.id, { companyId: companyB.id, businessUnitId: buB1.id });
    check("2.9 ...but moving it under a business unit of that company is allowed (uniqueness only guards direct placement)", res.status === 200);
    check("2.9 clash fixture untouched", (await place(clashUnderB.id))?.companyId === companyB.id && clashName.length > 0);

    // A department that never had a company: placing it is not a "cross-company move".
    const orphan = await newDept("Reassign Orphan", {});
    res = await patch(orphan.id, { businessUnitId: null });
    check("2.10 Department with no company, BU cleared (nothing to place) -> 200, still unplaced", res.status === 200 && (await place(orphan.id))?.companyId === null);
    res = await patch(orphan.id, { companyId: companyA.id });
    const orphanAfter = await place(orphan.id);
    check("2.11 Department with no company gets one -> 200, directly under it", res.status === 200 && orphanAfter?.companyId === companyA.id && orphanAfter?.businessUnitId === null);

    // ── SQLGeneral synchronization safeguard ──
    const sqlDept = await newDept("Reassign SQL", { companyId: companyA.id });
    await prisma.department.update({ where: { id: sqlDept.id }, data: { importSource: OrganizationNodeSource.SQLGENERAL } });
    res = await patch(sqlDept.id, { companyId: companyB.id });
    check("2.12 SQLGeneral-imported department without an approved SQLGeneral mapping -> 409 sync_managed_department", res.status === 409 && (await res.json()).code === "sync_managed_department");
    check("2.12 ...and it stays under its company", (await place(sqlDept.id))?.companyId === companyA.id);
    res = await patch(sqlDept.id, { businessUnitId: buA2.id });
    check("2.13 ...and so is moving it into a Business Unit of the SAME company (sync would re-create it under the company) -> 409", res.status === 409 && (await res.json()).code === "sync_managed_department");
    check("2.13 ...still directly under its company", (await place(sqlDept.id))?.companyId === companyA.id && (await place(sqlDept.id))?.businessUnitId === null);
    res = await patch(sqlDept.id, { name: `Reassign SQL Renamed ${RUN_ID}` });
    check("2.13b Unrelated settings (rename) on the SQLGeneral department still work without a mapping", res.status === 200);
    const sqlMapping = await prisma.sqlGeneralDepartmentMapping.create({ data: { sqlGeneralDepartmentId: `reassign-sqlg-${RUN_ID}`, departmentId: sqlDept.id, approvedById: adminUser.id } });
    sqlMappingIds.push(sqlMapping.id);
    res = await patch(sqlDept.id, { companyId: companyB.id });
    const sqlAfter = await place(sqlDept.id);
    check("2.14 With an approved SQLGeneral mapping the company change is allowed", res.status === 200 && sqlAfter?.companyId === companyB.id && sqlAfter?.businessUnitId === null);
    check("2.14 SQLGeneral mapping still points at the same department", (await prisma.sqlGeneralDepartmentMapping.findUnique({ where: { id: sqlMapping.id } }))?.departmentId === sqlDept.id);
    res = await patch(sqlDept.id, { businessUnitId: buB1.id });
    check("2.15 Mapped SQLGeneral department into a Business Unit -> 409 sync_managed_department_business_unit (sync needs a direct company)", res.status === 409 && (await res.json()).code === "sync_managed_department_business_unit");
    check("2.15 ...still directly under company B", (await place(sqlDept.id))?.companyId === companyB.id && (await place(sqlDept.id))?.businessUnitId === null);

    // Legacy department without a company: unrelated edits never force a placement.
    const legacy = await newDept("Reassign Legacy", {});
    res = await patch(legacy.id, { name: `Reassign Legacy Renamed ${RUN_ID}`, description: "edited" });
    const legacyAfter = await place(legacy.id);
    check("2.16 Legacy department without a company stays editable (rename/description) -> 200, still no company", res.status === 200 && legacyAfter?.companyId === null && legacyAfter?.businessUnitId === null);

    // ════════ 3. Placement outcomes (delegated admin with both permissions) ════════
    console.log("\n=== 3. Placement outcomes ===\n");
    as(fullUser);
    invalidateOrganizationTreeCache();
    await getDepartmentTree({ activeOnly: false }); // warm the cache

    res = await patch(dept.id, { companyId: companyB.id });
    let p = await place(dept.id);
    check("3.1 BU under A -> company B only: placed directly under B, incompatible BU cleared", res.status === 200 && p?.companyId === companyB.id && p?.businessUnitId === null);
    const body = await (await patch(dept.id, { companyId: companyB.id })).json();
    check("3.2 Response carries the department's company", body.company?.id === companyB.id && body.businessUnit === null);
    check("3.2 Idempotent resubmit of the same company -> unchanged", (await place(dept.id))?.companyId === companyB.id);
    let loc = treeLocation(await getDepartmentTree({ activeOnly: false }), dept.id);
    check("3.3 Organization tree shows it directly under company B immediately (cache invalidated)", loc?.companyId === companyB.id && loc?.businessUnitId === null);

    res = await patch(dept.id, { businessUnitId: buB1.id });
    p = await place(dept.id);
    check("3.4 Direct under B -> BU B1 (same company): BU set, direct company cleared", res.status === 200 && p?.businessUnitId === buB1.id && p?.companyId === null);

    res = await patch(dept.id, { companyId: companyA.id, businessUnitId: buA2.id });
    p = await place(dept.id);
    check("3.5 BU B1 -> company A + BU A2 in one save", res.status === 200 && p?.businessUnitId === buA2.id && p?.companyId === null);
    loc = treeLocation(await getDepartmentTree({ activeOnly: false }), dept.id);
    check("3.5 Organization tree shows it under company A / BU A2", loc?.companyId === companyA.id && loc?.businessUnitId === buA2.id);

    res = await patch(dept.id, { companyId: companyA.id });
    check("3.6 Company-only resubmit (same company) keeps the compatible BU", res.status === 200 && (await place(dept.id))?.businessUnitId === buA2.id);

    res = await patch(dept.id, { businessUnitId: null });
    p = await place(dept.id);
    check("3.7 Clearing the BU (Business Unit optional) -> directly under the same company A", res.status === 200 && p?.businessUnitId === null && p?.companyId === companyA.id);

    res = await patch(dept.id, { businessUnitId: buA1.id, name: `Reassign Main Renamed ${RUN_ID}` });
    p = await place(dept.id);
    check("3.8 Back to the original BU A1 together with a rename", res.status === 200 && p?.businessUnitId === buA1.id && p?.name === `Reassign Main Renamed ${RUN_ID}`);

    // ════════ 4. Preservation ════════
    console.log("\n=== 4. Preservation ===\n");
    check("4.1 Same Department ID throughout", p?.id === dept.id && (await prisma.department.count({ where: { id: dept.id } })) === 1);
    check("4.2 Ticket still in the department", (await prisma.ticket.findUnique({ where: { id: ticket.id } }))?.departmentId === dept.id);
    check("4.3 Project still in the department", (await prisma.project.findUnique({ where: { id: project.id } }))?.departmentId === dept.id);
    check("4.4 Sub-department still in the department", (await prisma.subDepartment.findUnique({ where: { id: subDept.id } }))?.departmentId === dept.id);
    const m = await prisma.departmentMembership.findUnique({ where: { id: membership.id } });
    check("4.5 Membership still active in the department", m?.departmentId === dept.id && m?.isActive === true);
    check("4.6 Microsoft mapping still points at the department", (await prisma.microsoftDepartmentMapping.findUnique({ where: { id: msMapping.id } }))?.departmentId === dept.id);
    const mu = await prisma.user.findUnique({ where: { id: memberUser.id }, select: { departmentId: true, companyId: true } });
    check("4.7 Member's primary department and own company fields untouched", mu?.departmentId === dept.id && mu?.companyId === companyA.id);
    check("4.8 No duplicate department was created by any move", (await prisma.department.count({ where: { name: { contains: `Reassign Main` }, normalizedName: { contains: String(RUN_ID) } } })) === 1);

    // ════════ 5. Create Department with Company / Business Unit ════════
    console.log("\n=== 5. Create Department ===\n");
    as(adminUser);
    res = await post({ name: `Reassign Created Direct ${RUN_ID}`, companyId: companyB.id });
    let created = await res.json();
    if (created?.id) departmentIds.push(created.id);
    check("5.1 Create with company only -> 201, directly under it", res.status === 201 && created.companyId === companyB.id && created.businessUnitId === null && created.company?.id === companyB.id);
    res = await post({ name: `Reassign Created BU ${RUN_ID}`, companyId: companyA.id, businessUnitId: buA1.id });
    created = await res.json();
    if (created?.id) departmentIds.push(created.id);
    check("5.2 Create with company + BU -> 201, under the BU", res.status === 201 && created.businessUnitId === buA1.id && created.companyId === null);
    res = await post({ name: `Reassign Created BU only ${RUN_ID}`, businessUnitId: buB1.id });
    check("5.3 Manual create with a Business Unit but no Company -> 422 (Company required)", res.status === 422);
    res = await post({ name: `Reassign Created Mismatch ${RUN_ID}`, companyId: companyA.id, businessUnitId: buB1.id });
    check("5.4 Create with a BU of another company -> 400 business_unit_company_mismatch", res.status === 400 && (await res.json()).code === "business_unit_company_mismatch");
    res = await post({ name: `Reassign Created Missing ${RUN_ID}`, companyId: `missing-${RUN_ID}` });
    check("5.5 Create with an unknown company -> 400 company_not_found", res.status === 400 && (await res.json()).code === "company_not_found");
    res = await post({ name: `Reassign Clash ${RUN_ID}`, companyId: companyB.id });
    check("5.6 Create with a name already directly under the company -> 409 department_name_conflict", res.status === 409 && (await res.json()).code === "department_name_conflict");
    res = await post({ name: `Reassign Created Plain ${RUN_ID}` });
    check("5.7 Manual create without a Company -> 422 (Company required in the Admin endpoint)", res.status === 422);
    res = await post({ name: `Reassign Created Empty ${RUN_ID}`, companyId: "" });
    check("5.7b Manual create with an empty Company -> 422", res.status === 422);
    check("5.8 Rejected creates left no rows behind", (await prisma.department.count({ where: { name: { in: [`Reassign Created Mismatch ${RUN_ID}`, `Reassign Created Missing ${RUN_ID}`, `Reassign Created Plain ${RUN_ID}`, `Reassign Created Empty ${RUN_ID}`, `Reassign Created BU only ${RUN_ID}`] } } })) === 0);
    const internal = await newDept("Reassign Internal", {});
    check("5.9 Internal createDepartment() (sync/import path) still creates without a Company (backward compatible)", internal.companyId === null && internal.businessUnitId === null);
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.sqlGeneralDepartmentMapping.deleteMany({ where: { id: { in: sqlMappingIds } } });
      await prisma.microsoftDepartmentMapping.deleteMany({ where: { id: { in: mappingIds } } });
      await prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.subDepartment.deleteMany({ where: { id: { in: subDepartmentIds } } });
      await prisma.departmentMembership.deleteMany({ where: { id: { in: membershipIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
      await prisma.rolePermission.deleteMany({ where: { roleKey: { in: customRoleKeys } } });
      await prisma.customRole.deleteMany({ where: { key: { in: customRoleKeys } } });
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.department.deleteMany({ where: { id: { in: departmentIds } } });
      await prisma.businessUnit.deleteMany({ where: { id: { in: businessUnitIds } } });
      await prisma.company.deleteMany({ where: { id: { in: companyIds } } });
      const leftovers = await prisma.department.count({ where: { name: { contains: String(RUN_ID) } } });
      check("Cleanup: no fixture departments left", leftovers === 0);
    } catch (err) {
      console.error("Cleanup failed:", err instanceof Error ? err.message : err);
      failed++;
    }
    invalidateOrganizationTreeCache();
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
