/**
 * Shared Tickets (/tickets/shared) scope + the temporarily hidden
 * "Share with my sub-department" checkbox.
 *
 * Scope (getSharedTicketDepartmentIds / buildSharedTicketsWhere):
 *  S1  REQUESTER-tier user (no ticket.view.all): shared tickets of every eligible
 *      department (union of memberships), any status — Open, In Progress, Closed,
 *      Cancelled, a custom status, a merged child.
 *  S2  Excluded: unshared tickets of the same department, other departments,
 *      inactive memberships, inactive departments, sub-department-only sharing,
 *      own / assigned tickets that are not shared, legacy (no department) tickets.
 *  S3  Every listed ticket passes canViewTicket (detail page access).
 *  S4  Custom DEPARTMENT role with ticket.view only -> eligible; one without
 *      ticket.view -> nothing. No membership -> nothing.
 *  S5  Full-view agent / Admin / Director: scoped to their own memberships only.
 *  S6  Explicit department narrows, never widens (out-of-scope / unknown id -> empty).
 *  S7  Live changes: unshare / reshare, department reassignment, membership
 *      deactivation are reflected on the next server-side evaluation.
 *  S8  The page itself never uses the header's active workspace.
 *
 * Hidden checkbox (UI only):
 *  H1  SHOW_SUBDEPARTMENT_SHARE_CHECKBOX is false and is the only switch.
 *  H2  TicketShareToggles renders no sub-department checkbox / helper text for
 *      any combination of props; department checkbox still renders; nothing at
 *      all (no empty container) when only sub-department sharing is permitted.
 *  H3  Ticket Details / Create Ticket gate the option through the same constant.
 *  H4  Backend untouched: schema field + permission exist, API keeps the
 *      shareWithSubDepartment handling, sub-department sharing still grants view.
 *
 * Usage: node --env-file=.env --import tsx scripts/test-shared-tickets.ts
 * Isolated fixtures (run-id tagged), removed in finally.
 */
import fs from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { membershipFixture } from "./membership-test-fixture";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";
import {
  buildSharedTicketsWhere,
  canViewTicket,
  getNavVisibilityFlags,
  getSharedTicketDepartmentIds,
} from "@/lib/services/department-scope-service";
import { createSubDepartment } from "@/lib/services/sub-department-service";
import { grantSubDepartmentMembership } from "@/lib/services/sub-department-membership-service";
import { SHOW_SUBDEPARTMENT_SHARE_CHECKBOX } from "@/lib/ticket-sharing-ui";
import { TicketShareToggles } from "@/components/tickets/ticket-share-toggles";
(globalThis as any).React = React; // tsx compiles component JSX with the classic runtime (same as test-related-links)

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; }
  else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const RUN_ID = Date.now();
