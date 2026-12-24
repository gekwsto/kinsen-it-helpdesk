/**
 * Resource Planning — classification-based Activity bar colors.
 *
 *  C. Shared resolver (lib/resource-planning-classification.ts): all four
 *     flag combinations, precedence (Day-to-Day Task > Extra Requirement >
 *     Originally Planned), exactly three colors, readable text contrast.
 *  S. getResourcePlanningData (real DB fixture): every Resource Planning
 *     event carries BOTH classification flags in Actual AND Expected mode —
 *     4 flag combinations x {completed, overdue, in progress} — and resolves
 *     to the expected color; the set of bar colors is a subset of the three.
 *     Status data (status / label / color) is still delivered (tooltips,
 *     Unscheduled panel); the flags are never modified.
 *  X. Source-level: the bar background comes only from the resolver (no
 *     status / priority / project / opacity-based background) and the board
 *     legend lists exactly the three classifications.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-resource-planning-classification-colors.ts
 */
import fs from "node:fs/promises";
import { fixtureCreateProject, fixtureCreateActivity, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, DepartmentRole } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { getResourcePlanningData } from "@/lib/services/resource-planning-service";
import { RESOURCE_PLANNING_CLASSIFICATIONS, resolveResourcePlanningClassification } from "@/lib/resource-planning-classification";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const RUN = Date.now();
const DAY_TO_DAY = "#79248a";
const EXTRA = "#0b55bc";
const PLANNED = "#94a3b8";

