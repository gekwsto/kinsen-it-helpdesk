/**
 * Project Request ADMINISTRATION — global ADMIN only.
 *
 * Authorization: every entry point re-checks, FRESH from the database, that
 * the acting user is an ACTIVE user whose global role is ADMIN
 * (isActiveGlobalAdmin) — never a session snapshot alone, never a
 * department-scoped grant, never Director/Department Manager. Non-ADMIN
 * visibility and permissions are untouched (this module is additive).
 *
 * Workflow: reuses the canonical stage machine and its shared completion
 * (completeIntermediateStageInTx / dispatchIntermediateStageCompletion in
 * project-request-service.ts) — an Administrative Override advances a
 * request exactly like a real unanimous approval would. Final decisions and
 * Project Creation are NOT reimplemented here: ADMIN already holds
 * projectRequest.approve (lib/permissions.ts), so the existing decideApproval
 * and createProjectFromApprovedRequest apply unchanged (including the
 * duplicate-Project guard: Project.projectRequestId is unique).
 *
 * Integrity: each mutation runs in ONE transaction that first takes the
 * request's `FOR UPDATE` row lock (the same lock decideIntermediateApproval
 * takes), re-reads state under it, validates the lifecycle stage, writes
 * with status-conditional updates, and appends a ProjectRequestAuditEvent
 * (actor = the real administrator, mandatory reason, previous and resulting
 * state). Original intermediate assignments are never deleted: outstanding
 * obligations become REMOVED (reassignment) or OVERRIDDEN (override/skip);
 * APPROVED/REJECTED decisions are never modified. Nothing is impersonated:
 * an override never marks an approver's row APPROVED. No deletion exists.
 */
import { prisma } from "@/lib/prisma";
import { Role, type Prisma, type ProjectRequestStatus, type ProjectRequestAuditAction, type IntermediateApprovalStatus } from "@prisma/client";
import { createInAppNotification, dispatchCreatedNotification } from "@/lib/notifications/create-notification";
import { scheduleSetupReminderInTx, setupReminderTitle } from "@/lib/services/project-request-setup-reminder-service";
import { getEligibleApproverUserIds, canSkipFinalApproval } from "@/lib/services/project-request-approver-eligibility-service";
import {
  decideApproval,
  completeIntermediateStageInTx,
  dispatchIntermediateStageCompletion,
  notifyEligibleApproversOfSubmission,
  notifyEligibleApproversReadyForProjectCreation,
  notifyIntermediateApprovers,
  resolveProjectRequestDestinationDepartment,
  type IntermediateStageCompletion,
} from "@/lib/services/project-request-service";
import type { ProjectRequestAdminActionInput } from "@/lib/validations";

// ─── Authorization ───────────────────────────────────────────────────────────

/** Fresh DB check: active user with the global ADMIN role. The ONLY gate for everything in this module. */
export async function isActiveGlobalAdmin(userId: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, isActive: true } });
  return !!u && u.isActive && u.role === Role.ADMIN;
}

// ─── Lifecycle availability (shared by the UI and the server validation) ───

export interface AdminLifecycleInput {
  source: "STANDARD" | "HISTORICAL_IMPORT";
  status: ProjectRequestStatus;
  finalApprovalSkipped: boolean;
  project: { id: string } | null;
  intermediateApprovers: { approverId: string; status: IntermediateApprovalStatus }[];
  /**
   * Does the acting admin hold an ORDINARY (explicit, bypass-free)
   * projectRequest.approve grant for the request's department? When true
   * they record the final decision as a normal approver (existing Final
   * Approval section); when false only an audited override is offered.
   */
  adminHasOrdinaryFinalEntitlement?: boolean;
}

export interface AdminActionAvailability {
  edit: boolean;
  reassignIntermediate: boolean;
  /** Approve/Reject the intermediate stage by Administrative Override. False when the admin is themselves a still-pending assignee — they decide as that approver instead. */
  overrideIntermediate: boolean;
  skipIntermediate: boolean;
  skipFinal: boolean;
  /** Final Approve/Reject on administrative authority (no ordinary grant here) — reason + audit. */
  overrideFinal: boolean;
}

