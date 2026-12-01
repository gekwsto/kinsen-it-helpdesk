/**
 * Project Gantt filters + layout bounds — lib/services/project-gantt-filter-service.ts
 * and lib/gantt-layout.ts, against real Prisma data (scripts/gantt-layout-fixture.ts).
 *
 *  A. Param parsing: unknown enum values / "all" / blanks are dropped.
 *  B. Scope (ADMIN): explicit department, "all", workspace default.
 *  C. Scope (member of a1 + a2): other Company's department denied, no
 *     workspace -> gate; "All Departments" = union of authorized departments
 *     for multi-department non-admins (single-department: not offered;
 *     mixed roles: only departments holding project.view), unchanged for
 *     ADMIN/DIRECTOR.
 *  D. Project-level filters: Company / Project / Project Status.
 *  E. Activity-level filters keep hierarchy: only matching Activities, only
 *     Projects that still contain one, combined filters AND together.
 *  F. Options are RBAC-scoped: departments/companies/projects/assignees
 *     never leak outside the member's departments; Activity Status options
 *     come from the department's configured, enabled statuses.
 *  G. Company narrowing of options (ADMIN, all departments).
 *  H. Left panel clamp (pure).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/test-project-gantt-filters.ts
 */
import { prisma } from "@/lib/prisma";
import { ActivityStatus, Role } from "@prisma/client";
import {
  resolveProjectGanttScope,
  parseProjectGanttFilters,
  buildProjectGanttWhere,
  getProjectGanttFilterOptions,
  GANTT_ALL_DEPARTMENTS,
} from "@/lib/services/project-gantt-filter-service";
import { getDepartmentActivityStatusRows } from "@/lib/services/activity-status-config";
import { clampLeftPanelWidth, leftPanelBounds, GANTT_LEFT_PANEL } from "@/lib/gantt-layout";
import { seedGanttFixture, cleanupGanttFixture, type GanttFixture } from "./gantt-layout-fixture";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

async function query(f: GanttFixture, scopeWhere: Record<string, unknown>, raw: Record<string, string>) {
  const { projectWhere, activityWhere } = buildProjectGanttWhere(scopeWhere, parseProjectGanttFilters(raw));
  const projects = await prisma.project.findMany({
    where: { AND: [projectWhere, { id: { in: Object.values(f.projects) } }] },
    select: { id: true, activities: { select: { id: true, status: true, assignedUsers: { select: { id: true } } }, ...(activityWhere ? { where: activityWhere } : {}) } },
  });
  return projects;
}