const T = `STK ${RUN_ID}`;
const read = (p: string) => fs.readFileSync(p, "utf8");

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], roles: [] as { id: string; key: string }[], tickets: [] as string[], subDepts: [] as string[] };
  try {
    // ── Departments ───────────────────────────────────────────────────────
    const mkDept = async (tag: string) => {
      const d = await prisma.department.create({ data: { name: `${T} ${tag}`, slug: `stk-${tag.toLowerCase()}-${RUN_ID}` } });
      ids.depts.push(d.id);
      return d;
    };
    const A = await mkDept("A");
    const B = await mkDept("B");
    const C = await mkDept("C"); // unrelated
    const D = await mkDept("D"); // member, but membership inactive
    const E = await mkDept("E"); // member, but department inactive (set below)
    const subA = await createSubDepartment({ departmentId: A.id, name: `${T} SubA` });
    ids.subDepts.push(subA.id);

    const statuses: Record<string, Record<string, string>> = {};
    for (const d of [A, B, C, D, E]) {
      const mk = (name: string, extra: Record<string, unknown> = {}) =>
        prisma.ticketStatus.create({ data: { name, color: "#888888", departmentId: d.id, ...extra } });
      statuses[d.id] = {
        open: (await mk("Open", { isDefault: true, order: 1 })).id,
        progress: (await mk("In Progress", { order: 2 })).id,
        closed: (await mk("Closed", { isClosed: true, order: 3 })).id,
        cancelled: (await mk("Cancelled", { isClosed: true, order: 4 })).id,
        custom: (await mk(`Waiting on Vendor ${RUN_ID}`, { order: 5 })).id,
        merged: (await mk("Merged", { isClosed: true, systemKey: "MERGED", order: 6 })).id,
      };
    }

    // ── Roles / users ─────────────────────────────────────────────────────
    const viewPerm = await prisma.permission.findUniqueOrThrow({ where: { key: "ticket.view" } });
    const createPerm = await prisma.permission.findUniqueOrThrow({ where: { key: "ticket.create" } });
    const mkRole = async (key: string, perms: { id: string }[]) => {
      const r = await prisma.customRole.create({ data: { key: `${key}_${RUN_ID}`, name: `${T} ${key}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
      ids.roles.push({ id: r.id, key: r.key });
      for (const p of perms) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: p.id } });
      return r;
    };
    const viewOnlyRole = await mkRole("STK_VIEW", [viewPerm]);
    const noViewRole = await mkRole("STK_NOVIEW", [createPerm]);
    // GLOBAL custom role holding only ticket.create (a global custom role replaces the base role's grants).
    const globalCreateOnly = await prisma.customRole.create({ data: { key: `STK_GCREATE_${RUN_ID}`, name: `${T} global create only`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    ids.roles.push({ id: globalCreateOnly.id, key: globalCreateOnly.key });
    await prisma.rolePermission.create({ data: { roleKey: globalCreateOnly.key, permissionId: createPerm.id } });

    const mkUser = async (tag: string, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `stk-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, authProvider: AuthProvider.CREDENTIALS, role, isActive: true } });
      ids.users.push(u.id);
      return u;
    };
    const req = await mkUser("requester");
    const custom = await mkUser("custom");
    const noView = await mkUser("noview");
    const noMember = await mkUser("nomember");
    const agent = await mkUser("agent");
    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const other = await mkUser("other");
    const createOnly = await mkUser("createonly");       // global create-only role, membership whose role lacks ticket.view
    const deptViewOnly = await mkUser("deptviewonly");   // global create-only role, but a custom DEPARTMENT role grants ticket.view
    await prisma.user.update({ where: { id: createOnly.id }, data: { customRoleId: globalCreateOnly.id } });
    await prisma.user.update({ where: { id: deptViewOnly.id }, data: { customRoleId: globalCreateOnly.id } });

    const member = (userId: string, departmentId: string, role: DepartmentRole, extra: Record<string, unknown> = {}) =>
      membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isActive: true, ...extra } });
    await member(req.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    const reqB = await member(req.id, B.id, DepartmentRole.REQUESTER);
    await member(req.id, D.id, DepartmentRole.REQUESTER, { isActive: false });
    await member(req.id, E.id, DepartmentRole.REQUESTER);
    await member(custom.id, A.id, DepartmentRole.VIEWER, { customRoleId: viewOnlyRole.id, isPrimary: true });
    await member(noView.id, A.id, DepartmentRole.VIEWER, { customRoleId: noViewRole.id, isPrimary: true });
    await member(agent.id, A.id, DepartmentRole.AGENT_ASSIGNEE, { isPrimary: true });
    await member(admin.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(other.id, A.id, DepartmentRole.REQUESTER, { isPrimary: true });
    await member(createOnly.id, A.id, DepartmentRole.VIEWER, { customRoleId: noViewRole.id, isPrimary: true });
    await member(deptViewOnly.id, A.id, DepartmentRole.VIEWER, { customRoleId: viewOnlyRole.id, isPrimary: true });
    await member(other.id, B.id, DepartmentRole.REQUESTER);
    await member(other.id, C.id, DepartmentRole.REQUESTER);
    await member(other.id, D.id, DepartmentRole.REQUESTER);
    await member(other.id, E.id, DepartmentRole.REQUESTER);
    const g = await grantSubDepartmentMembership(req.id, subA.id);
    check("setup: requester is an active member of Sub-Department A", g.ok === true);
    await prisma.department.update({ where: { id: E.id }, data: { isActive: false } });

    // ── Tickets ───────────────────────────────────────────────────────────
    const mkTicket = async (tag: string, departmentId: string | null, data: Record<string, unknown>) => {
      const statusId = (data.statusId as string) ?? statuses[departmentId ?? A.id].open;
      const t = await prisma.ticket.create({
        data: { title: `${T} ${tag}`, description: "x", requesterId: other.id, departmentId, ...data, statusId },
      });
      ids.tickets.push(t.id);
      return t;
    };
    const sA = statuses[A.id];
    const tOpen = await mkTicket("A shared open", A.id, { shareWithDepartment: true });
    const tProgress = await mkTicket("A shared in progress", A.id, { shareWithDepartment: true, statusId: sA.progress });
    const tClosed = await mkTicket("A shared closed", A.id, { shareWithDepartment: true, statusId: sA.closed, closedAt: new Date() });
    const tCancelled = await mkTicket("A shared cancelled", A.id, { shareWithDepartment: true, statusId: sA.cancelled });
    const tCustom = await mkTicket("A shared custom status", A.id, { shareWithDepartment: true, statusId: sA.custom });
    const tMerged = await mkTicket("A shared merged child", A.id, { shareWithDepartment: true, statusId: sA.merged, mergedIntoId: tOpen.id, mergedAt: new Date() });
    const tUnshared = await mkTicket("A unshared", A.id, {});
    const tSubOnly = await mkTicket("A sub-department only", A.id, { subDepartmentId: subA.id, shareWithSubDepartment: true });
    const tOwnUnshared = await mkTicket("A own unshared", A.id, { requesterId: req.id });
    const tOwnShared = await mkTicket("A own shared", A.id, { requesterId: req.id, shareWithDepartment: true });
    const tAssigned = await mkTicket("A assigned unshared", A.id, { assignedAgentId: req.id });
    const tB = await mkTicket("B shared", B.id, { shareWithDepartment: true });
    const tC = await mkTicket("C shared", C.id, { shareWithDepartment: true });
    const tD = await mkTicket("D shared (inactive membership)", D.id, { shareWithDepartment: true });
    const tE = await mkTicket("E shared (inactive department)", E.id, { shareWithDepartment: true });
    const tLegacy = await mkTicket("legacy shared", null, { shareWithDepartment: true, statusId: sA.open });

    const sharedA = [tOpen, tProgress, tClosed, tCancelled, tCustom, tMerged, tOwnShared].map((t) => t.id);
    const listFor = async (userId: string, role: Role, departmentId?: string | null) => {
      const where = await buildSharedTicketsWhere(userId, role, departmentId);
      const rows = await prisma.ticket.findMany({ where: { AND: [where, { title: { startsWith: T } }] }, select: { id: true } });
      return rows.map((r) => r.id).sort();
    };
    const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const names = async (list: string[]) => (await prisma.ticket.findMany({ where: { id: { in: list } }, select: { title: true } })).map((t) => t.title.replace(`${T} `, ""));

    console.log("\n=== S1/S2. REQUESTER-tier user: union of eligible departments, all statuses ===\n");
    const reqDepts = await getSharedTicketDepartmentIds(req.id, Role.USER);
    check("S1. eligible departments = A + B (not D: inactive membership; not E: inactive department; not C: no membership)", same(reqDepts, [A.id, B.id]), reqDepts);
    const reqList = await listFor(req.id, Role.USER);
    check("S1. list = every department-shared ticket of A and B", same(reqList, [...sharedA, tB.id]), await names(reqList));
    for (const [t, label] of [[tOpen, "Open"], [tProgress, "In Progress"], [tClosed, "Closed"], [tCancelled, "Cancelled"], [tCustom, "custom status"], [tMerged, "merged child"]] as const) {
      check(`S1. includes a shared ${label} ticket`, reqList.includes(t.id));
    }
    check("S1. includes the user's own ticket because it is explicitly shared", reqList.includes(tOwnShared.id));
    for (const [t, label] of [
      [tUnshared, "an unshared ticket of the same department"],
      [tSubOnly, "a ticket shared only with the user's Sub-Department"],
      [tOwnUnshared, "the user's own ticket when not shared"],
      [tAssigned, "a ticket assigned to the user when not shared"],
      [tC, "a shared ticket of a department the user is not a member of"],
      [tD, "a shared ticket of a department whose membership is inactive"],
      [tE, "a shared ticket of an inactive department"],
      [tLegacy, "a legacy ticket with no department"],
    ] as const) {
      check(`S2. excludes ${label}`, !reqList.includes(t.id));
    }

    console.log("\n=== S3. Every listed ticket opens (canViewTicket) ===\n");
    const full = await prisma.ticket.findMany({ where: { id: { in: [...reqList] } } });
    const opens = await Promise.all(full.map((t) => canViewTicket(req.id, Role.USER, t)));
    check("S3. requester can open every ticket in their Shared Tickets list", opens.every(Boolean), opens);
    check("S3. ...while unshared / other-department tickets stay unopenable for them",
      !(await canViewTicket(req.id, Role.USER, tUnshared)) && !(await canViewTicket(req.id, Role.USER, tC)));

    console.log("\n=== S4. Custom roles and missing memberships ===\n");
    check("S4. custom DEPARTMENT role with ticket.view only -> A's shared tickets", same(await listFor(custom.id, Role.USER), sharedA));
    const customRows = await prisma.ticket.findMany({ where: { id: { in: sharedA } } });
    check("S4. ...and the custom-role user can open each of them", (await Promise.all(customRows.map((t) => canViewTicket(custom.id, Role.USER, t)))).every(Boolean));
    check("S4. custom role without ticket.view -> nothing", (await listFor(noView.id, Role.USER)).length === 0);
    check("S4. user with no department membership -> nothing", (await listFor(noMember.id, Role.USER)).length === 0);

    console.log("\n=== S5. Full-view agent, Admin, Director ===\n");
    check("S5. full-view agent (ticket.view.all in A): only SHARED tickets of A, not the unshared ones they can otherwise see",
      same(await listFor(agent.id, Role.USER), sharedA) && (await canViewTicket(agent.id, Role.USER, tUnshared)));
    check("S5. Admin is scoped to own memberships (A only — not B or C)", same(await listFor(admin.id, Role.ADMIN), sharedA));
    check("S5. Director with no memberships -> nothing in Shared Tickets", (await listFor(director.id, Role.DIRECTOR)).length === 0);

    console.log("\n=== S6. Explicit department narrows only ===\n");
    check("S6. ?departmentId=B -> only B's shared ticket", same(await listFor(req.id, Role.USER, B.id), [tB.id]));
    check("S6. ?departmentId=C (not a member) -> empty, never C's tickets", (await listFor(req.id, Role.USER, C.id)).length === 0);
    check("S6. ?departmentId=D (inactive membership) -> empty", (await listFor(req.id, Role.USER, D.id)).length === 0);
    check("S6. ?departmentId=<unknown id> -> empty", (await listFor(req.id, Role.USER, "not-a-real-department-id")).length === 0);
    check("S6. Admin ?departmentId=C -> empty (narrowing never widens to All-Tickets scope)", (await listFor(admin.id, Role.ADMIN, C.id)).length === 0);

    console.log("\n=== S7. Changes are respected on the next evaluation ===\n");
    await prisma.ticket.update({ where: { id: tOpen.id }, data: { shareWithDepartment: false } });
    check("S7. unsharing removes the ticket", !(await listFor(req.id, Role.USER)).includes(tOpen.id));
    await prisma.ticket.update({ where: { id: tOpen.id }, data: { shareWithDepartment: true } });
    check("S7. sharing again brings it back", (await listFor(req.id, Role.USER)).includes(tOpen.id));
    await prisma.ticket.update({ where: { id: tProgress.id }, data: { departmentId: C.id, statusId: statuses[C.id].progress } });
    check("S7. moving a shared ticket to a department the user is not in removes it", !(await listFor(req.id, Role.USER)).includes(tProgress.id));
    await prisma.ticket.update({ where: { id: tProgress.id }, data: { departmentId: A.id, statusId: sA.progress } });
    await membershipFixture.update({ where: { id: reqB.id }, data: { isActive: false } });
    const afterDeact = await listFor(req.id, Role.USER);
    check("S7. deactivating the B membership removes B's shared ticket, A's remain", !afterDeact.includes(tB.id) && sharedA.every((id) => afterDeact.includes(id)));
    await membershipFixture.update({ where: { id: reqB.id }, data: { isActive: true } });
    check("S7. reactivating restores it", (await listFor(req.id, Role.USER)).includes(tB.id));

    console.log("\n=== N. Sidebar entry + page gate (same effective ticket.view flag) ===\n");
    const flags = async (u: { id: string; customRoleId?: string | null }, role: Role = Role.USER) => {
      const fresh = await prisma.user.findUniqueOrThrow({ where: { id: u.id }, select: { customRoleId: true } });
      return getNavVisibilityFlags(u.id, role, fresh.customRoleId);
    };
    const fReq = await flags(req);
    check("N1. REQUESTER-tier user: Shared Tickets shown (canViewTickets)", fReq.canViewTickets === true);
    const fDept = await flags(deptViewOnly);
    check("N2. global role without ticket.view + custom DEPARTMENT role with ticket.view: shown", fDept.canViewTickets === true);
    check("N2. ...and their Shared Tickets scope is that department", same(await listFor(deptViewOnly.id, Role.USER), sharedA));
    const fCreate = await flags(createOnly);
    check("N3. create-only user (no ticket.view anywhere): Shared Tickets hidden, Create Ticket still available",
      fCreate.canViewTickets === false && fCreate.canCreateTickets === true, { canViewTickets: fCreate.canViewTickets, canCreateTickets: fCreate.canCreateTickets });
    check("N3. ...and the create-only user's scope is empty anyway", (await listFor(createOnly.id, Role.USER)).length === 0);
    check("N4. Administrator / Director: shown", (await flags(admin, Role.ADMIN)).canViewTickets && (await flags(director, Role.DIRECTOR)).canViewTickets);
    const sidebarSrc = read("components/layout/sidebar.tsx");
    const pageSrc = read("app/(main)/tickets/shared/page.tsx");
    check("N5. sidebar entry and page gate use the SAME flag (navFlags.canViewTickets from getNavVisibilityFlags)",
      /\{ label: "Shared Tickets", href: "\/tickets\/shared", visible: navFlags\.canViewTickets \}/.test(sidebarSrc) &&
      pageSrc.includes("getNavVisibilityFlags(userId, role, customRoleId)") && pageSrc.includes("const canView = navFlags.canViewTickets;"));

    console.log("\n=== S8. Page wiring ===\n");
    const page = read("app/(main)/tickets/shared/page.tsx");
    check("S8. page scope comes only from buildSharedTicketsWhere / getSharedTicketDepartmentIds", page.includes("buildSharedTicketsWhere(userId, role, params.departmentId)") && page.includes("getSharedTicketDepartmentIds(userId, role)"));
    check("S8. page never reads the header's active workspace", !/resolveActiveWorkspace|getEffectiveDepartment|activeDepartment/i.test(page));
    check("S8. page applies no status exclusion and needs no ticket.closed.view / ticket.view.all", !/isClosed|ticket\.closed\.view|ticket\.view\.all/.test(page));
    check("S8. title, subtitle, empty states, Requester column, live refresh",
      page.includes(">Shared Tickets<") && page.includes("Tickets shared with your departments") &&
      page.includes("No tickets have been shared with your departments yet.") && page.includes("No shared tickets match your filters.") &&
      page.includes("showRequester") && page.includes("<TicketListLiveRefresh />"));
    const sidebar = read("components/layout/sidebar.tsx");
    const order = ["All Tickets", "Assigned to Me", "Created by Me", "Shared Tickets", "Create Ticket", "Pending Tickets", "Rejected Tickets", "Open Tickets", "Closed Tickets"].map((l) => sidebar.indexOf(`label: "${l}"`));
    check("S8. sidebar order: Created by Me < Shared Tickets < Create Ticket (all items present in order)", order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), order);
    check("S8. Shared Tickets introduces no new permission key (gated by the existing ticket.view flag only)",
      !/ticket\.shared|shared\.view/.test(sidebar + read("app/(main)/tickets/shared/page.tsx")));

    console.log("\n=== H. Hidden 'Share with my sub-department' checkbox ===\n");
    check("H1. SHOW_SUBDEPARTMENT_SHARE_CHECKBOX is false", SHOW_SUBDEPARTMENT_SHARE_CHECKBOX === false);
    const render = (p: { canShareDepartment: boolean; canShareSubDepartment: boolean; hasSubDepartment: boolean; sub: boolean }) =>
      renderToStaticMarkup(React.createElement(TicketShareToggles, {
        ticketId: "t", initialShareWithDepartment: false, initialShareWithSubDepartment: p.sub,
        hasSubDepartment: p.hasSubDepartment, canShareDepartment: p.canShareDepartment, canShareSubDepartment: p.canShareSubDepartment,
      }));
    let noSubAnywhere = true;
    for (const canDept of [true, false]) for (const canSub of [true, false]) for (const hasSub of [true, false]) for (const sub of [true, false]) {
      const html = render({ canShareDepartment: canDept, canShareSubDepartment: canSub, hasSubDepartment: hasSub, sub });
      if (/sub-department|subdepartment/i.test(html)) noSubAnywhere = false;
    }
    check("H2. no prop combination renders the sub-department checkbox, label or helper text", noSubAnywhere);
    const both = render({ canShareDepartment: true, canShareSubDepartment: true, hasSubDepartment: true, sub: true });
    check("H2. 'Share with my department' still renders (single checkbox)", both.includes("Share with my department") && (both.match(/type="checkbox"/g) ?? []).length === 1);
    check("H2. only sub-department sharing permitted -> renders nothing (no empty container)", render({ canShareDepartment: false, canShareSubDepartment: true, hasSubDepartment: true, sub: true }) === "");
    const detail = read("components/tickets/ticket-detail-client.tsx");
    check("H3. Ticket Details: share section (and its separator) shown only for department sharing while hidden",
      detail.includes("(canShareDepartment || (SHOW_SUBDEPARTMENT_SHARE_CHECKBOX && canShareSubDepartment))"));
    const form = read("components/tickets/ticket-form.tsx");
    const formSub = form.indexOf("Share with my sub-department");
    check("H3. Create Ticket: sub-department checkbox + helper wrapped in the same constant",
      formSub > 0 && form.lastIndexOf("{SHOW_SUBDEPARTMENT_SHARE_CHECKBOX && (", formSub) > form.lastIndexOf("Share with my department", formSub));
    const schema = read("prisma/schema.prisma");
    check("H4. schema still has Ticket.shareWithSubDepartment", /shareWithSubDepartment\s+Boolean\s+@default\(false\)/.test(schema));
    check("H4. permission ticket.share.subdepartment still exists", !!(await prisma.permission.findUnique({ where: { key: "ticket.share.subdepartment" } })));
    const route = read("app/api/tickets/[id]/route.ts");
    check("H4. PATCH API still validates + authorizes shareWithSubDepartment",
      route.includes('"ticket.share.subdepartment"') && route.includes("subdepartment_required_for_share"));
    check("H4. sub-department sharing still grants view to the sub-department member", await canViewTicket(req.id, Role.USER, tSubOnly));
    check("H4. ...and the flag value is untouched", (await prisma.ticket.findUniqueOrThrow({ where: { id: tSubOnly.id } })).shareWithSubDepartment === true);
  } finally {
    // Merged children first (the parent is onDelete: Restrict and a merge can't be undone).
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.warn("cleanup merged", e.message));
    await prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.warn("cleanup tickets", e.message));
    await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch((e) => console.warn("cleanup statuses", e.message));
    await prisma.subDepartmentMembership.deleteMany({ where: { subDepartmentId: { in: ids.subDepts } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.warn("cleanup memberships", e.message));
    await prisma.subDepartment.deleteMany({ where: { id: { in: ids.subDepts } } }).catch((e) => console.warn("cleanup subdepts", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const r of ids.roles) {
      await prisma.rolePermission.deleteMany({ where: { roleKey: r.key } }).catch(() => {});
      await prisma.customRole.delete({ where: { id: r.id } }).catch((e) => console.warn("cleanup role", e.message));
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.warn("cleanup depts", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error("crashed:", e); process.exit(1); });