/**
 * Which administrative actions the CURRENT lifecycle stage allows. Final
 * decisions and Project Creation are the existing, separately-gated actions
 * and are deliberately not listed here.
 *   edit:                 pending (either stage), or APPROVED without a Project yet
 *   reassign / override / skip intermediate:  PENDING_INTERMEDIATE_APPROVAL only
 *   skip final:           pending (either stage) and not already skipped
 * Terminal states (REJECTED, IMPORTED, APPROVED+converted) allow nothing; a
 * HISTORICAL_IMPORT request never enters the workflow at all.
 */
export function adminActionAvailability(r: AdminLifecycleInput, adminId: string): AdminActionAvailability {
  const none = { edit: false, reassignIntermediate: false, overrideIntermediate: false, skipIntermediate: false, skipFinal: false, overrideFinal: false };
  if (r.source !== "STANDARD") return none;
  const intermediatePending = r.status === "PENDING_INTERMEDIATE_APPROVAL";
  const finalPending = r.status === "PENDING_APPROVAL";
  const adminIsPendingAssignee = r.intermediateApprovers.some((a) => a.approverId === adminId && a.status === "PENDING");
  return {
    edit: intermediatePending || finalPending || (r.status === "APPROVED" && !r.project),
    reassignIntermediate: intermediatePending,
    overrideIntermediate: intermediatePending && !adminIsPendingAssignee,
    skipIntermediate: intermediatePending,
    skipFinal: (intermediatePending || finalPending) && !r.finalApprovalSkipped,
    overrideFinal: finalPending && !r.finalApprovalSkipped && r.adminHasOrdinaryFinalEntitlement === false,
  };
}

// ─── History (all requests) ─────────────────────────────────────────────────

export interface AdminHistoryFilters {
  companyId?: string;
  departmentId?: string;
  status?: ProjectRequestStatus;
  requesterId?: string;
  approverId?: string;
}

const STATUSES: ProjectRequestStatus[] = ["PENDING_INTERMEDIATE_APPROVAL", "PENDING_APPROVAL", "APPROVED", "REJECTED", "IMPORTED"];

export function parseAdminHistoryFilters(params: Record<string, string | undefined>): AdminHistoryFilters {
  const clean = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);
  const status = clean(params.status);
  return {
    companyId: clean(params.companyId),
    departmentId: clean(params.departmentId),
    status: status && (STATUSES as string[]).includes(status) ? (status as ProjectRequestStatus) : undefined,
    requesterId: clean(params.requesterId),
    approverId: clean(params.approverId),
  };
}

/**
 * The ADMIN History query: EVERY Project Request (all statuses, all
 * companies/departments, converted or not) — independent of the active
 * workspace, memberships and involvement — narrowed only by the explicit
 * filters. Company matches a department placed directly in the company or
 * through one of its Business Units. Approver matches the final approver or
 * any intermediate approver assignment (whatever its state).
 */
export function buildAdminHistoryWhere(f: AdminHistoryFilters): Prisma.ProjectRequestWhereInput {
  const and: Prisma.ProjectRequestWhereInput[] = [];
  if (f.companyId) and.push({ department: { OR: [{ companyId: f.companyId }, { businessUnit: { companyId: f.companyId } }] } });
  if (f.departmentId) and.push({ departmentId: f.departmentId });
  if (f.status) and.push({ status: f.status });
  if (f.requesterId) and.push({ requesterId: f.requesterId });
  if (f.approverId) and.push({ OR: [{ approverId: f.approverId }, { intermediateApprovers: { some: { approverId: f.approverId } } }] });
  return and.length > 0 ? { AND: and } : {};
}

export interface AdminHistoryFilterOptions {
  companies: { id: string; name: string }[];
  departments: { id: string; name: string; companyId: string | null; isActive: boolean }[];
  requesters: { id: string; name: string | null; email: string }[];
  approvers: { id: string; name: string | null; email: string }[];
}

