/**
 * "Share with my department" = the REQUESTER's own Department (owner decision),
 * persisted on Ticket.sharedWithDepartmentId — never the destination Department.
 *
 *  R1  Two Commercial Finance users create tickets addressed to IT with sharing on
 *      (real POST /api/tickets): both are shared with Commercial Finance.
 *  R2  Each sees the other's ticket: canViewTicket, GET /api/tickets/[id],
 *      All Tickets (buildTicketListWhere) and Shared Tickets (buildSharedTicketsWhere).
 *  R3  Not visible to: another Department's user, a Commercial Finance member whose
 *      role lacks ticket.view, an inactive membership, a user with no membership.
 *  R4  Destination agents (IT) keep their normal access.
 *  R5  Shared visibility is read-only: no edit, status change or share change.
 *  R6  Multiple memberships: no unique primary → explicit choice required (422),
 *      a non-member Department is refused, the chosen one is persisted; a unique
 *      primary is used automatically.
 *  R7  Sharing Department is NOT re-pointed by a ticket transfer or by the
 *      requester's later membership changes.
 *  R8  Turning sharing off revokes exactly that access; requester / destination
 *      agent access is unaffected. Turning it on again resolves the requester's
 *      CURRENT Department. A non-requester with ticket.share.department shares to
 *      the requester's Department, not their own.
 *  R9  Historical shares (sharedWithDepartmentId NULL) keep their original
 *      destination-department rule; nothing is widened or re-pointed by edits.
 *
 * Runs in a disposable database (gate mode "isolated").
 */
import { check, section, summary, initKbHarness, call, makeFixtures, type U } from "./kb-test-harness";
import { membershipFixture } from "./membership-test-fixture";

