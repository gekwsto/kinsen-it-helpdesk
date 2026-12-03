/**
 * Administration -> Project Feedback — permission-based GLOBAL read-only
 * review (projectFeedback.view):
 *  1. RBAC: the existing GLOBAL permission (no duplicate), description
 *     "View All Project Feedback" in the catalogue AND the database (data
 *     migration), grant/revoke through the real Role Management API
 *     controls access; department-scoped roles still can't hold it.
 *  2. A NON-admin, NON-recipient user whose only grant is that permission
 *     (custom GLOBAL role) — member of an UNRELATED department only — can
 *     open the list, the per-Project review and every individual
 *     evaluation (pages + APIs) for a Project outside their workspace;
 *     it gives them no Project access ("View Project" hidden).
 *  3. Without the permission (or signed out) every review page redirects
 *     and every review API answers 403 (401) — direct URLs included.
 *  4. Content: all obligations incl. inactive recipients, submitted/pending
 *     counts, historical + legacy submissions; each submission opens by its
 *     unique ID with five ratings, Requirements Delivered, full comments,
 *     submitter, timestamps, legacy score.
 *  5. Navigation: list -> review / evaluation links (never /projects/[id]
 *     for the review), Back to Project Feedback keeps ONLY the list filters.
 *  6. Read-only: the review APIs export GET only; review sources contain no
 *     mutation; the recipient submission API still rejects the reviewer.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-feedback-global-review.ts
 */
import { mock } from "node:test";
import * as React from "react";
import fs from "node:fs/promises";
(globalThis as any).React = React;
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