/** WCAG 2.x contrast ratio between two #RRGGBB colors. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const COMBOS = [
  { tag: "neither", isDayToDayTask: false, isExtraRequirement: false, key: "ORIGINALLY_PLANNED", color: PLANNED },
  { tag: "extra", isDayToDayTask: false, isExtraRequirement: true, key: "EXTRA_REQUIREMENT", color: EXTRA },
  { tag: "daytoday", isDayToDayTask: true, isExtraRequirement: false, key: "DAY_TO_DAY_TASK", color: DAY_TO_DAY },
  { tag: "both", isDayToDayTask: true, isExtraRequirement: true, key: "DAY_TO_DAY_TASK", color: DAY_TO_DAY },
] as const;

async function main() {
  console.log("\n=== C. Shared resolver ===\n");
  for (const c of COMBOS) {
    const r = resolveResourcePlanningClassification(c);
    check(`C. isDayToDayTask=${c.isDayToDayTask}, isExtraRequirement=${c.isExtraRequirement} -> ${c.key} ${c.color}`, r.key === c.key && r.color === c.color, r);
  }
  check("C. both flags true -> Day-to-Day Task color (precedence)", resolveResourcePlanningClassification({ isDayToDayTask: true, isExtraRequirement: true }).color === DAY_TO_DAY);
  check("C. missing/null flags -> Originally Planned", resolveResourcePlanningClassification({}).color === PLANNED && resolveResourcePlanningClassification({ isDayToDayTask: null, isExtraRequirement: null }).color === PLANNED);
  check("C. exactly three classifications, exactly the three specified colors, in precedence order",
    JSON.stringify(RESOURCE_PLANNING_CLASSIFICATIONS.map((c) => [c.label, c.color])) === JSON.stringify([["Day-to-Day Task", DAY_TO_DAY], ["Extra Requirement", EXTRA], ["Originally Planned", PLANNED]]));
  for (const c of RESOURCE_PLANNING_CLASSIFICATIONS) {
    const ratio = contrast(c.color, c.textColor);
    check(`C. ${c.label}: text ${c.textColor} on ${c.color} is readable (WCAG AA >= 4.5:1, got ${ratio.toFixed(2)}:1)`, ratio >= 4.5);
  }

  console.log("\n=== S. Resource Planning data (Actual + Expected) ===\n");
  const userIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const dept = await createDepartment({ name: `RPCC Dept ${RUN}`, slug: `rpcc-dept-${RUN}` });
  const viewer = await prisma.user.create({ data: { email: `rpcc-viewer-${RUN}@kinsen.gr`, name: `RPCC Viewer ${RUN}`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  const agent = await prisma.user.create({ data: { email: `rpcc-agent-${RUN}@kinsen.gr`, name: `RPCC Agent ${RUN}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  userIds.push(viewer.id, agent.id);
  await membershipFixture.create({ data: { userId: agent.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });

  const now = new Date();
  const day = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
  // Actual and Expected dates both inside the board range; overdue = due in the past, not completed.
  const STATES = [
    { tag: "completed", status: ActivityStatus.COMPLETED, start: day(-8), due: day(-4), completedAt: day(-4) },
    { tag: "overdue", status: ActivityStatus.IN_PROGRESS, start: day(-10), due: day(-2), completedAt: null },
    { tag: "inprogress", status: ActivityStatus.IN_PROGRESS, start: day(-1), due: day(5), completedAt: null },
  ] as const;

  try {
    const project = await fixtureCreateProject(prisma, { data: { title: `RPCC Project ${RUN}`, departmentId: dept.id, ownerId: agent.id } });
    await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
    projectIds.push(project.id);
    const fixtures: { id: string; combo: (typeof COMBOS)[number]; state: (typeof STATES)[number] }[] = [];
    for (const combo of COMBOS) {
      for (const state of STATES) {
        const a = await fixtureCreateActivity(prisma, {
          data: {
            title: `RPCC ${combo.tag} ${state.tag} ${RUN}`, projectId: project.id, departmentId: dept.id, status: state.status,
            isDayToDayTask: combo.isDayToDayTask, isExtraRequirement: combo.isExtraRequirement,
            startDate: state.start, dueDate: state.due, completedAt: state.completedAt,
            expectedStartDate: state.start, expectedFinishDate: state.due,
            ownerId: agent.id, // Owner-based Resource Planning: the Owner places it
            assignedUsers: { connect: [{ id: agent.id }] },
          },
        });
        await attachOwnDepartmentWorkspaces({ activityIds: [a.id] });
        activityIds.push(a.id);
        fixtures.push({ id: a.id, combo, state });
      }
    }

    const viewerCtx = { userId: viewer.id, role: Role.ADMIN, customRoleId: null };
    for (const timelineMode of ["actual", "expected"] as const) {
      const r = await getResourcePlanningData(viewerCtx, { departmentId: dept.id, rangeStart: day(-20), rangeEnd: day(20), timelineMode });
      if (r.denied) throw new Error("denied");
      const byId = new Map(r.events.map((e) => [e.id, e]));
      check(`S. [${timelineMode}] all 12 fixtures (4 combinations x completed/overdue/in progress) are scheduled bars`, fixtures.every((f) => byId.has(f.id)), fixtures.filter((f) => !byId.has(f.id)).map((f) => `${f.combo.tag}/${f.state.tag}`));
      for (const f of fixtures) {
        const e = byId.get(f.id);
        const resolved = e ? resolveResourcePlanningClassification(e) : null;
        check(`S. [${timelineMode}] ${f.combo.tag} / ${f.state.tag}: flags delivered (${f.combo.isDayToDayTask}/${f.combo.isExtraRequirement}) -> ${f.combo.color}`,
          !!e && e.isDayToDayTask === f.combo.isDayToDayTask && e.isExtraRequirement === f.combo.isExtraRequirement && resolved?.color === f.combo.color,
          e ? { d: e.isDayToDayTask, x: e.isExtraRequirement, color: resolved?.color } : "missing");
      }
      const colors = new Set(r.events.map((e) => resolveResourcePlanningClassification(e).color));
      check(`S. [${timelineMode}] bar colors are only the three classification colors (got ${[...colors].join(", ")})`, [...colors].every((c) => [DAY_TO_DAY, EXTRA, PLANNED].includes(c)) && colors.size === 3);
      const sameStatus = fixtures.filter((f) => f.combo.tag === "neither").map((f) => byId.get(f.id)!);
      check(`S. [${timelineMode}] status does not change the color: completed, overdue and in-progress 'Originally Planned' bars share ${PLANNED}`, sameStatus.every((e) => resolveResourcePlanningClassification(e).color === PLANNED));
      check(`S. [${timelineMode}] status data still delivered for tooltips (status, label, color)`, fixtures.every((f) => { const e = byId.get(f.id)!; return e.status === f.state.status && !!e.statusLabel && /^#[0-9a-f]{6}$/i.test(e.statusColor); }));
    }
    const after = await prisma.projectActivity.findMany({ where: { id: { in: activityIds } }, select: { id: true, isDayToDayTask: true, isExtraRequirement: true } });
    check("S. classification flags unchanged in the database (independent, never rewritten)", fixtures.every((f) => { const a = after.find((x) => x.id === f.id)!; return a.isDayToDayTask === f.combo.isDayToDayTask && a.isExtraRequirement === f.combo.isExtraRequirement; }));
  } finally {
    await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: dept.id } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: dept.id } }).catch(() => {});
  }

  console.log("\n=== X. Source-level ===\n");
  const timeline = await fs.readFile("components/resource-planning/resource-timeline.tsx", "utf8");
  const page = await fs.readFile("app/(main)/projects/resource-planning/page.tsx", "utf8");
  check("X. bar background comes from the shared resolver (both modes render the same bar)", /resolveResourcePlanningClassification\(e\)/.test(timeline) && /backgroundColor: classification\.color/.test(timeline));
  check("X. no status-based bar background left (no STATUS_BAR, no statusColor background, no status opacity)", !/STATUS_BAR/.test(timeline) && !/backgroundColor: e\.statusColor/.test(timeline) && !/"CANCELLED" && "opacity/.test(timeline));
  check("X. hover keeps the background (ring, not opacity)", !/hover:opacity/.test(timeline));
  check("X. Resource Planning legend = the three classifications (status legend no longer describes the bars)", /RESOURCE_PLANNING_CLASSIFICATIONS\.map/.test(page) && !/statusLegendEntries/.test(page));
  await prisma.$disconnect();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