async function main() {
  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "RDS");
  const { Role } = fx;
  const { DepartmentRole } = await import("@prisma/client");
  const scope = await import("@/lib/services/department-scope-service");
  const ticketsRoute = await import("@/app/api/tickets/route");
  const ticketRoute = await import("@/app/api/tickets/[id]/route");
  const deptRoute = await import("@/app/api/tickets/[id]/department/route");

  const company = await fx.mkCompany("Group");
  const CF = await fx.mkDept("Commercial Finance", company.id);
  const IT = await fx.mkDept("IT", company.id);
  const HR = await fx.mkDept("HR", company.id);
  const OPS = await fx.mkDept("Operations", company.id);

  const noViewRole = await fx.mkRole("NOVIEW", "DEPARTMENT", ["ticket.create"]);
  const shareRole = await fx.mkRole("SHARER", "GLOBAL", ["ticket.view", "ticket.create", "ticket.share.department"]);

  const membership = (userId: string, departmentId: string, role: any, extra: Record<string, unknown> = {}) =>
    membershipFixture.create({ data: { userId, departmentId, role, source: "MANUAL", isActive: true, isPrimary: false, ...extra } });

  const cf1 = await fx.mkUser("cf1");
  const cf2 = await fx.mkUser("cf2");
  const hr1 = await fx.mkUser("hr1");
  const cfNoView = await fx.mkUser("cfnoview");
  const cfInactive = await fx.mkUser("cfinactive");
  const loner = await fx.mkUser("loner");
  const itAgent = await fx.mkUser("itagent");
  const itRequester = await fx.mkUser("itrequester");
  const multi = await fx.mkUser("multi");
  const multiPrimary = await fx.mkUser("multiprimary");
  const opsOnly = await fx.mkUser("opsonly");
  const sharer = await fx.mkUser("sharer", Role.USER, shareRole.id);
  const admin = await fx.mkUser("admin", Role.ADMIN);

  const cf1Membership = await membership(cf1.id, CF.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(cf2.id, CF.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(hr1.id, HR.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(cfNoView.id, CF.id, DepartmentRole.VIEWER, { customRoleId: noViewRole.id, isPrimary: true });
  await membership(cfInactive.id, CF.id, DepartmentRole.REQUESTER, { isActive: false });
  await membership(itAgent.id, IT.id, DepartmentRole.AGENT_ASSIGNEE, { isPrimary: true });
  await membership(itRequester.id, IT.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(multi.id, CF.id, DepartmentRole.REQUESTER);
  await membership(multi.id, OPS.id, DepartmentRole.REQUESTER);
  await membership(multiPrimary.id, CF.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(multiPrimary.id, OPS.id, DepartmentRole.REQUESTER);
  await membership(opsOnly.id, OPS.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(sharer.id, HR.id, DepartmentRole.REQUESTER, { isPrimary: true });
  await membership(sharer.id, IT.id, DepartmentRole.AGENT_ASSIGNEE); // can open IT tickets; HR stays their own primary Department

  const create = (u: U, body: Record<string, unknown>) =>
    call(u, ticketsRoute.POST, "/api/tickets", { method: "POST", body: { title: "Printer on floor 2 is broken", description: "It does not print anything since this morning.", departmentId: IT.id, ...body } });
  const get = (u: U, id: string) => call(u, ticketRoute.GET, `/api/tickets/${id}`, { params: { id } });
  const patch = (u: U, id: string, body: Record<string, unknown>) => call(u, ticketRoute.PATCH, `/api/tickets/${id}`, { method: "PATCH", body, params: { id } });
  const row = (id: string) => prisma.ticket.findUniqueOrThrow({ where: { id } });
  const canView = async (u: U, id: string) => scope.canViewTicket(u.id, u.role, await row(id));
  const inAll = async (u: U, id: string) => {
    const w = await scope.buildTicketListWhere(u.id, u.role);
    return "denied" in w ? false : (await prisma.ticket.count({ where: { AND: [w, { id }] } })) === 1;
  };
  const inShared = async (u: U, id: string, dept?: string) => (await prisma.ticket.count({ where: { AND: [await scope.buildSharedTicketsWhere(u.id, u.role, dept), { id }] } })) === 1;
  const sees = async (u: U, id: string) => ({ view: await canView(u, id), api: (await get(u, id)).status, all: await inAll(u, id), shared: await inShared(u, id) });

  // ── R1 ───────────────────────────────────────────────────────────────────
  section("R1. Two Commercial Finance users share tickets addressed to IT");
  const r1 = await create(cf1, { shareWithDepartment: true });
  const r2 = await create(cf2, { shareWithDepartment: true });
  check("R1a. cf1 creates an IT ticket with sharing on → 201", r1.status === 201, r1.body);
  check("R1b. cf2 creates an IT ticket with sharing on → 201", r2.status === 201, r2.body);
  const t1 = await row(r1.body.id);
  const t2 = await row(r2.body.id);
  check("R1c. both are addressed to IT and shared with Commercial Finance (not IT)", t1.departmentId === IT.id && t2.departmentId === IT.id && t1.sharedWithDepartmentId === CF.id && t2.sharedWithDepartmentId === CF.id && t1.shareWithDepartment && t2.shareWithDepartment);
  const forged = await create(cf1, { shareWithDepartment: true, shareDepartmentId: HR.id });
  check("R1d. a forged sharing Department the requester is not a member of → 422", forged.status === 422 && forged.body?.code === "share_department_invalid", forged.body);
  const unshared = await create(cf1, {});
  check("R1e. without sharing nothing is stored", unshared.status === 201 && (await row(unshared.body.id)).sharedWithDepartmentId === null);

  // ── R2 ───────────────────────────────────────────────────────────────────
  section("R2. They see each other's tickets everywhere");
  const s21 = await sees(cf2, t1.id);
  const s12 = await sees(cf1, t2.id);
  check("R2a. cf2 sees cf1's ticket: detail rule, API, All Tickets, Shared Tickets", s21.view && s21.api === 200 && s21.all && s21.shared, s21);
  check("R2b. cf1 sees cf2's ticket the same way", s12.view && s12.api === 200 && s12.all && s12.shared, s12);
  check("R2c. Shared Tickets narrowed to Commercial Finance keeps them; narrowed to IT (not a membership) is empty", (await inShared(cf2, t1.id, CF.id)) && !(await inShared(cf2, t1.id, IT.id)));
  check("R2d. an unshared ticket of cf1 stays private", !(await canView(cf2, unshared.body.id)) && !(await inAll(cf2, unshared.body.id)));

  // ── R3 ───────────────────────────────────────────────────────────────────
  section("R3. Unauthorized users");
  for (const [label, u] of [["HR user", hr1], ["CF member without ticket.view", cfNoView], ["inactive CF membership", cfInactive], ["user with no membership", loner], ["IT requester-tier member", itRequester]] as const) {
    const s = await sees(u, t1.id);
    check(`R3. ${label} cannot see it (detail, API, lists)`, !s.view && s.api !== 200 && !s.all && !s.shared, s);
  }

  // ── R4 ───────────────────────────────────────────────────────────────────
  section("R4. Destination agents keep normal access");
  const ag = await sees(itAgent, t1.id);
  check("R4a. IT agent sees it (detail, API, All Tickets)", ag.view && ag.api === 200 && ag.all, ag);
  check("R4b. ...but it is not in the IT agent's Shared Tickets (not shared with IT)", !ag.shared);

  // ── R5 ───────────────────────────────────────────────────────────────────
  section("R5. Shared visibility is read-only");
  const e1 = await patch(cf2, t1.id, { title: "Changed by a colleague who can only view" });
  check("R5a. colleague cannot edit the title", e1.status === 403, e1.status);
  const st = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: IT.id, isClosed: true, systemKey: null } });
  const e2 = await patch(cf2, t1.id, { statusId: st.id });
  check("R5b. colleague cannot change the status", e2.status === 403, e2.status);
  const e3 = await patch(cf2, t1.id, { shareWithDepartment: false });
  check("R5c. colleague cannot turn sharing off", e3.status === 403, e3.status);
  check("R5d. ticket unchanged", (await row(t1.id)).title === t1.title && (await row(t1.id)).shareWithDepartment);

  // ── R6 ───────────────────────────────────────────────────────────────────
  section("R6. Multiple Department memberships");
  const m1 = await create(multi, { shareWithDepartment: true });
  check("R6a. two memberships, no primary, no choice → 422 share_department_required with both options", m1.status === 422 && m1.body?.code === "share_department_required" && (m1.body?.options ?? []).map((o: any) => o.id).sort().join() === [CF.id, OPS.id].sort().join(), m1.body);
  const m2 = await create(multi, { shareWithDepartment: true, shareDepartmentId: HR.id });
  check("R6b. choosing a Department they don't belong to → 422", m2.status === 422 && m2.body?.code === "share_department_invalid", m2.body);
  const m3 = await create(multi, { shareWithDepartment: true, shareDepartmentId: OPS.id });
  const tm = m3.status === 201 ? await row(m3.body.id) : null;
  check("R6c. explicit choice Operations → persisted", m3.status === 201 && tm?.sharedWithDepartmentId === OPS.id, m3.body);
  check("R6d. ...visible to an Operations member, not to Commercial Finance members", !!tm && (await canView(opsOnly, tm.id)) && (await inShared(opsOnly, tm.id)) && !(await canView(cf2, tm.id)) && !(await inShared(cf2, tm.id)));
  const m4 = await create(multiPrimary, { shareWithDepartment: true });
  check("R6e. unique primary Department used automatically", m4.status === 201 && (await row(m4.body.id)).sharedWithDepartmentId === CF.id, m4.body);
  const none = await create(loner, { shareWithDepartment: true });
  check("R6f. requester with no active Department → 422, nothing guessed", none.status === 422 && none.body?.code === "share_department_unavailable", none.body);

  // ── R7 ───────────────────────────────────────────────────────────────────
  section("R7. Not re-pointed by transfer or membership changes");
  const mv = await call(admin, deptRoute.PATCH, `/api/tickets/${t1.id}/department`, { method: "PATCH", body: { departmentId: HR.id }, params: { id: t1.id } });
  const moved = await row(t1.id);
  check("R7a. transferring the ticket to HR keeps it shared with Commercial Finance", mv.status === 200 && moved.departmentId === HR.id && moved.sharedWithDepartmentId === CF.id && moved.shareWithDepartment, { status: mv.status, body: mv.body });
  check("R7b. cf2 still sees it after the transfer", await canView(cf2, t1.id));
  await membershipFixture.update({ where: { id: cf1Membership.id }, data: { isActive: false, isPrimary: false } });
  await membership(cf1.id, HR.id, DepartmentRole.REQUESTER, { isPrimary: true });
  check("R7c. requester moving to HR does not re-point the share", (await row(t1.id)).sharedWithDepartmentId === CF.id && (await canView(cf2, t1.id)));

  // ── R8 ───────────────────────────────────────────────────────────────────
  section("R8. Revocation and re-enabling");
  const off = await patch(cf2, t2.id, { shareWithDepartment: false });
  const t2off = await row(t2.id);
  check("R8a. requester turns sharing off → flag and sharing Department cleared", off.status === 200 && !t2off.shareWithDepartment && t2off.sharedWithDepartmentId === null, off.body);
  const rev = await sees(cf1, t2.id);
  check("R8b. colleague loses access (detail, API, lists)", !rev.view && rev.api !== 200 && !rev.all && !rev.shared, rev);
  check("R8c. requester and IT agent keep their own access", (await canView(cf2, t2.id)) && (await canView(itAgent, t2.id)));
  const on = await patch(cf2, t2.id, { shareWithDepartment: true });
  check("R8d. turning it on again resolves the requester's current Department (CF)", on.status === 200 && (await row(t2.id)).sharedWithDepartmentId === CF.id && (await canView(cf1, t2.id)) === false, on.body);
  // cf1 is no longer an active CF member (R7c), so cf1 must not see it; another CF member does.
  check("R8e. ...visible again to an active CF member", await canView(multiPrimary, t2.id));
  const byOther = await create(cf2, {});
  const sh = await patch(sharer, byOther.body.id, { shareWithDepartment: true });
  check("R8f. a non-requester with ticket.share.department shares to the REQUESTER's Department (CF), not their own (HR)", sh.status === 200 && (await row(byOther.body.id)).sharedWithDepartmentId === CF.id, sh.body);
  const reOn = await patch(cf1, t1.id, { shareWithDepartment: true, title: "Printer on floor 2 is still broken" });
  check("R8g. re-sending 'on' with other edits never re-points an existing share", reOn.status === 200 && (await row(t1.id)).sharedWithDepartmentId === CF.id, reOn.body);

  // ── R9 ───────────────────────────────────────────────────────────────────
  section("R9. Historical shares keep the original rule");
  const openIT = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: IT.id, isDefault: true } });
  const legacy = await prisma.ticket.create({ data: { title: "Legacy shared ticket", description: "Shared before the requester-department rule.", source: "WEB", requesterId: cf2.id, statusId: openIT.id, departmentId: IT.id, shareWithDepartment: true } });
  check("R9a. stored as a historical share (no sharing Department)", legacy.sharedWithDepartmentId === null);
  check("R9b. still visible to the IT requester-tier member (unchanged rule)", (await canView(itRequester, legacy.id)) && (await inAll(itRequester, legacy.id)) && (await inShared(itRequester, legacy.id)));
  check("R9c. NOT widened to the requester's Commercial Finance colleagues", !(await canView(multiPrimary, legacy.id)) && !(await inAll(multiPrimary, legacy.id)) && !(await inShared(multiPrimary, legacy.id)));
  const lt = await patch(cf2, legacy.id, { title: "Legacy shared ticket (edited)", shareWithDepartment: true });
  check("R9d. editing it (even re-sending 'shared') leaves it a historical share", lt.status === 200 && (await row(legacy.id)).sharedWithDepartmentId === null && (await row(legacy.id)).shareWithDepartment, lt.body);

  // ── cleanup (disposable database; kept tidy anyway) ─────────────────────
  const created = await prisma.ticket.findMany({ where: { requesterId: { in: fx.ids.users } }, select: { id: true } });
  await prisma.ticketHistory.deleteMany({ where: { ticketId: { in: created.map((t: { id: string }) => t.id) } } }).catch(() => undefined);
  summary();
}

main().catch((e) => { console.error(e); console.log("\n0 passed, 1 failed"); process.exit(1); }).finally(async () => { const { prisma } = await import("@/lib/prisma"); await prisma.$disconnect(); });