export async function getAdminHistoryFilterOptions(): Promise<AdminHistoryFilterOptions> {
  const userSelect = { id: true, name: true, email: true } as const;
  const [companies, departments, requesters, approvers] = await Promise.all([
    prisma.company.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.department.findMany({
      where: { projectRequests: { some: {} } },
      select: { id: true, name: true, isActive: true, companyId: true, businessUnit: { select: { companyId: true } } },
      orderBy: { name: "asc" },
    }),
    prisma.user.findMany({ where: { projectRequestsSubmitted: { some: {} } }, select: userSelect, orderBy: { name: "asc" } }),
    prisma.user.findMany({
      where: { OR: [{ projectRequestsApproved: { some: {} } }, { projectRequestIntermediateApprovals: { some: {} } }] },
      select: userSelect,
      orderBy: { name: "asc" },
    }),
  ]);
  return {
    companies,
    departments: departments.map((d) => ({ id: d.id, name: d.name, isActive: d.isActive, companyId: d.companyId ?? d.businessUnit?.companyId ?? null })),
    requesters,
    approvers,
  };
}

// ─── Audit read ─────────────────────────────────────────────────────────────

export async function getProjectRequestAuditEvents(projectRequestId: string) {
  return prisma.projectRequestAuditEvent.findMany({
    where: { projectRequestId },
    orderBy: { createdAt: "asc" },
    select: { id: true, action: true, reason: true, previousState: true, resultingState: true, createdAt: true, actor: { select: { id: true, name: true, email: true } } },
  });
}

// ─── Mutations ──────────────────────────────────────────────────────────────

export type AdminActionError =
  | { code: "forbidden" }
  | { code: "not_found" }
  | { code: "not_standard_request" }
  | { code: "invalid_status"; currentStatus: ProjectRequestStatus; message: string }
  | { code: "invalid_department"; message: string }
  | { code: "invalid_input"; field: string; message: string }
  | { code: "no_changes" };

export type AdminActionResult = { ok: true } | { ok: false; error: AdminActionError };

/** Thrown inside the transaction to roll it back with a typed error. */
class AdminAbort extends Error {
  constructor(public readonly error: AdminActionError) {
    super(error.code);
  }
}

const lockedSelect = {
  id: true,
  title: true,
  description: true,
  importance: true,
  teamConcerned: true,
  expectedBenefits: true,
  replacesExisting: true,
  replacementDescription: true,
  departmentId: true,
  requesterId: true,
  status: true,
  source: true,
  finalApprovalSkipped: true,
  finalApprovalSkippedById: true,
  intermediateApprovalSkipReason: true,
  approverId: true,
  approvedAt: true,
  rejectedAt: true,
  project: { select: { id: true } },
  intermediateApprovers: { select: { id: true, approverId: true, status: true }, orderBy: { createdAt: "asc" } },
} as const satisfies Prisma.ProjectRequestSelect;

// STANDARD rows only (lockAndLoad) — and a STANDARD row always has its
// target department (DB CHECK), so departmentId is narrowed to string here.
type LockedRequest = Omit<Prisma.ProjectRequestGetPayload<{ select: typeof lockedSelect }>, "departmentId"> & { departmentId: string };

async function lockAndLoad(tx: Prisma.TransactionClient, requestId: string): Promise<LockedRequest> {
  await tx.$queryRaw`SELECT id FROM "ProjectRequest" WHERE id = ${requestId} FOR UPDATE`;
  const r = await tx.projectRequest.findUnique({ where: { id: requestId }, select: lockedSelect });
  if (!r) throw new AdminAbort({ code: "not_found" });
  if (r.source !== "STANDARD") throw new AdminAbort({ code: "not_standard_request" });
  const { departmentId } = r;
  if (!departmentId) throw new Error(`STANDARD ProjectRequest ${r.id} has no departmentId — data integrity violation`);
  return { ...r, departmentId };
}

function workflowState(r: Prisma.ProjectRequestGetPayload<{ select: typeof lockedSelect }>) {
  return {
    status: r.status,
    departmentId: r.departmentId,
    finalApprovalSkipped: r.finalApprovalSkipped,
    intermediateApprovalSkipReason: r.intermediateApprovalSkipReason,
    intermediateApprovers: r.intermediateApprovers.map((a) => ({ approverId: a.approverId, status: a.status })),
  };
}

function detailState(r: LockedRequest) {
  return {
    title: r.title,
    description: r.description,
    importance: r.importance,
    teamConcerned: r.teamConcerned,
    expectedBenefits: r.expectedBenefits,
    replacesExisting: r.replacesExisting,
    replacementDescription: r.replacementDescription,
  };
}

function requireStage(ok: boolean, r: LockedRequest, message: string) {
  if (!ok) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message });
}