async function main() {
  const f = await seedGanttFixture();
  try {
    console.log("\n=== A. Param parsing ===\n");
    const p = parseProjectGanttFilters({ activityStatus: "NOPE", projectId: "all", companyId: "  ", assigneeId: f.assignees[0].id, projectStatusId: f.statusDefinitionIds[0] });
    check("A1. unknown Activity Status dropped; 'all' and blanks ignored; real ids kept", p.activityStatus === undefined && p.projectId === undefined && p.companyId === undefined && p.participantId === f.assignees[0].id && p.projectStatusId === f.statusDefinitionIds[0], p);
    check("A2. valid ActivityStatus kept", parseProjectGanttFilters({ activityStatus: "IN_PROGRESS" }).activityStatus === ActivityStatus.IN_PROGRESS);

    console.log("\n=== B. Scope — ADMIN ===\n");
    const ws = { departmentId: f.departments.a1, isAllSelected: false };
    const aAll = await resolveProjectGanttScope(f.admin.id, Role.ADMIN, GANTT_ALL_DEPARTMENTS, ws);
    check("B1. ADMIN ?departmentId=all -> multi-department view, 'All departments' selectable", aAll.kind === "ok" && aAll.effectiveDepartmentId === undefined && aAll.departmentSelection === GANTT_ALL_DEPARTMENTS && aAll.canSelectAllDepartments && aAll.isExplicitDepartment, aAll);
    const aB1 = await resolveProjectGanttScope(f.admin.id, Role.ADMIN, f.departments.b1, ws);
    check("B2. ADMIN explicit department -> that department", aB1.kind === "ok" && aB1.effectiveDepartmentId === f.departments.b1 && aB1.isExplicitDepartment);
    const aDef = await resolveProjectGanttScope(f.admin.id, Role.ADMIN, undefined, ws);
    check("B3. no param -> active workspace department (not explicit)", aDef.kind === "ok" && aDef.effectiveDepartmentId === f.departments.a1 && !aDef.isExplicitDepartment);
    const aWsAll = await resolveProjectGanttScope(f.admin.id, Role.ADMIN, undefined, { departmentId: null, isAllSelected: true });
    check("B4. 'All Workspaces' active -> multi-department default", aWsAll.kind === "ok" && aWsAll.effectiveDepartmentId === undefined && !aWsAll.isExplicitDepartment);

    console.log("\n=== C. Scope — member of a1 + a2 ===\n");
    const mB1 = await resolveProjectGanttScope(f.member.id, Role.USER, f.departments.b1, ws);
    check("C1. member: other Company's department -> denied", mB1.kind === "denied", mB1);
    const mA2 = await resolveProjectGanttScope(f.member.id, Role.USER, f.departments.a2, ws);
    check("C2. member: own second department -> allowed (one-off view, workspace untouched)", mA2.kind === "ok" && mA2.effectiveDepartmentId === f.departments.a2);
    const mAll = await resolveProjectGanttScope(f.member.id, Role.USER, GANTT_ALL_DEPARTMENTS, ws);
    check("C3. multi-department member: ?departmentId=all -> multi-department view, 'All Departments' selectable", mAll.kind === "ok" && mAll.effectiveDepartmentId === undefined && mAll.departmentSelection === GANTT_ALL_DEPARTMENTS && mAll.canSelectAllDepartments && mAll.isExplicitDepartment, mAll);
    const mGate = await resolveProjectGanttScope(f.member.id, Role.USER, undefined, { departmentId: null, isAllSelected: false });
    check("C4. member: no workspace and no explicit department -> gate", mGate.kind === "gate");
    if (mA2.kind !== "ok" || aAll.kind !== "ok" || mAll.kind !== "ok") throw new Error("scope setup failed");
    const memberA1 = (await resolveProjectGanttScope(f.member.id, Role.USER, f.departments.a1, ws)) as Extract<Awaited<ReturnType<typeof resolveProjectGanttScope>>, { kind: "ok" }>;
    const mRows = await query(f, memberA1.scopeWhere, {});
    check("C5. member a1 scope returns only a1 Projects", sameSet(mRows.map((r) => r.id), [f.projects.long, f.projects.wide]), mRows.map((r) => r.id));

    console.log("\n=== C+. 'All Departments' for non-admins = union of authorized departments ===\n");
    if (mAll.kind !== "ok") throw new Error("member all scope");
    const mAllRows = await query(f, mAll.scopeWhere, {});
    check("C6. member 'All' = a1 ∪ a2 Projects — never b1 (other Company)", sameSet(mAllRows.map((r) => r.id), [f.projects.long, f.projects.wide, f.projects.other]), mAllRows.map((r) => r.id));
    const memberA2 = await resolveProjectGanttScope(f.member.id, Role.USER, f.departments.a2, ws);
    if (memberA2.kind !== "ok") throw new Error("member a2");
    const unionOfSingles = [...(await query(f, memberA1.scopeWhere, {})), ...(await query(f, memberA2.scopeWhere, {}))].map((r) => r.id);
    check("C7. ...identical to walking each authorized department one by one (no extra records)", sameSet(mAllRows.map((r) => r.id), unionOfSingles));
    const mAllBeta = await query(f, mAll.scopeWhere, { companyId: f.companies.beta });
    const mAllAlphaInProg = await query(f, mAll.scopeWhere, { companyId: f.companies.alpha, activityStatus: "IN_PROGRESS" });
    check("C8. combines with Company: a Company outside the user's departments -> nothing; Alpha + Activity Status -> filtered union", mAllBeta.length === 0 && sameSet(mAllAlphaInProg.map((r) => r.id), [f.projects.long, f.projects.wide, f.projects.other]) && mAllAlphaInProg.every((r) => r.activities.every((a) => a.status === ActivityStatus.IN_PROGRESS)));
    const mAllCarol = await query(f, mAll.scopeWhere, { assigneeId: f.assignees[2].id });
    check("C9. a filter can't reach outside the union (b1-only assignee -> nothing)", mAllCarol.length === 0);
    const mAllOpts = await getProjectGanttFilterOptions(f.member.id, Role.USER, mAll.scopeWhere, undefined, undefined);
    const mAllUserIds = mAllOpts.participants.map((u) => u.id);
    check("C10. 'All' options: Projects of a1 + a2 only; participants within the union only (Carol never)", mAllOpts.projects.some((x) => x.id === f.projects.other) && mAllOpts.projects.some((x) => x.id === f.projects.long) && !mAllOpts.projects.some((x) => x.id === f.projects.beta) && mAllUserIds.includes(f.assignees[1].id) && !mAllUserIds.includes(f.assignees[2].id));
    check("C11. 'All' Activity Status options come from the authorized departments' configuration", mAllOpts.activityStatuses.length > 0 && mAllOpts.activityStatuses.every((o) => !!o.label));

    const sAll = await resolveProjectGanttScope(f.single.id, Role.USER, GANTT_ALL_DEPARTMENTS, ws);
    check("C12. single-department user: 'All' not offered; ?departmentId=all ignored -> workspace default", sAll.kind === "ok" && !sAll.canSelectAllDepartments && sAll.effectiveDepartmentId === f.departments.a1 && !sAll.isExplicitDepartment, sAll);

    const xAll = await resolveProjectGanttScope(f.mixed.id, Role.USER, GANTT_ALL_DEPARTMENTS, ws);
    if (xAll.kind !== "ok") throw new Error("mixed all");
    const xRows = await query(f, xAll.scopeWhere, {});
    check("C13. mixed roles: 'All' = only departments where project.view is held (a1 ∪ b1) — a2 (REQUESTER, no project.view) excluded", sameSet(xRows.map((r) => r.id), [f.projects.long, f.projects.wide, f.projects.beta]), xRows.map((r) => r.id));
    check("C14. mixed roles: a2 directly -> denied (unchanged RBAC)", (await resolveProjectGanttScope(f.mixed.id, Role.USER, f.departments.a2, ws)).kind === "denied");
    const xOpts = await getProjectGanttFilterOptions(f.mixed.id, Role.USER, xAll.scopeWhere, undefined, undefined);
    check("C15. mixed roles: Department options exclude a2; Project options exclude a2's Project", !xOpts.departments.some((d) => d.id === f.departments.a2) && !xOpts.projects.some((x) => x.id === f.projects.other));
    check("C16. no memberships created/changed by any of this", (await prisma.departmentMembership.count({ where: { userId: { in: [f.member.id, f.single.id, f.mixed.id] } } })) === 6);

    const dirAll = await resolveProjectGanttScope(f.admin.id, Role.DIRECTOR, GANTT_ALL_DEPARTMENTS, ws);
    check("C17. DIRECTOR: unchanged — 'All' is the unrestricted every-department scope", dirAll.kind === "ok" && dirAll.canSelectAllDepartments && JSON.stringify(dirAll.scopeWhere) === "{}");
    check("C18. ADMIN: unchanged — 'All' is the unrestricted every-department scope", JSON.stringify(aAll.scopeWhere) === "{}");

    console.log("\n=== D. Project-level filters (ADMIN, all departments) ===\n");
    const all = await query(f, aAll.scopeWhere, {});
    check("D1. all departments -> Projects of all three departments", sameSet(all.map((r) => r.id), Object.values(f.projects)));
    const alpha = await query(f, aAll.scopeWhere, { companyId: f.companies.alpha });
    check("D2. Company Alpha -> a1 + a2 Projects only", sameSet(alpha.map((r) => r.id), [f.projects.long, f.projects.wide, f.projects.other]));
    const beta = await query(f, aAll.scopeWhere, { companyId: f.companies.beta });
    check("D3. Company Beta -> b1 Project only", sameSet(beta.map((r) => r.id), [f.projects.beta]));
    const one = await query(f, aAll.scopeWhere, { projectId: f.projects.wide });
    check("D4. Project filter -> that Project with ALL its Activities", one.length === 1 && one[0].id === f.projects.wide && one[0].activities.length === 8, one.map((r) => [r.id, r.activities.length]));
    if (f.statusDefinitionIds[0] !== f.statusDefinitionIds[1]) {
      const st = await query(f, aAll.scopeWhere, { projectStatusId: f.statusDefinitionIds[1] });
      check("D5. Project Status filter -> only Projects with that configured status", sameSet(st.map((r) => r.id), [f.projects.wide]), st.map((r) => r.id));
    }
    const mismatch = await query(f, aAll.scopeWhere, { companyId: f.companies.beta, projectId: f.projects.long });
    check("D6. filters AND together (Beta + an Alpha Project -> nothing)", mismatch.length === 0);

    console.log("\n=== E. Activity-level filters keep hierarchy ===\n");
    const inProg = await query(f, aAll.scopeWhere, { companyId: f.companies.alpha, activityStatus: "IN_PROGRESS" });
    check("E1. Activity Status -> parent Projects kept, only matching Activities included", sameSet(inProg.map((r) => r.id), [f.projects.long, f.projects.wide, f.projects.other]) && inProg.every((r) => r.activities.length > 0 && r.activities.every((a) => a.status === ActivityStatus.IN_PROGRESS)));
    const carol = await query(f, aAll.scopeWhere, { assigneeId: f.assignees[2].id });
    check("E2. Activity-level participant (legacy ?assigneeId= alias) -> only Projects containing their Activities, only those Activities", carol.length === 1 && carol[0].id === f.projects.beta && carol[0].activities.length === 1 && carol[0].activities[0].assignedUsers.some((u) => u.id === f.assignees[2].id));
    const bobDone = await query(f, aAll.scopeWhere, { assigneeId: f.assignees[1].id, activityStatus: "COMPLETED" });
    check("E3. Assignee + Activity Status combine (AND) per Activity", bobDone.length > 0 && bobDone.every((r) => r.activities.every((a) => a.status === ActivityStatus.COMPLETED && a.assignedUsers.some((u) => u.id === f.assignees[1].id))));
    const none = await query(f, aAll.scopeWhere, { assigneeId: f.assignees[0].id, activityStatus: "COMPLETED" });
    check("E4. no matching Activity -> no empty parent Projects shown", none.length === 0, none.map((r) => r.id));
    const memberCarol = await query(f, memberA1.scopeWhere, { assigneeId: f.assignees[2].id });
    check("E5. a filter can't widen scope (member + b1-only assignee -> nothing)", memberCarol.length === 0);

    console.log("\n=== F. Options are RBAC-scoped (member, a1) ===\n");
    const mo = await getProjectGanttFilterOptions(f.member.id, Role.USER, memberA1.scopeWhere, f.departments.a1, undefined);
    check("F1. departments = member's project.view departments only (a1, a2 — never b1)", sameSet(mo.departments.map((d) => d.id), [f.departments.a1, f.departments.a2]), mo.departments.map((d) => d.name));
    check("F2. companies = companies of those departments only (Alpha, not Beta)", mo.companies.some((c) => c.id === f.companies.alpha) && !mo.companies.some((c) => c.id === f.companies.beta));
    check("F3. projects = scoped Projects only", mo.projects.some((x) => x.id === f.projects.long) && mo.projects.some((x) => x.id === f.projects.wide) && !mo.projects.some((x) => x.id === f.projects.other || x.id === f.projects.beta));
    const ids = mo.participants.map((u) => u.id);
    check("F4. participants = users taking part within scope (Alice, Bob, the project owner) — Carol (b1 only) never offered", ids.includes(f.assignees[0].id) && ids.includes(f.assignees[1].id) && ids.includes(f.admin.id) && !ids.includes(f.assignees[2].id), mo.participants);
    const configured = (await getDepartmentActivityStatusRows(f.departments.a1)).filter((r) => r.isEnabled);
    check("F5. Activity Status options = the department's configured ENABLED statuses, in its order and labels", JSON.stringify(mo.activityStatuses) === JSON.stringify(configured.map((r) => ({ value: r.status, label: r.label }))), { got: mo.activityStatuses, want: configured.map((r) => r.label) });
    const defs = await prisma.projectStatusDefinition.count();
    check("F6. Project Status options = the configured ProjectStatusDefinitions (no hardcoded list)", mo.projectStatuses.length === defs && mo.projectStatuses.every((s) => !!s.id && !!s.label));

    console.log("\n=== G. Company narrowing of options (ADMIN, all departments) ===\n");
    const go = await getProjectGanttFilterOptions(f.admin.id, Role.ADMIN, aAll.scopeWhere, undefined, f.companies.beta);
    check("G1. Company Beta -> fixture projects offered: only the Beta Project", go.projects.filter((x) => Object.values(f.projects).includes(x.id)).map((x) => x.id).join() === f.projects.beta);
    check("G2. Company Beta -> Carol offered, Alice not", go.participants.some((u) => u.id === f.assignees[2].id) && !go.participants.some((u) => u.id === f.assignees[0].id));
    check("G3. ADMIN sees every department incl. both Companies' fixture departments", Object.values(f.departments).every((id) => go.departments.some((d) => d.id === id)));

    console.log("\n=== H. Left panel clamp (pure) ===\n");
    check("H1. desktop default stays 320px", clampLeftPanelWidth(GANTT_LEFT_PANEL.default, 1134) === 320);
    check("H2. capped at 640px on very wide charts", clampLeftPanelWidth(5000, 3000) === 640);
    check("H3. timeline keeps >= 40% on desktop", clampLeftPanelWidth(640, 900) === 540);
    check("H4. floor 200px on desktop", clampLeftPanelWidth(10, 1134) === 200);
    check("H5. phone (356px): 50/50 cap, 140px floor", clampLeftPanelWidth(320, 356) === 178 && clampLeftPanelWidth(10, 356) === 140);
    check("H6. unmeasured -> plain [200, 640] bounds; NaN -> default", leftPanelBounds(null).min === 200 && leftPanelBounds(null).max === 640 && clampLeftPanelWidth(Number.NaN, null) === 320);
  } finally {
    await cleanupGanttFixture(f);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
