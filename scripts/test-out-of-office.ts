/**
 * Out of Office — integration test against the local database with its OWN
 * tagged fixtures (OOOT<run> Departments, users, Projects, Activities); no
 * existing data is touched. Route handlers are called directly with a
 * mocked session.
 *
 *   1. Create / edit / delete own entries; createdAt / updatedAt maintained.
 *   2. Single-day entries; inclusive ranges (a shared day overlaps, the next day does not).
 *   3. Invalid input and overlap validation (create and edit).
 *   4. Authorization: cross-user access denied; Administrator manages all;
 *      inactive actor / target; unauthenticated.
 *   5. Concurrent overlapping submissions → exactly one created.
 *   6. Resource Planning data: identical entries in Expected and Actual; rows
 *      for absent members without Activities; department scope;
 *      multi-department users; Activity filters and sub-department filter;
 *      notes privacy.
 *   7. Existing conflicts are left untouched by creating an absence.
 *   8. Resource Planning moves (Expected, Actual, reassignment): a new
 *      conflict (absence or employee) or more overlapping days → 409 naming
 *      employee + dates, no write; equal or reduced overlap and moving away
 *      allowed; the same write without the Resource Planning marker (edit
 *      form / Gantt) is not restricted.
 *   9. Durations and costs ignore absences.
 *  10. Auditability: createdById / updatedById from the session actor; creator
 *      preserved; on-behalf actions recorded; actor deletion keeps absences;
 *      owner deletion cascades.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-out-of-office.ts
 */
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const RUN = Date.now();
const T = `OOOT${RUN}`;
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { fixtureCreateProject, fixtureCreateActivity } = await import("./workspace-test-fixture");
  const { membershipFixture } = await import("./membership-test-fixture");
  const { getResourcePlanningData } = await import("@/lib/services/resource-planning-service");
  const { computeActivityFinancials } = await import("@/lib/services/project-financials-service");
  const { loadWorkingCalendar } = await import("@/lib/services/working-calendar-service");
  const { calculateWorkingDays } = await import("@/lib/date-only");
  const listRoute = await import("@/app/api/out-of-office/route");
  const itemRoute = await import("@/app/api/out-of-office/[id]/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");

  const req = (body: unknown, method: string, url = "http://localhost/api/out-of-office") =>
    new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = async (r: Response) => ({ status: r.status, body: (await r.json().catch(() => null)) as any });
  const as = (u: { id: string; role: any } | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: null } } : null; };
  const post = async (body: unknown) => res(await listRoute.POST(req(body, "POST")));
  const list = async (query = "") => res(await listRoute.GET(req(undefined, "GET", `http://localhost/api/out-of-office${query}`)));
  const patch = async (id: string, body: unknown) => res(await itemRoute.PATCH(req(body, "PATCH"), { params: Promise.resolve({ id }) }));
  const del = async (id: string) => { const r = await itemRoute.DELETE(req(undefined, "DELETE"), { params: Promise.resolve({ id }) }); return { status: r.status }; };
  const patchActivity = async (id: string, body: unknown) => res(await activityRoute.PATCH(req(body, "PATCH", `http://localhost/api/activities/${id}`), { params: Promise.resolve({ id }) }));
  const activityRow = (id: string) => prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { startDate: true, dueDate: true, expectedStartDate: true, expectedFinishDate: true, expectedDays: true, actualDays: true, taskSubTypeCost: true, status: true, updatedAt: true, ownerId: true, assignedUsers: { select: { id: true } } } });
  const snap = async (id: string) => JSON.stringify(await activityRow(id));

  const ids = { users: [] as string[], depts: [] as string[], types: [] as string[] };
  try {
    const mkUser = async (key: string, role: any = Role.USER, isActive = true) => {
      const u = await prisma.user.create({ data: { email: `ooot-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role, authProvider: AuthProvider.CREDENTIALS, isActive } });
      ids.users.push(u.id);
      return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const alice = await mkUser("alice");
    const bob = await mkUser("bob");
    const carol = await mkUser("carol");
    const dave = await mkUser("dave");
    const erin = await mkUser("erin");
    const gone = await mkUser("inactive", Role.USER, false);
    const D1 = await createDepartment({ name: `${T} D1`, slug: `ooot-d1-${RUN}` });
    const D2 = await createDepartment({ name: `${T} D2`, slug: `ooot-d2-${RUN}` });
    ids.depts.push(D1.id, D2.id);
    const member = (userId: string, departmentId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isActive: true } });
    for (const u of [alice, bob, carol, erin, gone]) await member(u.id, D1.id);
    await member(alice.id, D2.id); // multi-department
    await member(dave.id, D2.id); // D2 only
    const sub = await prisma.subDepartment.create({ data: { name: `${T} Sub`, departmentId: D1.id } });
    await prisma.subDepartmentMembership.create({ data: { userId: bob.id, subDepartmentId: sub.id, departmentId: D1.id, source: MembershipSource.MANUAL } });
    const type = await prisma.taskSubType.create({ data: { name: `${T} Dev`, cost: 100 } });
    ids.types.push(type.id);
    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, ownerId: admin.id, departmentId: D1.id, status: "IN_PROGRESS" } });
    const otherProject = await fixtureCreateProject(prisma, { data: { title: `${T} Other project`, ownerId: admin.id, departmentId: D1.id, status: "IN_PROGRESS" } });
    const mkActivity = async (title: string, assignee: string, start: string, end: string, projectId = project.id) =>
      (await fixtureCreateActivity(prisma, {
        data: {
          title: `${T} ${title}`, departmentId: D1.id, projectId, status: "IN_PROGRESS", ownerId: assignee, createdById: admin.id,
          startDate: D(start), dueDate: D(end), expectedStartDate: D(start), expectedFinishDate: D(end), expectedDays: 2,
          taskSubTypeId: type.id, taskSubTypeCost: "100.00",
          // Owner-based Resource Planning (owner-approved 2026-12-24): the Owner
          // is the resource; the same person is also a Related User here.
          assignedUsers: { connect: [{ id: assignee }] },
        },
      })).id;

    console.log("\n=== 1. Create / edit / delete own entries ===\n");
    as(alice);
    const c1 = await post({ startDate: "2027-01-04", endDate: "2027-01-06", notes: "Ski trip" });
    check("1a. POST own entry → 201, owner = caller, inclusive dates echoed", c1.status === 201 && c1.body.userId === alice.id && c1.body.startDate === "2027-01-04" && c1.body.endDate === "2027-01-06" && c1.body.notes === "Ski trip", JSON.stringify(c1.body));
    const created = await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: c1.body.id } });
    check("1b. createdAt and updatedAt set automatically", !!created.createdAt && !!created.updatedAt);
    const l1 = await list();
    check("1c. GET lists the caller's entry", l1.status === 200 && l1.body.length === 1 && l1.body[0].id === c1.body.id);
    await new Promise((r) => setTimeout(r, 20));
    const e1 = await patch(c1.body.id, { startDate: "2027-01-05", endDate: "2027-01-07", notes: "" });
    const edited = await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: c1.body.id } });
    check("1d. PATCH own entry → 200; dates moved, empty notes cleared, updatedAt advanced", e1.status === 200 && e1.body.startDate === "2027-01-05" && e1.body.endDate === "2027-01-07" && edited.notes === null && edited.updatedAt > created.updatedAt, JSON.stringify(e1.body));
    const d1 = await del(c1.body.id);
    check("1e. DELETE own entry → 204; gone", d1.status === 204 && (await prisma.outOfOfficeEntry.count({ where: { id: c1.body.id } })) === 0);

    console.log("\n=== 2. Single-day and inclusive ranges ===\n");
    const single = await post({ startDate: "2027-01-11", endDate: "2027-01-11" });
    check("2a. Single-day entry (start = end) → 201", single.status === 201 && single.body.startDate === "2027-01-11" && single.body.endDate === "2027-01-11");
    const sameDay = await post({ startDate: "2027-01-11", endDate: "2027-01-11" });
    check("2b. Same single day again → 409 overlap", sameDay.status === 409 && sameDay.body.code === "out_of_office_overlap", JSON.stringify(sameDay.body));
    const range = await post({ startDate: "2027-01-12", endDate: "2027-01-14" });
    check("2c. Range starting the NEXT day (adjacent) → 201", range.status === 201);
    const shared = await post({ startDate: "2027-01-14", endDate: "2027-01-15" });
    check("2d. Range sharing the last day (inclusive end) → 409", shared.status === 409 && /11\/01\/2027|12\/01\/2027/.test(shared.body.error), JSON.stringify(shared.body));

    console.log("\n=== 3. Invalid input and overlap validation ===\n");
    const reversed = await post({ startDate: "2027-01-20", endDate: "2027-01-19" });
    check("3a. End before Start → 422 on endDate", reversed.status === 422 && !!reversed.body.fieldErrors?.endDate, JSON.stringify(reversed.body));
    const bad = await post({ startDate: "2027-02-30", endDate: "2027-03-01" });
    check("3b. Impossible calendar date → 422", bad.status === 422 && !!bad.body.fieldErrors?.startDate);
    const missing = await post({ endDate: "2027-03-01" });
    check("3c. Missing Start Date → 422", missing.status === 422 && !!missing.body.fieldErrors?.startDate);
    const enclosing = await post({ startDate: "2027-01-01", endDate: "2027-01-31" });
    check("3d. Range enclosing existing entries → 409", enclosing.status === 409);
    const editInto = await patch(range.body.id, { startDate: "2027-01-10", endDate: "2027-01-12" });
    check("3e. Edit into another entry → 409, entry unchanged", editInto.status === 409 && (await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: range.body.id } })).startDate.toISOString().startsWith("2027-01-12"));
    const editSelf = await patch(range.body.id, { startDate: "2027-01-12", endDate: "2027-01-16" });
    check("3f. Edit overlapping only its own old range → 200 (self excluded)", editSelf.status === 200 && editSelf.body.endDate === "2027-01-16");
    let dbCheck = "no error";
    try { await prisma.outOfOfficeEntry.create({ data: { userId: alice.id, startDate: D("2027-06-02"), endDate: D("2027-06-01") } }); } catch (e) { dbCheck = (e as Error).message.includes("OutOfOfficeEntry_date_range_check") ? "check" : (e as Error).message.slice(0, 80); }
    check("3g. DB CHECK constraint rejects End < Start even bypassing the API", dbCheck === "check", dbCheck);

    console.log("\n=== 4. Authorization ===\n");
    as(bob);
    check("4a. Other user PATCH → 404 (no existence leak), entry unchanged", (await patch(range.body.id, { startDate: "2027-02-01", endDate: "2027-02-02" })).status === 404 && (await prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id: range.body.id } })).startDate.toISOString().startsWith("2027-01-12"));
    check("4b. Other user DELETE → 404, entry kept", (await del(range.body.id)).status === 404 && (await prisma.outOfOfficeEntry.count({ where: { id: range.body.id } })) === 1);
    check("4c. Create FOR another user → 403", (await post({ userId: alice.id, startDate: "2027-02-01", endDate: "2027-02-01" })).status === 403);
    check("4d. List another user's / all entries → 403", (await list(`?userId=${alice.id}`)).status === 403 && (await list("?scope=all")).status === 403);
    check("4e. Own list does not include others' entries", (await list()).body.length === 0);
    as(admin);
    const all = await list("?scope=all");
    const aliceRows = all.body.filter((e: any) => e.userId === alice.id);
    check("4f. Administrator lists all users' entries (with notes access)", all.status === 200 && aliceRows.length === 2 && aliceRows.every((e: any) => e.canManage));
    const adminEdit = await patch(range.body.id, { startDate: "2027-01-12", endDate: "2027-01-15", notes: "Edited by admin" });
    check("4g. Administrator edits another user's entry → 200", adminEdit.status === 200 && adminEdit.body.endDate === "2027-01-15");
    const adminCreate = await post({ userId: bob.id, startDate: "2027-01-18", endDate: "2027-01-19" });
    check("4h. Administrator creates for another user → 201 owned by that user", adminCreate.status === 201 && adminCreate.body.userId === bob.id);
    check("4i. Administrator deletes another user's entry → 204", (await del(adminCreate.body.id)).status === 204);
    check("4j. Entry for an INACTIVE user → 409", (await post({ userId: gone.id, startDate: "2027-01-18", endDate: "2027-01-19" })).status === 409);
    as(gone);
    check("4k. Inactive user cannot manage entries → 403", (await post({ startDate: "2027-01-18", endDate: "2027-01-19" })).status === 403);
    as(null);
    check("4l. Unauthenticated → 401", (await post({ startDate: "2027-01-18", endDate: "2027-01-19" })).status === 401 && (await list()).status === 401);

    console.log("\n=== 5. Concurrent overlapping submissions ===\n");
    as(erin);
    // Every range contains 2027-02-03, so the five are PAIRWISE overlapping:
    // whichever request takes the per-user lock first, all others must 409.
    // (The previous set had four mutually disjoint ranges, so when a narrow
    // one won the race the service correctly accepted all four — a flaky
    // fixture, not a service defect.)
    const burst = await Promise.all(
      [["2027-02-01", "2027-02-05"], ["2027-02-03", "2027-02-04"], ["2027-02-03", "2027-02-08"], ["2027-01-30", "2027-02-03"], ["2027-02-03", "2027-02-03"]].map(([s, e]) => post({ startDate: s, endDate: e }))
    );
    const statuses = burst.map((b) => b.status).sort().join(",");
    check("5a. Five concurrent mutually-overlapping POSTs → exactly one 201, four 409", statuses === "201,409,409,409,409", statuses);
    check("5b. Exactly one row persisted", (await prisma.outOfOfficeEntry.count({ where: { userId: erin.id } })) === 1);
    as(admin);
    const mixed = await Promise.all([post({ userId: erin.id, startDate: "2027-02-20", endDate: "2027-02-21" }), (as(erin), post({ startDate: "2027-02-21", endDate: "2027-02-22" }))]);
    check("5c. Concurrent Administrator + self overlapping → one 201, one 409", mixed.map((m) => m.status).sort().join(",") === "201,409");
    await prisma.outOfOfficeEntry.deleteMany({ where: { userId: erin.id } });

    // ── Resource Planning week: Mon 2027-03-08 … Sun 2027-03-14 ──
    const rangeStart = D("2027-03-08");
    const rangeEnd = D("2027-03-14");
    const actX = await mkActivity("X conflicting", bob.id, "2027-03-08", "2027-03-09"); // 1 day inside bob's 09–10 absence
    const actW = await mkActivity("W two-day conflict", bob.id, "2027-03-09", "2027-03-10"); // 2 days inside it
    const actV = await mkActivity("V actual three-day", bob.id, "2027-03-07", "2027-03-09"); // 1 day inside it
    const actY = await mkActivity("Y reassign", bob.id, "2027-03-12", "2027-03-12");
    const actZ = await mkActivity("Z actual", bob.id, "2027-03-12", "2027-03-12", otherProject.id);
    const before7 = await snap(actX);

    as(admin);
    const bobOoo = await post({ userId: bob.id, startDate: "2027-03-09", endDate: "2027-03-10", notes: "Doctor" });
    const aliceOoo = await post({ userId: alice.id, startDate: "2027-03-11", endDate: "2027-03-12", notes: "Private alice note" });
    const carolOoo = await post({ userId: carol.id, startDate: "2027-03-14", endDate: "2027-03-20" });
    const daveOoo = await post({ userId: dave.id, startDate: "2027-03-08", endDate: "2027-03-08" });
    await post({ userId: erin.id, startDate: "2027-04-01", endDate: "2027-04-02" }); // outside the window
    check("6·setup. Absences created", [bobOoo, aliceOoo, carolOoo, daveOoo].every((r) => r.status === 201));

    console.log("\n=== 6. Resource Planning data ===\n");
    const adminViewer: { userId: string; role: (typeof Role)[keyof typeof Role]; customRoleId: string | null } = { userId: admin.id, role: Role.ADMIN, customRoleId: null };
    const rp = async (viewer: typeof adminViewer, f: Record<string, unknown>) => {
      const r = await getResourcePlanningData(viewer, { departmentId: D1.id, rangeStart, rangeEnd, ...f } as any);
      if (r.denied) throw new Error("denied");
      return r;
    };
    const exp = await rp(adminViewer, { timelineMode: "expected" });
    const act = await rp(adminViewer, { timelineMode: "actual" });
    const shape = (r: typeof exp) => JSON.stringify(r.outOfOffice.map((e) => [e.userId, e.startDate, e.endDate]));
    check("6a. Expected and Actual return IDENTICAL absences", shape(exp) === shape(act) && exp.outOfOffice.length === 3, shape(exp));
    const rowIds = new Set(exp.resources.map((r) => r.id));
    const carolRow = exp.resources.find((r) => r.id === carol.id);
    check("6b. Member with an absence but no Activities gets a row (flagged Out of Office only)", !!carolRow && carolRow.isOutOfOfficeOnly === true && carolRow.isParticipant === false);
    check("6c. Absence clipped to the window: carol's 14–20 Mar entry included (overlaps Sunday)", exp.outOfOffice.some((e) => e.userId === carol.id && e.startDate === "2027-03-14"));
    check("6d. Non-member (dave, D2 only) not shown on D1 — no row, no absence", !rowIds.has(dave.id) && !exp.outOfOffice.some((e) => e.userId === dave.id));
    check("6e. Inactive member never added; entry outside the window not returned", !rowIds.has(gone.id) && !exp.outOfOffice.some((e) => e.userId === erin.id));
    const d2 = await getResourcePlanningData(adminViewer, { departmentId: D2.id, rangeStart, rangeEnd, timelineMode: "expected" } as any);
    const d2ok = !d2.denied && d2.outOfOffice.some((e) => e.userId === alice.id) && d2.outOfOffice.some((e) => e.userId === dave.id) && d2.resources.some((r) => r.id === alice.id);
    check("6f. Multi-department user (alice) is absent on BOTH D1 and D2 boards; dave on D2", d2ok && exp.outOfOffice.some((e) => e.userId === alice.id));
    const filtered = await rp(adminViewer, { timelineMode: "expected", projectId: otherProject.id, status: "IN_PROGRESS", priority: "MEDIUM" });
    check("6g. Activity filters (project / status / priority) do not hide absences or absent rows", shape(filtered) === shape(exp) && filtered.resources.some((r) => r.id === carol.id) && filtered.resources.some((r) => r.id === alice.id));
    const subOnly = await rp(adminViewer, { timelineMode: "expected", subDepartmentId: sub.id });
    check("6h. Sub-department filter still narrows rows (only bob) and their absences", subOnly.resources.map((r) => r.id).join() === bob.id && subOnly.outOfOffice.every((e) => e.userId === bob.id));
    const eligible = await rp(adminViewer, { timelineMode: "expected", includeEligible: true });
    check("6i. 'Show eligible users' still works alongside absences", eligible.resources.length >= exp.resources.length && eligible.resources.some((r) => r.id === erin.id));
    check("6j. Administrator sees notes", exp.outOfOffice.find((e) => e.userId === alice.id)?.notes === "Private alice note");
    const asBob = await rp({ userId: bob.id, role: Role.USER, customRoleId: null }, { timelineMode: "expected" });
    const asAlice = await rp({ userId: alice.id, role: Role.USER, customRoleId: null }, { timelineMode: "actual" });
    check("6k. Another viewer (bob) does NOT see alice's notes; sees his own", asBob.outOfOffice.find((e) => e.userId === alice.id)?.notes === null && asBob.outOfOffice.find((e) => e.userId === bob.id)?.notes === "Doctor");
    check("6l. The owner (alice) sees her own notes", asAlice.outOfOffice.find((e) => e.userId === alice.id)?.notes === "Private alice note");

    console.log("\n=== 7. Existing conflicts are not modified ===\n");
    check("7a. Creating an overlapping absence leaves the Activity row byte-identical", (await snap(actX)) === before7);
    check("7b. The conflicting Activity is still placed on the board in both modes", exp.events.some((e) => e.id === actX) && act.events.some((e) => e.id === actX));

    console.log("\n=== 8. Resource Planning moves (Expected, Actual, reassignment) ===\n");
    as(admin);
    const rpMove = (id: string, mode: "expected" | "actual", from: string, to: string, extra: Record<string, unknown> = {}) =>
      patchActivity(id, { ...(mode === "expected" ? { expectedStartDate: from, expectedFinishDate: to } : { startDate: from, dueDate: to }), resourcePlanningMode: mode, ...extra });
    let pre = await snap(actX);
    const grow = await rpMove(actX, "expected", "2027-03-09", "2027-03-10");
    check("8a. Same absence, overlap 1 → 2 days (increase) → 409 explaining the growth; nothing written", grow.status === 409 && grow.body.code === "out_of_office_conflict" && grow.body.error.includes(`${T} bob`) && grow.body.error.includes("09/03/2027 – 10/03/2027") && grow.body.error.includes("grow from 1 day to 2 days") && (await snap(actX)) === pre, JSON.stringify(grow.body));
    const same = await rpMove(actX, "expected", "2027-03-10", "2027-03-11");
    check("8b. Same employee + same absence, overlap 1 → 1 day (unchanged severity) → 200", same.status === 200, JSON.stringify(same.body));
    const reduce = await rpMove(actW, "expected", "2027-03-10", "2027-03-11");
    check("8c. Overlap 2 → 1 day (reduction) → 200", reduce.status === 200, JSON.stringify(reduce.body));
    const away = await rpMove(actX, "expected", "2027-03-11", "2027-03-12");
    check("8d. Overlap 1 → 0 (moved away / removed) → 200", away.status === 200, JSON.stringify(away.body));
    pre = await snap(actX);
    const onto = await rpMove(actX, "expected", "2027-03-10", "2027-03-11");
    check("8e. No overlap → overlap (new conflict) → 409 naming employee + dates; nothing written", onto.status === 409 && onto.body.error.includes(`${T} bob`) && onto.body.error.includes("09/03/2027 – 10/03/2027") && !onto.body.error.includes("grow") && (await snap(actX)) === pre, JSON.stringify(onto.body));
    pre = await snap(actW);
    const sameDaysOtherPerson = await rpMove(actW, "expected", "2027-03-10", "2027-03-11", { ownerId: alice.id });
    check("8f. Reassignment keeping the SAME overlap size (1 day) but to another absent employee → 409 (new affected employee); nothing written", sameDaysOtherPerson.status === 409 && sameDaysOtherPerson.body.error.includes(`${T} alice`) && sameDaysOtherPerson.body.error.includes("11/03/2027 – 12/03/2027") && (await snap(actW)) === pre, JSON.stringify(sameDaysOtherPerson.body));
    pre = await snap(actY);
    const toAlice = await rpMove(actY, "expected", "2027-03-12", "2027-03-12", { ownerId: alice.id });
    check("8g. Reassignment (same dates) from an available slot to an absent employee → 409; still bob", toAlice.status === 409 && (await snap(actY)) === pre, JSON.stringify(toAlice.body));
    const toErin = await rpMove(actY, "expected", "2027-03-12", "2027-03-12", { ownerId: erin.id });
    const yAfter = await activityRow(actY);
    check("8h. Owner reassignment to an available employee → 200; Owner = erin, Related Users unchanged (bob)", toErin.status === 200 && yAfter.ownerId === erin.id && yAfter.assignedUsers.map((u) => u.id).join() === bob.id, JSON.stringify(toErin.body));
    // actY: Owner erin (available), Related User bob (absent 9–10 Mar). Moving
    // it onto bob's absence is judged on the OWNER only → allowed.
    const ontoRelatedAbsence = await rpMove(actY, "expected", "2027-03-09", "2027-03-10");
    check("8h2. An unavailable Related User (bob) does NOT block an Owner-based Resource Planning move → 200", ontoRelatedAbsence.status === 200, JSON.stringify(ontoRelatedAbsence.body));
    const backY = await rpMove(actY, "expected", "2027-03-12", "2027-03-12");
    check("8h3. (restore actY to 12 Mar) → 200", backY.status === 200, JSON.stringify(backY.body));
    const wAway = await rpMove(actW, "expected", "2027-03-10", "2027-03-11", { ownerId: erin.id });
    check("8i. Reassignment that REMOVES the conflict (bob → available erin, same dates) → 200", wAway.status === 200, JSON.stringify(wAway.body));
    pre = await snap(actV);
    const actualGrow = await rpMove(actV, "actual", "2027-03-08", "2027-03-10");
    check("8j. Actual mode: overlap 1 → 2 days → 409; nothing written", actualGrow.status === 409 && actualGrow.body.error.includes("grow from 1 day to 2 days") && (await snap(actV)) === pre, JSON.stringify(actualGrow.body));
    const actualAway = await rpMove(actV, "actual", "2027-03-06", "2027-03-08");
    check("8k. Actual mode: overlap 1 → 0 → 200", actualAway.status === 200, JSON.stringify(actualAway.body));
    const beforeZ = await snap(actZ);
    const actualOnto = await rpMove(actZ, "actual", "2027-03-10", "2027-03-10");
    check("8l. Actual mode: new conflict → 409, nothing written", actualOnto.status === 409 && (await snap(actZ)) === beforeZ, JSON.stringify(actualOnto.body));
    const formEdit = await patchActivity(actZ, { startDate: "2027-03-10", dueDate: "2027-03-10" });
    check("8m. Same change WITHOUT the Resource Planning marker (edit form / Gantt) → 200: no global restriction", formEdit.status === 200, JSON.stringify(formEdit.body));
    const expectedOnlyIgnoresActual = await rpMove(actZ, "expected", "2027-03-13", "2027-03-13");
    check("8n. Expected-mode move is judged on Expected dates only (the Actual overlap from 8m is not counted) → 200", expectedOnlyIgnoresActual.status === 200, JSON.stringify(expectedOnlyIgnoresActual.body));

    console.log("\n=== 9. Durations and costs ignore absences ===\n");
    const calendar = await loadWorkingCalendar();
    const x = await activityRow(actX);
    check("9a. Expected Days after a Resource Planning move = plain working days (absence days NOT subtracted)", x.expectedDays === calculateWorkingDays(x.expectedStartDate!, x.expectedFinishDate!, calendar), `${x.expectedDays}`);
    check("9b. Cost snapshot untouched by absences and moves (100.00)", x.taskSubTypeCost?.toFixed(2) === "100.00" && (await activityRow(actY)).taskSubTypeCost?.toFixed(2) === "100.00");
    const fin = computeActivityFinancials({ taskSubTypeCost: x.taskSubTypeCost, expectedDays: x.expectedDays, actualDays: x.actualDays, status: x.status });
    check("9c. Estimated cost = snapshot × Expected Days (no absence adjustment)", fin.estimatedCost.toFixed(2) === (100 * (x.expectedDays ?? 0)).toFixed(2), fin.estimatedCost.toString());
    const actCount = await prisma.projectActivity.count({ where: { title: { startsWith: T } } });
    check("9d. No Activity/Ticket was created for any absence", actCount === 5 && (await prisma.ticket.count({ where: { title: { contains: "Out of Office" }, createdAt: { gte: new Date(RUN) } } })) === 0, String(actCount));

    console.log("\n=== 10. Auditability (createdById / updatedById) ===\n");
    const actors = (id: string) => prisma.outOfOfficeEntry.findUniqueOrThrow({ where: { id }, select: { userId: true, createdById: true, updatedById: true } });
    as(alice);
    const own = await post({ startDate: "2027-05-03", endDate: "2027-05-04", createdById: admin.id, updatedById: admin.id });
    let a10 = await actors(own.body.id);
    check("10a. Own entry: createdById = updatedById = the actor; spoofed actor ids in the body are ignored", own.status === 201 && a10.createdById === alice.id && a10.updatedById === alice.id, JSON.stringify(a10));
    as(admin);
    await patch(own.body.id, { startDate: "2027-05-03", endDate: "2027-05-05", notes: "extended by admin" });
    a10 = await actors(own.body.id);
    check("10b. Administrator edits it: original creator preserved, updatedById = Administrator", a10.createdById === alice.id && a10.updatedById === admin.id && a10.userId === alice.id, JSON.stringify(a10));
    const adminList = (await list("?scope=all")).body.find((e: any) => e.id === own.body.id);
    check("10c. Administrator sees the actor names", adminList?.createdByName === `${T} alice` && adminList?.updatedByName === `${T} admin`, JSON.stringify(adminList));
    const forBob = await post({ userId: bob.id, startDate: "2027-05-10", endDate: "2027-05-10" });
    a10 = await actors(forBob.body.id);
    check("10d. Administrator creates on behalf of bob: owner bob, createdById = updatedById = Administrator", a10.userId === bob.id && a10.createdById === admin.id && a10.updatedById === admin.id, JSON.stringify(a10));
    as(bob);
    await patch(forBob.body.id, { startDate: "2027-05-10", endDate: "2027-05-11" });
    a10 = await actors(forBob.body.id);
    check("10e. Owner edits the Administrator-created entry: createdById stays the Administrator, updatedById = owner", a10.createdById === admin.id && a10.updatedById === bob.id, JSON.stringify(a10));
    const bobView = await getResourcePlanningData({ userId: bob.id, role: Role.USER, customRoleId: null }, { departmentId: D1.id, rangeStart: D("2027-05-03"), rangeEnd: D("2027-05-09"), timelineMode: "expected" } as any);
    const aliceSeenByBob = !bobView.denied ? bobView.outOfOffice.find((e) => e.userId === alice.id) : undefined;
    check("10f. Actor identities are private like notes (another member sees none)", !!aliceSeenByBob && aliceSeenByBob.createdById === null && aliceSeenByBob.updatedByName === null, JSON.stringify(aliceSeenByBob));
    const admin2 = await mkUser("admin2", Role.ADMIN);
    as(admin2);
    const byAdmin2 = await post({ userId: erin.id, startDate: "2027-05-17", endDate: "2027-05-18" });
    await prisma.user.delete({ where: { id: admin2.id } });
    const survived = await prisma.outOfOfficeEntry.findUnique({ where: { id: byAdmin2.body.id }, select: { userId: true, createdById: true, updatedById: true } });
    check("10g. Deleting the audit actor keeps the other user's absence (actors set to null)", byAdmin2.status === 201 && !!survived && survived.userId === erin.id && survived.createdById === null && survived.updatedById === null, JSON.stringify(survived));
    const temp = await mkUser("temp-owner");
    as(admin);
    const tempEntry = await post({ userId: temp.id, startDate: "2027-05-24", endDate: "2027-05-24" });
    await prisma.user.delete({ where: { id: temp.id } });
    check("10h. Deleting the absence OWNER cascades their entries", tempEntry.status === 201 && (await prisma.outOfOfficeEntry.count({ where: { id: tempEntry.body.id } })) === 0);
  } finally {
    await prisma.outOfOfficeEntry.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.error("cleanup ooo", e.message));
    const entityIds = [...(await prisma.projectActivity.findMany({ where: { title: { startsWith: T } }, select: { id: true } })), ...(await prisma.project.findMany({ where: { title: { startsWith: T } }, select: { id: true } }))].map((r) => r.id);
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: entityIds } } }).catch(() => {});
    await prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.error("cleanup activities", e.message));
    await prisma.project.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.error("cleanup projects", e.message));
    await prisma.taskSubType.deleteMany({ where: { id: { in: ids.types } } }).catch((e) => console.error("cleanup types", e.message));
    await prisma.subDepartmentMembership.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment", "departmentMembership"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup dept", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.projectActivity.count({ where: { title: { startsWith: T } } })) + (await prisma.outOfOfficeEntry.count({ where: { userId: { in: ids.users } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