async function audit(
  tx: Prisma.TransactionClient,
  requestId: string,
  actorId: string,
  action: ProjectRequestAuditAction,
  reason: string,
  previousState: Prisma.InputJsonValue,
  resultingState: Prisma.InputJsonValue
) {
  await tx.projectRequestAuditEvent.create({ data: { projectRequestId: requestId, actorId, action, reason, previousState, resultingState } });
}

type PostCommit = () => Promise<void>;

/** Shared runner: admin gate → one locked transaction → post-commit notifications (best-effort, only after commit). */
async function runAdminAction(
  requestId: string,
  adminId: string,
  body: (tx: Prisma.TransactionClient) => Promise<PostCommit[]>
): Promise<AdminActionResult> {
  if (!(await isActiveGlobalAdmin(adminId))) return { ok: false, error: { code: "forbidden" } };
  let after: PostCommit[] = [];
  try {
    after = await prisma.$transaction((tx) => body(tx));
  } catch (err) {
    if (err instanceof AdminAbort) return { ok: false, error: err.error };
    throw err;
  }
  for (const fn of after) {
    try {
      await fn();
    } catch (err) {
      console.error("[project-request-admin] post-commit notification failed", err);
    }
  }
  return { ok: true };
}

/** Single entry point used by POST /api/project-requests/[id]/admin. */
export function performProjectRequestAdminAction(requestId: string, adminId: string, input: ProjectRequestAdminActionInput): Promise<AdminActionResult> {
  switch (input.action) {
    case "edit":
      return adminEditProjectRequest(requestId, adminId, input);
    case "reassign_intermediate":
      return adminReassignIntermediateApprovers(requestId, adminId, input.approverIds, input.reason);
    case "override_intermediate":
      return adminOverrideIntermediate(requestId, adminId, input.decision, input.reason);
    case "skip_intermediate":
      return adminSkipIntermediate(requestId, adminId, input.reason);
    case "skip_final":
      return adminSkipFinal(requestId, adminId, input.reason);
    case "override_final":
      return adminOverrideFinal(requestId, adminId, input.decision, input.reason, input.businessAssessment);
  }
}

// ── Final stage: Administrative Override (no ordinary grant) ──

/**
 * Delegates to the EXISTING transactional decideApproval (same status-
 * conditional write, notifications, setup reminder), passing the mandatory
 * reason as an administrativeOverrideReason — decideApproval itself verifies
 * that the admin has NO ordinary grant here and writes the audit event in
 * the same transaction. No approval logic is duplicated.
 */
export async function adminOverrideFinal(requestId: string, adminId: string, decision: "approve" | "reject", reason: string, businessAssessment?: string): Promise<AdminActionResult> {
  if (!(await isActiveGlobalAdmin(adminId))) return { ok: false, error: { code: "forbidden" } };
  const actor = await prisma.user.findUniqueOrThrow({ where: { id: adminId }, select: { customRoleId: true } });
  const result = await decideApproval(requestId, adminId, Role.ADMIN, actor.customRoleId, decision, businessAssessment ?? null, { administrativeOverrideReason: reason });
  if (result.ok) return { ok: true };
  const e = result.error;
  switch (e.code) {
    case "not_found":
      return { ok: false, error: { code: "not_found" } };
    case "not_standard_request":
      return { ok: false, error: { code: "not_standard_request" } };
    case "invalid_status":
      return { ok: false, error: { code: "invalid_status", currentStatus: e.currentStatus, message: "This request is not awaiting Final Approval." } };
    case "invalid_assessment":
      return { ok: false, error: { code: "invalid_input", field: "businessAssessment", message: "Business Assessment must be at most 5000 characters." } };
    case "override_not_applicable":
      return { ok: false, error: { code: "invalid_input", field: "decision", message: "You hold an ordinary approval right for this department — record the decision in the Final Approval section instead of an override." } };
    default:
      return { ok: false, error: { code: "forbidden" } };
  }
}

// ── Edit details / destination department ──