function walk(node: any, visit: (n: any) => void, seen = new Set<any>()) {
  if (node == null || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) { for (const c of node) walk(c, visit, seen); return; }
  visit(node);
  const children = node.props?.children;
  if (children !== undefined) walk(Array.isArray(children) ? children : [children], visit, seen);
}
function textOf(node: any): string {
  const out: string[] = [];
  const rec = (n: any, seen = new Set<any>()) => {
    if (typeof n === "string" || typeof n === "number") { out.push(String(n)); return; }
    if (n == null || typeof n !== "object" || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { for (const c of n) rec(c, seen); return; }
    const ch = n.props?.children;
    if (ch !== undefined) rec(ch, seen);
  };
  rec(node);
  return out.join(" ");
}
function hrefs(node: any): string[] {
  const out: string[] = [];
  walk(node, (n) => { if (typeof n.props?.href === "string") out.push(n.props.href); });
  return out;
}
async function redirectTarget(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (err: any) { const d = String(err?.digest ?? ""); return d.startsWith("NEXT_REDIRECT") ? d.split(";")[2] ?? null : `error:${d || err?.message}`; }
}
async function notFoundThrown(fn: () => Promise<unknown>): Promise<boolean> {
  try { await fn(); return false; } catch (err: any) { return String(err?.digest ?? "").includes("404"); }
}

const RUN = Date.now();
const TAG = `pfgr-${RUN}`;
const LONG_COMMENT = `${TAG} first line of a long comment.\nSecond line — ${"detail ".repeat(40)}end.`;

async function main() {
  const ids = { users: [] as string[], depts: [] as string[], requests: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const mkUser = async (tag: string, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({ data: { email: `${TAG}-${tag}@kinsen.gr`, name: `${TAG} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, ...extra } });
    ids.users.push(u.id);
    return u;
  };
  try {
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: "admin@kinsen.gr" }, select: { id: true } });
    const deptA = await createDepartment({ name: `${TAG} Dept A`, slug: `${TAG}-a` });
    const deptB = await createDepartment({ name: `${TAG} Dept B`, slug: `${TAG}-b` });
    ids.depts.push(deptA.id, deptB.id);
    const owner = await mkUser("owner");
    const rp1 = await mkUser("rp1");
    const rp2 = await mkUser("rp2");
    const gone = await mkUser("gone", { isActive: false });
    const historical = await mkUser("historical");
    const legacy = await mkUser("legacy");
    const reviewer = await mkUser("reviewer");
    const outsider = await mkUser("outsider");
    for (const u of [owner, rp1, rp2]) await membershipFixture.create({ data: { userId: u.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    // The reviewer belongs to an UNRELATED department only (its own workspace).
    await membershipFixture.create({ data: { userId: reviewer.id, departmentId: deptB.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    await membershipFixture.create({ data: { userId: outsider.id, departmentId: deptB.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const request = await prisma.projectRequest.create({ data: { title: `${TAG} Request`, departmentId: deptA.id, requesterId: owner.id, approverId: admin.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const requestedAt = new Date(Date.now() - 86400000);
    const project = await fixtureCreateProject(prisma, { data: { title: `${TAG} Project`, departmentId: deptA.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, projectRequestId: request.id, status: ProjectStatus.COMPLETED, feedbackRequestedAt: requestedAt } });
    ids.projects.push(project.id);
    await prisma.projectFeedbackRequest.createMany({ data: [rp1, rp2, gone].map((u) => ({ projectId: project.id, userId: u.id, requestedAt })) });
    const created = new Date(Date.now() - 3600000);
    const fbRp1 = await prisma.projectFeedback.create({ data: { projectId: project.id, projectRequestId: request.id, submittedByUserId: rp1.id, deliverySpeedRating: 4, communicationRating: 5, functionalityRating: 3, easeOfUseRating: 2, overallRating: 1, requirementsDelivered: true, comments: LONG_COMMENT, createdAt: created } });
    await prisma.projectFeedback.update({ where: { id: fbRp1.id }, data: { comments: LONG_COMMENT } }); // updatedAt moves past createdAt
    const fbHist = await prisma.projectFeedback.create({ data: { projectId: project.id, projectRequestId: request.id, submittedByUserId: historical.id, deliverySpeedRating: 5, communicationRating: 5, functionalityRating: 5, easeOfUseRating: 5, overallRating: 5, requirementsDelivered: false, comments: `${TAG} historical comment` } });
    const fbLegacy = await prisma.projectFeedback.create({ data: { projectId: project.id, projectRequestId: request.id, submittedByUserId: legacy.id, legacySatisfactionScore: 7, comments: `${TAG} legacy comment` } });

    const { default: ListPage } = await import("@/app/(main)/admin/project-feedback/page");
    const { default: ReviewPage } = await import("@/app/(main)/admin/project-feedback/projects/[projectId]/page");
    const { default: SubmissionPage } = await import("@/app/(main)/admin/project-feedback/submissions/[feedbackId]/page");
    const reviewApi = await import("@/app/api/admin/project-feedback/projects/[projectId]/route");
    const submissionApi = await import("@/app/api/admin/project-feedback/submissions/[feedbackId]/route");
    const grantApi = await import("@/app/api/admin/roles/[id]/permissions/[permId]/route");
    const { TrackingStatusBadge } = await import("@/components/admin/project-feedback-review-shared");
    const { hasProjectViewAccess } = await import("@/lib/services/project-access-service");
    const { NextRequest } = await import("next/server");
    const req = () => new NextRequest("http://localhost/x");
    const reviewGet = (pid: string) => reviewApi.GET(req(), { params: Promise.resolve({ projectId: pid }) });
    const submissionGet = (fid: string) => submissionApi.GET(req(), { params: Promise.resolve({ feedbackId: fid }) });
    const renderReview = (pid: string, sp: Record<string, string> = {}) => ReviewPage({ params: Promise.resolve({ projectId: pid }), searchParams: Promise.resolve(sp) } as any);
    const renderSubmission = (fid: string, sp: Record<string, string> = {}) => SubmissionPage({ params: Promise.resolve({ feedbackId: fid }), searchParams: Promise.resolve(sp) } as any);

    console.log("\n=== 1. RBAC: existing GLOBAL permission, description, Role Management grant/revoke ===\n");
    const perms = await prisma.permission.findMany({ where: { key: { contains: "projectFeedback" } }, select: { key: true, description: true } });
    check("Exactly one feedback-review permission exists (projectFeedback.view — no duplicate introduced)", perms.length === 1 && perms[0].key === "projectFeedback.view", perms);
    check('Its description in the database is "View All Project Feedback" (data migration applied)', perms[0]?.description === "View All Project Feedback", perms[0]?.description);
    const seedSrc = await fs.readFile("prisma/seed.ts", "utf8");
    check("The seed catalogue carries the same description", /key: "projectFeedback\.view", description: "View All Project Feedback"/.test(seedSrc));
    const migration = await fs.readFile("prisma/migrations/20261210090000_project_feedback_view_description/migration.sql", "utf8");
    check("The data migration is an idempotent description-only UPDATE keyed by the permission key (no schema change)", /UPDATE "Permission"\s+SET "description" = 'View All Project Feedback'/.test(migration) && /WHERE "key" = 'projectFeedback\.view'/.test(migration) && !/ALTER|CREATE|DROP|INSERT/i.test(migration.replace(/--.*$/gm, "")));
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectFeedback.view" } });
    const globalRole = await prisma.customRole.create({ data: { key: `PFGR_GLOBAL_${RUN}`, name: `PFGR Global ${RUN}`, isBuiltIn: false, scope: "GLOBAL", isActive: true } });
    const deptRole = await prisma.customRole.create({ data: { key: `PFGR_DEPT_${RUN}`, name: `PFGR Dept ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT", isActive: true } });
    ids.roles.push(globalRole.id, deptRole.id);
    ids.roleKeys.push(globalRole.key, deptRole.key);
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const grant = await grantApi.POST(req(), { params: Promise.resolve({ id: globalRole.id, permId: perm.id }) });
    check("Role Management: granting projectFeedback.view to a GLOBAL role succeeds", grant.status === 200, grant.status);
    const deptGrant = await grantApi.POST(req(), { params: Promise.resolve({ id: deptRole.id, permId: perm.id }) });
    check("...a DEPARTMENT-scoped role still cannot hold it (GLOBAL-only, unchanged)", deptGrant.status === 400, deptGrant.status);
    await prisma.user.update({ where: { id: reviewer.id }, data: { customRoleId: globalRole.id } });
    const asReviewer = () => { currentSession = { user: { id: reviewer.id, role: Role.USER, customRoleId: globalRole.id } }; };
    const asOutsider = () => { currentSession = { user: { id: outsider.id, role: Role.USER, customRoleId: null } }; };

    console.log("\n=== 2. Non-admin, non-recipient reviewer with only the permission ===\n");
    asReviewer();
    check("Fixture: the reviewer is NOT a recipient and NOT a member of the Project's department", !(await prisma.projectFeedbackRequest.findFirst({ where: { projectId: project.id, userId: reviewer.id } })) && !(await prisma.departmentMembership.findFirst({ where: { userId: reviewer.id, departmentId: deptA.id } })));
    const listEl = await ListPage({ searchParams: Promise.resolve({}) } as any);
    check("List page renders for the reviewer and lists the out-of-workspace Project", textOf(listEl).includes(`${TAG} Project`));
    const reviewEl = await renderReview(project.id);
    check("Per-Project review page renders for the reviewer", textOf(reviewEl).includes(`${TAG} Project`));
    const reviewRes = await reviewGet(project.id);
    const reviewJson: any = await reviewRes.json();
    check("Review API: 200 with the Project's feedback", reviewRes.status === 200 && reviewJson.project?.id === project.id && reviewJson.submissions?.length === 3, { status: reviewRes.status, n: reviewJson.submissions?.length });
    for (const fb of [fbRp1, fbHist, fbLegacy]) {
      const r = await submissionGet(fb.id);
      const j: any = await r.json();
      check(`Submission ${fb.id === fbRp1.id ? "rp1" : fb.id === fbHist.id ? "historical" : "legacy"} opens independently by its unique ID (API 200, own content)`, r.status === 200 && j.id === fb.id && j.comments === fb.comments);
      const el = await renderSubmission(fb.id);
      check("...and its evaluation page renders its own comments", textOf(el).includes(String(fb.comments).split("\n")[0]));
    }
    const viewAccess = await hasProjectViewAccess(reviewer.id, Role.USER, globalRole.id, { id: project.id, departmentId: deptA.id, projectRequestId: request.id });
    check("The permission grants NO Project access (existing rules: reviewer cannot view the Project)", viewAccess === false);
    check("...so neither review page offers View Project to them", !hrefs(reviewEl).includes(`/projects/${project.id}`) && !hrefs(await renderSubmission(fbRp1.id)).includes(`/projects/${project.id}`));
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    check("...while a user who CAN view the Project gets the View Project action", hrefs(await renderReview(project.id)).includes(`/projects/${project.id}`));

    console.log("\n=== 3. Without the permission: pages redirect, APIs 403 / 401 ===\n");
    asOutsider();
    check("List page → redirect /dashboard", (await redirectTarget(() => ListPage({ searchParams: Promise.resolve({}) } as any))) === "/dashboard");
    check("Review page (direct URL) → redirect /dashboard", (await redirectTarget(() => renderReview(project.id))) === "/dashboard");
    check("Evaluation page (direct URL) → redirect /dashboard", (await redirectTarget(() => renderSubmission(fbRp1.id))) === "/dashboard");
    check("Review API → 403", (await reviewGet(project.id)).status === 403);
    check("Submission API → 403", (await submissionGet(fbRp1.id)).status === 403);
    currentSession = null;
    check("Signed out: APIs → 401, pages → /login", (await reviewGet(project.id)).status === 401 && (await submissionGet(fbRp1.id)).status === 401 && (await redirectTarget(() => renderReview(project.id))) === "/login");
    // A recipient is not a reviewer either.
    currentSession = { user: { id: rp1.id, role: Role.USER, customRoleId: null } };
    check("Being a feedback recipient does NOT grant review access (API 403)", (await reviewGet(project.id)).status === 403);

    console.log("\n=== 3b. Revoke / re-grant through Role Management controls access ===\n");
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const revoke = await grantApi.DELETE(req(), { params: Promise.resolve({ id: globalRole.id, permId: perm.id }) });
    asReviewer();
    check("After revoking: reviewer API 403 and page redirect", revoke.status === 200 && (await reviewGet(project.id)).status === 403 && (await redirectTarget(() => renderReview(project.id))) === "/dashboard", revoke.status);
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    await grantApi.POST(req(), { params: Promise.resolve({ id: globalRole.id, permId: perm.id }) });
    asReviewer();
    check("After re-granting: reviewer API 200 again", (await reviewGet(project.id)).status === 200);

    console.log("\n=== 4. Review content ===\n");
    asReviewer();
    const j: any = await (await reviewGet(project.id)).json();
    check("Tracking: IN_PROGRESS, required rp1+rp2, submitted rp1, pending rp2, inactive recipient listed (not required)", j.tracking.status === "IN_PROGRESS" && j.tracking.required.length === 2 && j.tracking.submitted.join() === rp1.id && j.tracking.pending.join() === rp2.id && j.tracking.inactiveRequested.join() === gone.id, j.tracking);
    check("All three persisted obligations are returned, the inactive one flagged not required", j.obligations.length === 3 && j.obligations.find((o: any) => o.user.id === gone.id)?.required === false && j.obligations.find((o: any) => o.user.id === rp1.id)?.submissionId === fbRp1.id);
    check("Historical (non-obligated) and legacy submissions are included and flagged", j.submissions.find((s: any) => s.id === fbHist.id)?.isObligated === false && j.submissions.find((s: any) => s.id === fbLegacy.id)?.isLegacy === true);
    const rText = textOf(await renderReview(project.id));
    const badges: any[] = [];
    walk(await renderReview(project.id), (n) => { if (n.type === TrackingStatusBadge) badges.push(n.props.status); });
    check("Review page shows counts 1 / 2 and the In progress status", rText.includes("1 / 2") && badges.includes("IN_PROGRESS"), badges);
    check("...every recipient including the inactive one (marked Inactive)", [rp1, rp2, gone].every((u) => rText.includes(u.name!)) && rText.includes("Inactive") && rText.includes("No (inactive)"));
    check("...every submitter incl. historical and legacy submissions", [rp1, historical, legacy].every((u) => rText.includes(u.name!)) && rText.includes("Historical submission") && rText.includes("Legacy submission"));
    const sEl = await renderSubmission(fbRp1.id);
    const sText = textOf(sEl);
    const { formatDateTime } = await import("@/lib/utils");
    const fresh = await prisma.projectFeedback.findUniqueOrThrow({ where: { id: fbRp1.id } });
    check("Evaluation: all five ratings shown (4,5,3,2,1 out of 5)", ["4 / 5", "5 / 5", "3 / 5", "2 / 5", "1 / 5"].every((x) => sText.includes(x)));
    check("...Requirements Delivered, submitter (name + email)", sText.includes("Requirements Delivered") && sText.includes("Yes") && sText.includes(rp1.name!) && sText.includes(rp1.email));
    check("...the FULL comments (multi-line, untruncated)", sText.includes(LONG_COMMENT));
    check("...submission and update timestamps", sText.includes(formatDateTime(fresh.createdAt)) && sText.includes(formatDateTime(fresh.updatedAt)));
    const lText = textOf(await renderSubmission(fbLegacy.id));
    check("Legacy evaluation: legacy score 7 / 10 shown, no fabricated ratings", lText.includes("7 / 10") && !lText.includes("/ 5") && lText.includes("Legacy submission"));

    console.log("\n=== 5. Navigation and filter preservation ===\n");
    const listHrefs = hrefs(await ListPage({ searchParams: Promise.resolve({ departmentId: deptA.id, minRating: "" }) } as any));
    check("List: Project title / View Feedback open the review page (with the list filters)", listHrefs.includes(`/admin/project-feedback/projects/${project.id}?departmentId=${deptA.id}`));
    check("List: each submission opens its own evaluation", [fbRp1.id, fbHist.id].every((id) => listHrefs.includes(`/admin/project-feedback/submissions/${id}?departmentId=${deptA.id}`)));
    check("List: the review no longer sends reviewers to /projects/[id]", !listHrefs.includes(`/projects/${project.id}`));
    const navEl = await renderReview(project.id, { departmentId: deptA.id, minRating: "3", evil: "x" } as any);
    const navHrefs = hrefs(navEl);
    check("Review: Back to Project Feedback restores ONLY the list filters", navHrefs.includes(`/admin/project-feedback?departmentId=${deptA.id}&minRating=3`) && !navHrefs.some((h) => h.includes("evil")), navHrefs.filter((h) => h.startsWith("/admin/project-feedback?")));
    check("Review: submission links carry the filters too", navHrefs.includes(`/admin/project-feedback/submissions/${fbRp1.id}?departmentId=${deptA.id}&minRating=3`));
    const subHrefs = hrefs(await renderSubmission(fbRp1.id, { departmentId: deptA.id }));
    check("Evaluation: Back to Project Feedback + All feedback for this Project (filters kept)", subHrefs.includes(`/admin/project-feedback?departmentId=${deptA.id}`) && subHrefs.includes(`/admin/project-feedback/projects/${project.id}?departmentId=${deptA.id}`));
    check("Unknown Project / feedback ID → 404 (page and API)", (await notFoundThrown(() => renderReview("does-not-exist"))) && (await notFoundThrown(() => renderSubmission("does-not-exist"))) && (await reviewGet("does-not-exist")).status === 404 && (await submissionGet("does-not-exist")).status === 404);

    console.log("\n=== 6. Read-only ===\n");
    check("Review APIs export GET only (any write method → 405)", Object.keys(reviewApi).filter((k) => /^[A-Z]+$/.test(k)).join() === "GET" && Object.keys(submissionApi).filter((k) => /^[A-Z]+$/.test(k)).join() === "GET");
    const sources = await Promise.all([
      "app/(main)/admin/project-feedback/page.tsx",
      "app/(main)/admin/project-feedback/projects/[projectId]/page.tsx",
      "app/(main)/admin/project-feedback/submissions/[feedbackId]/page.tsx",
    ].map((f) => fs.readFile(f, "utf8")));
    check("Review pages contain no feedback mutation (no fetch / update / delete)", sources.every((s) => !/fetch\(|\.update\(|\.delete\(|\.upsert\(|method:\s*"(POST|PATCH|PUT|DELETE)"/.test(s)));
    const feedbackPOST = (await import("@/app/api/projects/[id]/feedback/route")).POST;
    const post = await feedbackPOST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deliverySpeedRating: 1, communicationRating: 1, functionalityRating: 1, easeOfUseRating: 1, overallRating: 1, requirementsDelivered: false }) }), { params: Promise.resolve({ id: project.id }) } as any);
    const after = await prisma.projectFeedback.count({ where: { projectId: project.id } });
    check("The reviewer still cannot submit feedback on the Project (recipient-only rule unchanged; nothing written)", post.status >= 400 && after === 3, post.status);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["feedback", () => prisma.projectFeedback.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["obligations", () => prisma.projectFeedbackRequest.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["user roles", () => prisma.user.updateMany({ where: { id: { in: ids.users } }, data: { customRoleId: null } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["depts", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e: any) { console.warn(`cleanup ${l} failed: ${String(e.message).split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 200)}`); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