export async function adminEditProjectRequest(
  requestId: string,
  adminId: string,
  input: Extract<ProjectRequestAdminActionInput, { action: "edit" }>
): Promise<AdminActionResult> {
  if (input.replacesExisting && !input.replacementDescription) {
    return { ok: false, error: { code: "invalid_input", field: "replacementDescription", message: "Describe the existing solution or project that this request will replace." } };
  }
  const dept = await resolveProjectRequestDestinationDepartment(input.departmentId);
  if (!dept.ok) return { ok: false, error: { code: "invalid_department", message: "Select an active department for this request." } };

  return runAdminAction(requestId, adminId, async (tx) => {
    const r = await lockAndLoad(tx, requestId);
    requireStage(adminActionAvailability(r, adminId).edit, r, "This request can no longer be edited (it is rejected, imported or already converted into a Project).");
    const next = {
      title: input.title,
      description: input.description,
      importance: input.importance,
      teamConcerned: input.teamConcerned,
      expectedBenefits: input.expectedBenefits,
      replacesExisting: input.replacesExisting,
      replacementDescription: input.replacesExisting ? input.replacementDescription ?? null : null,
    };
    const before = detailState(r);
    const departmentChanged = dept.departmentId !== r.departmentId;

    // ── Department move: keep the workflow consistent ──
    // (1) A Final Approval skip requested AT SUBMISSION was authorized by the
    // requester's projectRequest.skipFinalApproval for the OLD department
    // only. While the request is still pending, carrying it into a
    // department where that authorization doesn't hold would let the request
    // reach APPROVED without that department's Final Approval. Refuse the
    // move — never silently keep the skip, never silently drop (reinterpret)
    // it. A skip made by Administrative Override (FINAL_SKIPPED audit) is the
    // admin's own, department-independent decision; an APPROVED request's
    // skip is historical and stays as recorded.
    if (departmentChanged && r.finalApprovalSkipped && (r.status === "PENDING_INTERMEDIATE_APPROVAL" || r.status === "PENDING_APPROVAL")) {
      const skippedByOverride = (await tx.projectRequestAuditEvent.count({ where: { projectRequestId: requestId, action: "FINAL_SKIPPED" } })) > 0;
      if (!skippedByOverride) {
        const skipper = r.finalApprovalSkippedById
          ? await tx.user.findUnique({ where: { id: r.finalApprovalSkippedById }, select: { id: true, role: true, customRoleId: true } })
          : null;
        const stillAuthorized = !!skipper && (await canSkipFinalApproval(skipper.id, skipper.role, skipper.customRoleId, dept.departmentId));
        if (!stillAuthorized) {
          throw new AdminAbort({
            code: "invalid_input",
            field: "departmentId",
            message:
              "Final Approval was skipped at submission under the requester's right for the current department, which does not extend to the new one. The request can't be moved while that skip is pending — it would bypass the new department's Final Approval.",
          });
        }
      }
    }
    // (2) Approval obligations / notifications. Final-stage eligibility is
    // always evaluated live against request.departmentId (decideApproval,
    // the Awaiting tab, Project setup, the setup reminder), so the move
    // itself transfers responsibility. What would otherwise linger are the
    // OLD department's actionable notifications ("awaiting your approval" /
    // "ready for Project Creation" / setup reminder) for users who are not
    // also eligible in the new department: they're marked read here (never
    // deleted) and those users are told no action is needed.
    const actionableTitles =
      r.status === "PENDING_APPROVAL"
        ? ["New Project Request awaiting your approval"]
        : r.status === "APPROVED"
        ? ["Project Request approved — ready for Project Creation", setupReminderTitle()]
        : [];
    let withdrawnFor: string[] = [];
    // Users eligible in BOTH departments keep their existing actionable
    // notification and are not notified a second time.
    let alreadyNotified: string[] = [];
    if (departmentChanged && actionableTitles.length > 0) {
      const [oldEligible, newEligible] = await Promise.all([getEligibleApproverUserIds(r.departmentId), getEligibleApproverUserIds(dept.departmentId)]);
      alreadyNotified = oldEligible;
      const stillEligible = new Set(newEligible);
      withdrawnFor = [...new Set(oldEligible)].filter((u) => !stillEligible.has(u));
      if (withdrawnFor.length > 0) {
        await tx.notification.updateMany({
          where: { userId: { in: withdrawnFor }, link: `/project-requests/${requestId}`, title: { in: actionableTitles }, isRead: false },
          data: { isRead: true },
        });
      }
    }
    const detailsChanged = (Object.keys(next) as (keyof typeof next)[]).some((k) => next[k] !== before[k]);
    if (!departmentChanged && !detailsChanged) throw new AdminAbort({ code: "no_changes" });

    await tx.projectRequest.update({ where: { id: requestId }, data: { ...next, departmentId: dept.departmentId } });
    // The final decision (if any) is carried over UNCHANGED — recorded on
    // both sides so the trail shows it was made under the previous department.
    const finalDecision = { approverId: r.approverId, approvedAt: r.approvedAt?.toISOString() ?? null };
    await audit(
      tx,
      requestId,
      adminId,
      "DETAILS_EDITED",
      input.reason,
      { ...workflowState(r), ...before, finalDecision },
      { ...workflowState(r), departmentId: dept.departmentId, ...next, finalDecision, ...(withdrawnFor.length > 0 ? { actionableNotificationsWithdrawnFor: withdrawnFor } : {}) }
    );

    const after: PostCommit[] = [];
    if (r.requesterId) {
      const requesterId = r.requesterId;
      after.push(() =>
        createInAppNotification({
          userId: requesterId,
          title: "Project Request updated by an administrator",
          body: `Your Project Request "${next.title}" was updated by an administrator.`,
          link: `/project-requests/${requestId}`,
        })
      );
    }
    // A moved request becomes the NEW department's responsibility: tell its
    // approvers if they now have something to act on (same notifications the
    // normal workflow sends at that stage).
    if (departmentChanged && r.status === "PENDING_APPROVAL") after.push(() => notifyEligibleApproversOfSubmission(dept.departmentId, requestId, next.title, alreadyNotified));
    if (departmentChanged && r.status === "APPROVED") after.push(() => notifyEligibleApproversReadyForProjectCreation(dept.departmentId, requestId, next.title, alreadyNotified));
    if (withdrawnFor.length > 0) {
      after.push(() =>
        Promise.all(
          withdrawnFor.map((userId) =>
            createInAppNotification({
              userId,
              title: "Project Request moved to another department",
              body: `An administrator moved the Project Request "${next.title}" to another department — no action is needed from you anymore.`,
              link: null,
            })
          )
        ).then(() => undefined)
      );
    }
    return after;
  });
}

// ── Reassign intermediate approvers ──

export async function adminReassignIntermediateApprovers(requestId: string, adminId: string, approverIds: string[], reason: string): Promise<AdminActionResult> {
  return runAdminAction(requestId, adminId, async (tx) => {
    const r = await lockAndLoad(tx, requestId);
    requireStage(adminActionAvailability(r, adminId).reassignIntermediate, r, "Intermediate approvers can only be reassigned while the request awaits Intermediate Approval.");

    const users = await tx.user.findMany({ where: { id: { in: approverIds } }, select: { id: true, isActive: true } });
    if (users.length !== approverIds.length || users.some((u) => !u.isActive)) {
      throw new AdminAbort({ code: "invalid_input", field: "approverIds", message: "Every intermediate approver must be an active user." });
    }
    if (r.requesterId && approverIds.includes(r.requesterId)) {
      throw new AdminAbort({ code: "invalid_input", field: "approverIds", message: "The requester cannot approve their own request." });
    }
    const byApprover = new Map(r.intermediateApprovers.map((a) => [a.approverId, a]));
    const decided = approverIds.filter((id) => {
      const s = byApprover.get(id)?.status;
      return s === "APPROVED" || s === "REJECTED";
    });
    if (decided.length > 0) {
      throw new AdminAbort({ code: "invalid_input", field: "approverIds", message: "An approver who already decided cannot be reassigned — their decision is preserved as-is." });
    }

    const wanted = new Set(approverIds);
    const toRemove = r.intermediateApprovers.filter((a) => a.status === "PENDING" && !wanted.has(a.approverId));
    const toReinstate = r.intermediateApprovers.filter((a) => (a.status === "REMOVED" || a.status === "OVERRIDDEN") && wanted.has(a.approverId));
    const toAdd = approverIds.filter((id) => !byApprover.has(id));
    if (toRemove.length === 0 && toReinstate.length === 0 && toAdd.length === 0) throw new AdminAbort({ code: "no_changes" });

    if (toRemove.length > 0) {
      await tx.projectRequestIntermediateApprover.updateMany({ where: { id: { in: toRemove.map((a) => a.id) }, status: "PENDING" }, data: { status: "REMOVED" } });
    }
    if (toReinstate.length > 0) {
      await tx.projectRequestIntermediateApprover.updateMany({ where: { id: { in: toReinstate.map((a) => a.id) } }, data: { status: "PENDING", decidedAt: null, businessAssessment: null } });
    }
    if (toAdd.length > 0) {
      await tx.projectRequestIntermediateApprover.createMany({ data: toAdd.map((approverId) => ({ projectRequestId: requestId, approverId })) });
    }
    const resulting = await tx.projectRequestIntermediateApprover.findMany({ where: { projectRequestId: requestId }, select: { approverId: true, status: true }, orderBy: { createdAt: "asc" } });
    await audit(tx, requestId, adminId, "INTERMEDIATE_APPROVERS_REASSIGNED", reason, workflowState(r), { ...workflowState(r), intermediateApprovers: resulting });

    const newlyObligated = [...toAdd, ...toReinstate.map((a) => a.approverId)];
    const removedIds = toRemove.map((a) => a.approverId);
    return [
      () => notifyIntermediateApprovers(requestId, r.title, newlyObligated),
      () =>
        Promise.all(
          removedIds.map((userId) =>
            createInAppNotification({
              userId,
              title: "Intermediate approval no longer needed from you",
              body: `An administrator reassigned the intermediate approval of the Project Request "${r.title}" — no action is needed from you anymore.`,
              link: `/project-requests/${requestId}`,
            })
          )
        ).then(() => undefined),
    ];
  });
}

// ── Intermediate stage: Administrative Override (approve / reject) and skip ──

async function closeOutstandingIntermediate(tx: Prisma.TransactionClient, r: LockedRequest) {
  await tx.projectRequestIntermediateApprover.updateMany({ where: { projectRequestId: r.id, status: "PENDING" }, data: { status: "OVERRIDDEN" } });
  return r.intermediateApprovers.filter((a) => a.status === "PENDING").map((a) => a.approverId);
}

function notifySupersededApprovers(ids: string[], requestId: string, title: string): PostCommit {
  return () =>
    Promise.all(
      ids.map((userId) =>
        createInAppNotification({
          userId,
          title: "Intermediate approval completed by an administrator",
          body: `An administrator completed the intermediate approval of the Project Request "${title}" (Administrative Override) — no action is needed from you anymore.`,
          link: `/project-requests/${requestId}`,
        })
      )
    ).then(() => undefined);
}

async function resultingWorkflow(tx: Prisma.TransactionClient, requestId: string) {
  const r = await tx.projectRequest.findUniqueOrThrow({ where: { id: requestId }, select: lockedSelect });
  return workflowState(r);
}

export async function adminOverrideIntermediate(requestId: string, adminId: string, decision: "approve" | "reject", reason: string): Promise<AdminActionResult> {
  return runAdminAction(requestId, adminId, async (tx) => {
    const r = await lockAndLoad(tx, requestId);
    const avail = adminActionAvailability(r, adminId);
    if (r.status === "PENDING_INTERMEDIATE_APPROVAL" && !avail.overrideIntermediate) {
      throw new AdminAbort({ code: "invalid_input", field: "decision", message: "You are an assigned intermediate approver of this request — record your own decision instead of an override." });
    }
    requireStage(avail.overrideIntermediate, r, "This request is not awaiting Intermediate Approval.");
    const now = new Date();
    const superseded = await closeOutstandingIntermediate(tx, r);
    const after: PostCommit[] = [notifySupersededApprovers(superseded, requestId, r.title)];

    if (decision === "approve") {
      const completion: IntermediateStageCompletion | null = await completeIntermediateStageInTx(tx, requestId, now);
      if (!completion) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message: "This request is no longer awaiting Intermediate Approval." });
      after.push(() => dispatchIntermediateStageCompletion(completion));
    } else {
      const upd = await tx.projectRequest.updateMany({ where: { id: requestId, status: "PENDING_INTERMEDIATE_APPROVAL" }, data: { status: "REJECTED", rejectedAt: now } });
      if (upd.count === 0) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message: "This request is no longer awaiting Intermediate Approval." });
      if (r.requesterId) {
        const row = await tx.notification.create({
          data: {
            userId: r.requesterId,
            title: "Project Request rejected",
            body: `Your Project Request "${r.title}" was rejected during intermediate approval by an administrator (Administrative Override).`,
            link: `/project-requests/${requestId}`,
          },
        });
        after.push(() => dispatchCreatedNotification(row));
      }
    }
    await audit(tx, requestId, adminId, decision === "approve" ? "INTERMEDIATE_OVERRIDE_APPROVED" : "INTERMEDIATE_OVERRIDE_REJECTED", reason, workflowState(r), await resultingWorkflow(tx, requestId));
    return after;
  });
}

export async function adminSkipIntermediate(requestId: string, adminId: string, reason: string): Promise<AdminActionResult> {
  return runAdminAction(requestId, adminId, async (tx) => {
    const r = await lockAndLoad(tx, requestId);
    requireStage(adminActionAvailability(r, adminId).skipIntermediate, r, "This request is not awaiting Intermediate Approval.");
    const now = new Date();
    const superseded = await closeOutstandingIntermediate(tx, r);
    await tx.projectRequest.update({ where: { id: requestId }, data: { intermediateApprovalSkipReason: "ADMIN_OVERRIDE" } });
    const completion = await completeIntermediateStageInTx(tx, requestId, now);
    if (!completion) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message: "This request is no longer awaiting Intermediate Approval." });
    await audit(tx, requestId, adminId, "INTERMEDIATE_SKIPPED", reason, workflowState(r), await resultingWorkflow(tx, requestId));
    return [notifySupersededApprovers(superseded, requestId, r.title), () => dispatchIntermediateStageCompletion(completion)];
  });
}

// ── Final stage: skip ──

export async function adminSkipFinal(requestId: string, adminId: string, reason: string): Promise<AdminActionResult> {
  return runAdminAction(requestId, adminId, async (tx) => {
    const r = await lockAndLoad(tx, requestId);
    requireStage(adminActionAvailability(r, adminId).skipFinal, r, "Final Approval can only be skipped while the request is pending and Final Approval has not been skipped already.");
    const now = new Date();
    const skipped = { finalApprovalSkipped: true, finalApprovalSkippedById: adminId, finalApprovalSkippedAt: now };
    const after: PostCommit[] = [];
    if (r.status === "PENDING_APPROVAL") {
      // Final Approval was the CURRENT stage: skipping it completes the
      // workflow — APPROVED with no fabricated final approver/decision (same
      // shape as a submission-time skip), setup reminder scheduled.
      // Status-conditional, so a concurrent final decision can't both win.
      const upd = await tx.projectRequest.updateMany({ where: { id: requestId, status: "PENDING_APPROVAL", finalApprovalSkipped: false }, data: { ...skipped, status: "APPROVED" } });
      if (upd.count === 0) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message: "This request was decided in the meantime." });
      await scheduleSetupReminderInTx(tx, requestId, now);
      if (r.requesterId) {
        const row = await tx.notification.create({
          data: {
            userId: r.requesterId,
            title: "Project Request approved",
            body: `Your Project Request "${r.title}" was approved (Final Approval was skipped by an administrator).`,
            link: `/project-requests/${requestId}`,
          },
        });
        after.push(() => dispatchCreatedNotification(row));
      }
      after.push(async () => {
        const fresh = await prisma.projectRequest.findUnique({ where: { id: requestId }, select: { departmentId: true } });
        if (fresh?.departmentId) await notifyEligibleApproversReadyForProjectCreation(fresh.departmentId, requestId, r.title);
      });
    } else {
      // Still in Intermediate Approval: the request will go straight to
      // APPROVED when that stage completes (completeIntermediateStageInTx
      // reads this flag under the same lock).
      const upd = await tx.projectRequest.updateMany({ where: { id: requestId, status: "PENDING_INTERMEDIATE_APPROVAL", finalApprovalSkipped: false }, data: skipped });
      if (upd.count === 0) throw new AdminAbort({ code: "invalid_status", currentStatus: r.status, message: "This request changed in the meantime." });
    }
    await audit(tx, requestId, adminId, "FINAL_SKIPPED", reason, workflowState(r), await resultingWorkflow(tx, requestId));
    return after;
  });
}
