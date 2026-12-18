import { PrismaClient, Role, AuthProvider, ProjectStatus, ActivityStatus, ActivityPriority, DepartmentRole, RoleScope } from "@prisma/client";
import bcrypt from "bcryptjs";
import {
  DEPARTMENT_ROLE_LABELS,
  DEPARTMENT_ROLE_DESCRIPTIONS,
  DEPARTMENT_ROLE_OPTIONS,
} from "@/lib/services/department-role-translation";
import {
  STARTER_CATEGORIES,
  STARTER_PRIORITIES,
  STARTER_STATUSES,
  ensureCategoryForDepartment,
  ensurePriorityForDepartment,
  ensureStatusForDepartment,
  ensureActivityProgressConfigForDepartment,
  ensureStatusAndPriorityConfigForDepartment,
} from "@/lib/services/config-starter-data";
import { checkAllDepartmentsConfigHealth } from "@/lib/services/config-health";
import { ensureMergedStatusForDepartment } from "@/lib/services/ticket-merge-status";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { mutateMemberships } from "@/lib/services/membership/membership-service";

const prisma = new PrismaClient();

// ─── Permissions definition ───────────────────────────────────────────────────

const PERMISSIONS = [
  // Activities
  { key: "activity.view", description: "View activities", module: "activities" },
  { key: "activity.create", description: "Create activities", module: "activities" },
  { key: "activity.edit", description: "Edit activities", module: "activities" },
  { key: "activity.delete", description: "Delete activities", module: "activities" },
  { key: "activity.assign", description: "Assign activities to users", module: "activities" },
  { key: "activity.assignable", description: "Can be assigned to activities", module: "activities" },
  // Dependencies are a GLOBAL, cross-department relation between two
  // Activities (no departmentId of their own — see ActivityDependency in
  // prisma/schema.prisma) — same "global-only, system administration"
  // rationale as taskType.manage/projectExpenseType.manage below, not a
  // per-entity hasEffectiveEntityPermission check. Was previously a bare
  // isAdmin(role) check in app/api/dependencies/**; this makes it
  // delegable to a custom (GLOBAL-scope) role instead of hardcoded to
  // Role.ADMIN only.
  { key: "activity.dependency.manage", description: "Create and delete dependencies between activities", module: "activities" },
  { key: "activity.department.manage", description: "Manage Department Belongs to and Implemented by assignments for Activities the user is authorized to edit.", module: "activities" },
  // Organization-wide SCOPE (lib/global-scope-permissions.ts): GLOBAL-role-only,
  // widens WHERE the role's own action keys apply, never WHAT it may do.
  { key: "activity.scope.all", description: "All Departments & Companies (Activities scope) — lets this global role use its own Activity permissions (view, create, edit, delete, assign, dependencies, Resource Planning) in every Department without membership. Grants no action by itself.", module: "activities" },
  // Projects
  { key: "project.view", description: "View projects", module: "projects" },
  { key: "project.create", description: "Create projects", module: "projects" },
  { key: "project.edit", description: "Edit projects", module: "projects" },
  // Knowledge Base management (docs/knowledge-base.md). Reading PUBLISHED
  // content needs no permission at all (every active authenticated user).
  // Granted to ADMIN only (NEW_PERMISSION_DEFAULT_GRANTS below); the owner
  // enables them per role. manageCategories/import/viewAnalytics are
  // GLOBAL-only (lib/global-scope-permissions.ts).
  { key: "knowledgeBase.create", description: "Create Knowledge Base documents, articles and FAQs (drafts).", module: "knowledgeBase" },
  { key: "knowledgeBase.edit", description: "Edit Knowledge Base drafts and create new versions of published items.", module: "knowledgeBase" },
  { key: "knowledgeBase.review", description: "Review submitted Knowledge Base versions and return them for changes.", module: "knowledgeBase" },
  { key: "knowledgeBase.publish", description: "Publish Knowledge Base versions.", module: "knowledgeBase" },
  { key: "knowledgeBase.archive", description: "Archive and restore Knowledge Base items.", module: "knowledgeBase" },
  { key: "knowledgeBase.manageCategories", description: "Manage the Knowledge Base category catalogue (global).", module: "knowledgeBase" },
  { key: "knowledgeBase.manageMappings", description: "Manage Knowledge Base to Ticket Category associations.", module: "knowledgeBase" },
  { key: "knowledgeBase.import", description: "Import Knowledge Base document collections (global).", module: "knowledgeBase" },
  { key: "knowledgeBase.linkTicket", description: "Link and unlink Knowledge Base items to/from Tickets the user can access.", module: "knowledgeBase" },
  { key: "knowledgeBase.viewAnalytics", description: "View Knowledge Base usage analytics (global).", module: "knowledgeBase" },
  { key: "project.department.manage", description: "Manage Department Belongs to and Implemented by assignments for Projects the user is authorized to edit.", module: "projects" },
  { key: "project.delete", description: "Delete projects", module: "projects" },
  { key: "project.assignable", description: "Can be assigned to projects", module: "projects" },
  { key: "project.scope.all", description: "All Departments & Companies (Projects scope) — lets this global role use its own Project permissions (view, create, edit, delete) in every Department without membership. Grants no action by itself.", module: "projects" },
  // Department-scoped Project Management Visibility (read-only): each is
  // effective ONLY together with an explicit per-user Department grant
  // (ProjectManagementDepartmentGrant, managed in User Management →
  // Project Management Access); without a grant it adds nothing, and it
  // never covers every Department. Also created by migration
  // 20261223090000_project_management_visibility_grants; not granted to any
  // non-privileged role.
  { key: "project.view.belongsTo", description: "View Projects by Owning Department", module: "projects" },
  { key: "project.view.implementedBy", description: "View Projects by Implementing Department", module: "projects" },
  { key: "activity.view.belongsTo", description: "View Activities by Owning Department", module: "activities" },
  { key: "activity.view.implementedBy", description: "View Activities by Implementing Department", module: "activities" },
  // A capability gate for the Gantt UI itself (Project Gantt / Activity
  // Gantt) — NOT a replacement for the underlying project.view/
  // activity.view checks those pages still independently require, and NOT
  // a data-scoping mechanism of its own (buildProjectListWhere/
  // buildActivityListWhere are completely unaffected — see
  // app/(main)/projects/gantt/page.tsx and app/(main)/activities/gantt/
  // page.tsx). Seeded onto every role that already had implicit Gantt
  // reachability via project.view/activity.view (see
  // NEW_PERMISSION_DEFAULT_GRANTS below) so introducing this key is a
  // behavior-preserving no-op today, while making "can see the Gantt view"
  // an independently revocable admin toggle going forward.
  { key: "gantt.view", description: "View Gantt timelines", module: "projects" },
  // Read-only aggregation of project/activity assignment data by agent — see
  // app/(main)/projects/resource-planning/page.tsx. Granted alongside
  // project.view + activity.view since it's a view over exactly that data,
  // not a new capability of its own.
  { key: "resourcePlanning.view", description: "View the resource planning timeline", module: "projects" },
  // Administration -> Project Statuses (ONE global set for every Workspace).
  // GLOBAL-only (see GLOBAL_ONLY_PERMISSION_KEYS); ADMIN-only by default.
  // Never needed to view Projects or to change a Project's status (those
  // stay project.view / project.edit). Also created by migration
  // 20261206090000_project_status_manage_permission.
  { key: "projectStatus.manage", description: "Manage Project Statuses", module: "projects" },
  // Project Request Form — a separate business workflow from Project itself
  // (see prisma/schema.prisma's ProjectRequest model doc comment). Gates the
  // FINAL approval stage (PENDING_APPROVAL -> APPROVED/REJECTED) — reaching
  // PENDING_APPROVAL at all already requires the intermediate stage below
  // to have been unanimously approved first. Checked via
  // hasEffectiveEntityPermission against each request's own departmentId
  // (global grant -> every department; department-scoped grant -> that
  // department only), same union project.edit/gantt.view already use — any
  // user holding this for a request's department may decide it. New
  // feature: seeded ADMIN-only by default (see ROLE_PERMISSIONS/
  // NEW_PERMISSION_DEFAULT_GRANTS below) — deliberately NOT backfilled onto
  // any manager/agent role or existing custom role.
  // Description explicitly names both outcomes: this key gates BOTH the
  // Approve AND the Reject/decline action — a single permission check before
  // the decision branches (see decideApproval in
  // lib/services/project-request-service.ts), never a separate
  // decline-only permission.
  { key: "projectRequest.approve", description: "Give final approval or rejection on Project Requests", module: "projectRequests" },
  { key: "projectRequest.scope.all", description: "All Departments & Companies (Project Requests scope) — read every Project Request (list, history, details) across all Departments. Approval, rejection and Project creation still require Final Approval.", module: "projectRequests" },
  // The INTERMEDIATE stage, ahead of projectRequest.approve above — NOT
  // department-scoped and NOT tied to org-chart management in any way
  // (deliberately: an earlier design used the org hierarchy's manager
  // relationship here and it fail-closed real users with no manager set;
  // this one doesn't). Holding this permission is necessary but NOT
  // sufficient to decide any given request — the requester must ALSO have
  // explicitly selected that specific user as one of THIS request's own
  // intermediate approvers at submission time (see
  // ProjectRequestIntermediateApprover) — checked via
  // decideIntermediateApproval, never inferred from this permission alone.
  // Seeded ADMIN-only by default, same as projectRequest.approve — never
  // auto-granted to every user/manager/existing custom role.
  { key: "projectRequest.intermediateApprove", description: "Be selectable as an intermediate approver on Project Requests, and decide requests where assigned", module: "projectRequests" },
  // Lets the REQUESTER'S OWN submission skip the entire intermediate stage
  // above — never inferred from job title, Director role, or SQLGeneral
  // hierarchy position; purely an explicit admin grant (see
  // hasExplicitSkipIntermediateApprovalGrant in lib/services/project-
  // request-approver-eligibility-service.ts — global grant -> every
  // department; department-scoped grant -> that department only, same
  // union projectRequest.approve/project.edit/gantt.view already use for
  // the SCOPE shape). DELIBERATELY DIFFERENT from every other permission
  // in this codebase in one specific way: the check NEVER bypasses for
  // Role.ADMIN (hasPermission's own unconditional shortcut) or for any
  // canViewAllDepartments role such as DIRECTOR (canActOnEntity's own
  // shortcut) — this key has ZERO default RolePermission rows, not even
  // ADMIN's usual cosmetic one, because for THIS key that row would be a
  // REAL, operative grant (not cosmetic) once the bypass-free check reads
  // it. Confirmed by this exact codebase's own pre-existing fixtures (an
  // ADMIN-role requester with a real SQLGeneral manager chain is expected
  // to still go through the normal intermediate-approval flow like anyone
  // else — see test-project-request-department-eligibility.ts's
  // managerlessAdmin). When held, SQLGeneral identity/manager-chain
  // validation and intermediate-approver selection are bypassed ENTIRELY —
  // the request goes straight to PENDING_APPROVAL (Final Approval), with
  // ProjectRequest.intermediateApprovalSkipReason recorded as
  // PERMISSION_BYPASS for audit.
  // RETIRED (migration 20261127090000): every requester may now opt out of
  // Intermediate Approval at submission, so this permission is no longer
  // enforced. Kept (never deleted) for existing grants/audit.
  { key: "projectRequest.skipIntermediateApproval", description: "Retired — no longer enforced. Every requester can now choose to skip Intermediate Approval when submitting a Project Request.", module: "projectRequests" },
  // Skip Final Approval at submission, evaluated for the request's target
  // department (Global or Department scope). Registered only — never granted
  // to any role by default; administrators assign it explicitly.
  { key: "projectRequest.skipFinalApproval", description: "Skip Final Approval — Allows users to bypass the final approval stage when creating a Project Request.", module: "projectRequests" },
  // Phase 3 — the privileged Historical Import mechanism (see
  // createHistoricalProjectRequest in lib/services/project-request-
  // historical-import-service.ts and POST /api/admin/project-requests/
  // historical-import). Seeded with NO default RolePermission rows (same
  // "ADMIN-only via hasPermission's own unconditional role===ADMIN
  // shortcut, never auto-granted to any custom role" convention as
  // projectRequest.approve/intermediateApprove above) — never implied by
  // projectRequest.approve or any other Project Request permission.
  { key: "projectRequest.historicalImport", description: "Create Historical Import Project Requests (bulk/legacy data import of existing external Projects)", module: "projectRequests" },
  // Goals
  { key: "goal.view", description: "View yearly goals", module: "goals" },
  { key: "goal.create", description: "Create yearly goals", module: "goals" },
  { key: "goal.edit", description: "Edit yearly goals", module: "goals" },
  { key: "goal.delete", description: "Delete yearly goals", module: "goals" },
  // Tickets
  { key: "ticket.view", description: "View tickets", module: "tickets" },
  { key: "ticket.create", description: "Create tickets", module: "tickets" },
  { key: "ticket.reply", description: "Reply to tickets", module: "tickets" },
  { key: "ticket.internalNote", description: "Add internal notes", module: "tickets" },
  { key: "ticket.assign", description: "Assign tickets to agents", module: "tickets" },
  { key: "ticket.changeStatus", description: "Change ticket status", module: "tickets" },
  { key: "ticket.assignable", description: "Can be assigned to tickets", module: "tickets" },
  // Ticket-only: moving a ticket to a different Department/SubDepartment
  // (never Project/Activity — those keep their existing department-move
  // permission checks unchanged) and opting a ticket into department-/
  // subdepartment-wide visibility. See canViewTicket/buildTicketListWhere in
  // department-scope-service.ts.
  { key: "ticket.department.change", description: "Change a ticket's department/sub-department", module: "tickets" },
  { key: "ticket.share.department", description: "Share a ticket with the whole department", module: "tickets" },
  { key: "ticket.share.subdepartment", description: "Share a ticket with the whole sub-department", module: "tickets" },
  // Previously a hardcoded `role === Role.ADMIN` check in both
  // app/api/tickets/route.ts (create) and app/api/tickets/[id]/route.ts
  // (PATCH) — never routed through hasPermission/RolePermission at all, so
  // no role (built-in or custom) could ever be granted it except by being
  // global System Admin. Now a real, independently-grantable permission,
  // checked the same way ticket.reply/ticket.internalNote/ticket.share.*
  // already are (global hasPermission, not department-scoped — matching
  // this exact route's own established mix for these "admin-adjacent"
  // ticket actions). Seeded ADMIN-only by default (see ROLE_PERMISSIONS/
  // NEW_PERMISSION_DEFAULT_GRANTS below) so introducing this key is a
  // behavior-preserving no-op today; an administrator can grant it to any
  // other role via /admin/roles going forward.
  { key: "ticket.linkProjectActivity", description: "Link a ticket to a Project or Activity", module: "tickets" },
  // Standalone edits of the manual Resolution Time (Ticket.
  // resolutionTimeMinutes) — department-scoped (hasEffectiveEntityPermission
  // against the ticket's own department). Submitting a duration as part of
  // resolving only needs ticket.changeStatus. Also created by migration
  // 20261130090000_ticket_resolution_time.
  { key: "ticket.resolutionTime.edit", description: "Edit a ticket's recorded resolution time", module: "tickets" },
  // Distinct from ticket.view: ticket.view alone only ever grants a user
  // their OWN tickets (requested/assigned/shared-with) — this key is what
  // additionally grants the full department ticket list ("All Tickets").
  // See splitTicketViewScope/hasAnyFullTicketView in
  // department-scope-service.ts, the sole place this key is consulted.
  { key: "ticket.view.all", description: "View the full department ticket list, not just your own", module: "tickets" },
  // Gates the dedicated "Closed Tickets" archive view (resolved/closed/
  // cancelled tickets) — separate from ticket.view so a role can see the
  // active queue without also seeing the historical archive, or vice versa.
  { key: "ticket.closed.view", description: "View closed, resolved, and cancelled tickets", module: "tickets" },
  // Pending Tickets (Department Email -> Pending review flow) — see
  // lib/services/pending-ticket-service.ts. Distinct from ticket.view/create:
  // a pending row is never a real Ticket, so seeing/acting on it needs its
  // own gate rather than reusing ticket.* (which would also expose it via
  // any code path that just checks ticket.view).
  { key: "ticket.pending.view", description: "View pending tickets awaiting review", module: "tickets" },
  { key: "ticket.pending.accept", description: "Accept a pending ticket into a real ticket", module: "tickets" },
  { key: "ticket.pending.reject", description: "Reject/discard a pending ticket", module: "tickets" },
  // Create Tickets to Own Department — without it, a user can no longer
  // address a ticket (web form / authenticated API) to any department they
  // hold an active DepartmentMembership in; ADMIN/DIRECTOR are unrestricted.
  // Inbound email ticket creation is never affected. See
  // lib/services/own-department-ticket-rule.ts. Also created by migration
  // 20261222090000_ticket_merge; not granted to any non-privileged role.
  { key: "ticket.createOwnDepartment", description: "Create Tickets to Own Department", module: "tickets" },
  // Ticket Merge (lib/services/ticket-merge-service.ts) — department-scoped.
  // Never grants access to a ticket by itself. Same migration; not granted
  // to any non-privileged role.
  { key: "ticket.merge", description: "Merge Tickets", module: "tickets" },
  // Admin
  { key: "admin.access", description: "Access admin panel", module: "admin" },
  { key: "user.manage", description: "Manage users", module: "admin" },
  { key: "role.manage", description: "Manage roles and permissions", module: "admin" },
  // External Integrations — create/edit/rotate-key/disable ExternalIntegration
  // rows (see app/(main)/admin/integrations and app/api/admin/integrations).
  // Administrator-only in practice today (no admin UI exposes granting this
  // to a custom role yet), but seeded as a real permission key rather than a
  // hardcoded role check so it fits the existing custom-role architecture.
  { key: "integration.manage", description: "Manage external integrations and their API keys", module: "admin" },
  // Activity Task Types are global reference data (not department-scoped) —
  // same GLOBAL-only tier as user.manage/role.manage (see
  // GLOBAL_ONLY_PERMISSION_KEYS in
  // app/api/admin/roles/[id]/permissions/[permId]/route.ts and
  // app/(main)/admin/roles/page.tsx). Administrator-only in practice today,
  // same rationale as integration.manage above.
  { key: "taskType.manage", description: "Create, edit, and delete Task Sub Types (global reference data)", module: "admin" },
  // Project Request Types / Project Expense Types — same GLOBAL reference-data
  // tier as taskType.manage immediately above (global, not department-scoped;
  // same GLOBAL_ONLY_PERMISSION_KEYS gate in both files it references). Each
  // was previously authorized by the generic admin.access permission; these
  // give each its own independently-grantable `.manage` key instead, same
  // normalization taskType.manage itself already received. Administrator-only
  // in practice today, same rationale as taskType.manage.
  { key: "projectRequestType.manage", description: "Create, edit, and delete Task Types (a global Activity classification)", module: "admin" },
  { key: "projectExpenseType.manage", description: "Create, edit, and delete Project Expense Types", module: "admin" },
  // Administration -> Project Parent (global groupings of Projects). GLOBAL-
  // only, same tier as projectExpenseType.manage; ADMIN-only by default.
  // Also created by migration 20261204090000_project_parent_manage_permission.
  { key: "projectParent.manage", description: "Create, edit, and delete Project Parents and link Projects to them", module: "admin" },
  // Project Feedback — GLOBAL-only review capability, same tier as
  // taskType.manage above (see GLOBAL_ONLY_PERMISSION_KEYS in
  // app/api/admin/roles/[id]/permissions/[permId]/route.ts and
  // app/(main)/admin/roles/page.tsx). Gates ONLY the Administration ->
  // Feedback review surface (list/view) — it never grants the ability to
  // submit feedback; that is restricted server-side to the original
  // Project Request requester regardless of any permission a reviewer
  // holds (see POST /api/projects/[id]/feedback). Administrator-only in
  // practice today, same rationale as taskType.manage.
  // Now gates read-only review of ALL Project Feedback (list, per-Project
  // review, individual evaluation and their read-only APIs) across every
  // Company / Department / Workspace — never Project access, never
  // submit/edit/delete. Description also synced to existing databases by
  // migration 20261210090000_project_feedback_view_description.
  { key: "projectFeedback.view", description: "View All Project Feedback", module: "admin" },
  // Department (Phase 3) — department-scoped admin capabilities, granted via
  // DepartmentRole membership rather than the global Role/CustomRole system.
  { key: "department.view", description: "View department details", module: "department" },
  { key: "department.manageSettings", description: "Edit department settings and categories", module: "department" },
  // Kept seeded/available even though department.user.assign/unassign below
  // are now the literal gate on the member add/remove routes — nothing else
  // currently depends on this key being removed.
  { key: "department.manageMembers", description: "Manage department memberships", module: "department" },
  { key: "department.create", description: "Create departments", module: "department" },
  { key: "department.update", description: "Edit department settings (structural — name/slug/active)", module: "department" },
  { key: "department.delete", description: "Delete or disable departments", module: "department" },
  // Company / Business Unit — the two levels above Department in the
  // organization hierarchy (Company -> BusinessUnit -> Department ->
  // SubDepartment). Global, structural admin actions, same shape as the
  // department.* keys above — Administrator bypasses hasPermission()
  // unconditionally either way.
  { key: "company.create", description: "Create companies", module: "company" },
  { key: "company.update", description: "Edit company name/domain", module: "company" },
  { key: "company.delete", description: "Delete a company (only if it has no business units or users)", module: "company" },
  { key: "businessUnit.create", description: "Create business units", module: "businessUnit" },
  { key: "businessUnit.update", description: "Edit business unit name/company", module: "businessUnit" },
  { key: "businessUnit.delete", description: "Delete a business unit (only if it has no departments/users/projects/activities)", module: "businessUnit" },
  { key: "department.user.assign", description: "Assign users to a department", module: "department" },
  { key: "department.user.unassign", description: "Remove users from a department", module: "department" },
  { key: "department.email.manage", description: "Set/change a department's inbound email address", module: "department" },
  // Sub-Department
  { key: "subdepartment.view", description: "View sub-departments", module: "subdepartment" },
  { key: "subdepartment.create", description: "Create sub-departments", module: "subdepartment" },
  { key: "subdepartment.update", description: "Edit sub-departments", module: "subdepartment" },
  { key: "subdepartment.delete", description: "Delete or disable sub-departments", module: "subdepartment" },
  { key: "subdepartment.user.assign", description: "Assign users to a sub-department", module: "subdepartment" },
  { key: "subdepartment.user.unassign", description: "Remove users from a sub-department", module: "subdepartment" },
  // Department Role management (CustomRole rows with scope DEPARTMENT/BOTH) —
  // distinct from role.manage, which already covers all roles (global and
  // department) unconditionally; these let an admin grant JUST department-role
  // management without granting full Roles & Permissions access.
  { key: "role.department.create", description: "Create department roles", module: "admin" },
  { key: "role.department.update", description: "Edit department role permissions", module: "admin" },
  { key: "role.department.delete", description: "Delete department roles", module: "admin" },
  // Ticket configuration — department-scoped create/edit/delete for
  // Categories/Priorities/Statuses/Cancel Reasons/SLA. Enforced via
  // requireDepartmentPermission/requireAnyDepartmentPermission (System Admin
  // bypasses, a department-scoped role needs the specific key for its own
  // department — see app/api/admin/{categories,priorities,statuses,
  // cancel-reasons,sla}/route.ts). Categories already existed and were
  // gated only by the blanket department.manageSettings key — category.manage
  // is additive here, checked via requireAnyDepartmentPermission(id,
  // ["category.manage", "department.manageSettings"]) so existing
  // installs/roles that already had department.manageSettings don't lose
  // category management the moment this ships.
  { key: "category.manage", description: "Create, edit and delete ticket categories", module: "ticketConfig" },
  // Granular create, additive on top of the blanket category.manage above —
  // matches the priority.create/status.create/cancelReason.create sibling
  // keys already below (each of those entities has independent
  // create/edit/delete keys; category never did, only the bundled
  // category.manage). Lets an admin grant JUST create capability without
  // also granting edit — category.edit was deliberately NOT introduced
  // (editing stays gated by category.manage alone, unchanged). Checked as
  // an OR alongside category.manage/department.manageSettings in the POST
  // handler, never a replacement for either.
  { key: "category.create", description: "Create ticket categories", module: "ticketConfig" },
  // Granular delete, additive on top of the blanket category.manage above —
  // lets an admin grant JUST delete capability (e.g. to a role that should
  // clean up unused categories but not create/edit them) without also
  // granting full category.manage. Checked as an OR alongside
  // category.manage/department.manageSettings in the DELETE handler, never
  // a replacement for either.
  { key: "category.delete", description: "Delete/deactivate ticket categories", module: "ticketConfig" },
  { key: "priority.create", description: "Create ticket priorities", module: "ticketConfig" },
  { key: "priority.edit", description: "Edit ticket priorities", module: "ticketConfig" },
  { key: "priority.delete", description: "Delete/deactivate ticket priorities", module: "ticketConfig" },
  { key: "status.create", description: "Create ticket statuses", module: "ticketConfig" },
  { key: "status.edit", description: "Edit ticket statuses", module: "ticketConfig" },
  { key: "status.delete", description: "Delete/deactivate ticket statuses", module: "ticketConfig" },
  { key: "cancelReason.create", description: "Create ticket cancel reasons", module: "ticketConfig" },
  { key: "cancelReason.edit", description: "Edit ticket cancel reasons", module: "ticketConfig" },
  { key: "cancelReason.delete", description: "Delete/deactivate ticket cancel reasons", module: "ticketConfig" },
  { key: "sla.create", description: "Create a department's SLA policy for a priority", module: "ticketConfig" },
  { key: "sla.edit", description: "Edit SLA response/resolution hours", module: "ticketConfig" },
  { key: "sla.delete", description: "Remove a department's SLA policy override", module: "ticketConfig" },
  { key: "activityProgress.create", description: "Add a status row to this department's activity progress mapping", module: "ticketConfig" },
  { key: "activityProgress.edit", description: "Edit this department's status->progress% mapping for activities", module: "ticketConfig" },
  { key: "activityProgress.delete", description: "Remove a status row from this department's activity progress mapping", module: "ticketConfig" },
  // Organization sync/visualization — see lib/services/organization-sync-orchestrator.ts
  // and app/(main)/admin/organization/page.tsx. Trigger stays Administrator-only
  // (ADMIN bypasses hasPermission() anyway); tree.view is the finer-grained
  // key a custom role can be granted for full-org visibility without
  // granting the ability to kick off a Graph sync run — canViewAllDepartments
  // (Admin/Director) already grants tree.view implicitly, see
  // lib/services/organization-scope-service.ts.
  { key: "organization.sync", description: "Trigger a full/incremental Microsoft organization sync", module: "organization" },
  { key: "organization.tree.view", description: "View the full organization department/people tree (beyond one's own slice)", module: "organization" },
  // SQLGeneral per-user Organization Sync explicit refresh ("Sync N"/"Sync
  // All") — see app/api/admin/sqlgeneral-user-sync/route.ts and
  // lib/services/sqlgeneral-user-sync-service.ts. Distinct from
  // organization.sync (Microsoft Graph): the two sources are independent,
  // so this is its own permission rather than reusing that key.
  { key: "organization.sqlgeneralSync", description: "Trigger a manual SQLGeneral per-user organization-sync refresh", module: "organization" },
];

// Every new permission key introduced above, grouped by the roleKey that
// should get it by default. Applied two ways below: (1) folded into
// ROLE_PERMISSIONS for roles seeded for the first time (fresh installs), and
// (2) via the always-runs, per-(roleKey, permissionKey)-pair idempotent loop
// near the bottom of this file, so an already-bootstrapped role on an
// existing database still picks up brand-new keys without any of its other
// (possibly admin-customized) permissions being touched.
const TICKET_CONFIG_PERMISSION_KEYS = [
  "category.manage", "category.create", "category.delete",
  "priority.create", "priority.edit", "priority.delete",
  "status.create", "status.edit", "status.delete",
  "cancelReason.create", "cancelReason.edit", "cancelReason.delete",
  "sla.create", "sla.edit", "sla.delete",
  "activityProgress.create", "activityProgress.edit", "activityProgress.delete",
];

const ROLE_PERMISSIONS: Record<string, string[]> = {
  // Cosmetic only: Role.ADMIN unconditionally bypasses hasPermission before
  // this table is ever consulted (see lib/permissions.ts), so this entry
  // never gates actual admin access — it exists so the now-editable
  // Administrator matrix in /admin/roles starts fully checked instead of
  // empty. Only applied once, the first time ADMIN has zero RolePermission
  // rows (true today) — see the bootstrap-once guard below.
  ADMIN: PERMISSIONS.map((p) => p.key),
  IT_AGENT: [
    "activity.view", "activity.create", "activity.edit", "activity.assign", "activity.assignable",
    "project.view", "project.create", "project.edit", "resourcePlanning.view", "gantt.view",
    "goal.view",
    "ticket.view", "ticket.view.all", "ticket.create", "ticket.reply",
    "ticket.internalNote", "ticket.assign", "ticket.changeStatus", "ticket.assignable", "ticket.resolutionTime.edit",
    "ticket.share.department", "ticket.share.subdepartment",
    "ticket.pending.view", "ticket.pending.accept",
  ],
  // Shared roleKey: both the global Role.DEPARTMENT_MANAGER enum value and
  // the new DepartmentRole.DEPARTMENT_MANAGER value resolve permissions via
  // this same "DEPARTMENT_MANAGER" key (see hasDepartmentPermission in
  // lib/permissions.ts) — they mean the same thing, one set is enough.
  DEPARTMENT_MANAGER: [
    "activity.view", "activity.create", "activity.edit", "activity.assign", "activity.assignable",
    "project.view", "project.create", "project.edit", "project.assignable", "resourcePlanning.view", "gantt.view",
    "goal.view", "goal.create", "goal.edit",
    "ticket.view", "ticket.view.all", "ticket.create", "ticket.reply", "ticket.assignable",
    "ticket.department.change", "ticket.share.department", "ticket.share.subdepartment",
    "department.view", "department.user.assign", "department.user.unassign", "department.email.manage",
    "subdepartment.view", "subdepartment.create", "subdepartment.update", "subdepartment.delete",
    "subdepartment.user.assign", "subdepartment.user.unassign",
    "ticket.pending.view", "ticket.pending.accept", "ticket.pending.reject",
    ...TICKET_CONFIG_PERMISSION_KEYS,
  ],
  USER: [
    "activity.view", "gantt.view",
    "ticket.view", "ticket.create", "ticket.reply",
  ],
  // Cross-department oversight: sees and can start work in every department,
  // but never admin.*/user.manage/role.manage/department.manage* — those
  // stay Administrator-only. See canViewAllDepartments() in lib/permissions.ts.
  DIRECTOR: [
    "ticket.view", "ticket.view.all",
    "project.view", "project.create", "resourcePlanning.view", "gantt.view",
    "activity.view", "activity.create",
    "goal.view",
    "department.view", "subdepartment.view",
    "ticket.pending.view",
    // Cosmetic-consistency only, same rationale as ADMIN's integration.manage
    // grant below — canViewAllDepartments(DIRECTOR) already grants full-tree
    // visibility in code (lib/services/organization-scope-service.ts)
    // regardless of this row; seeded so /admin/roles shows it checked.
    "organization.tree.view",
  ],
  // ─── DepartmentRole keys (Phase 1 multi-department RBAC) ──────────────────
  // Full control of one department's projects/tickets/activities/goals.
  DEPARTMENT_ADMIN: [
    "activity.view", "activity.create", "activity.edit", "activity.delete", "activity.assign", "activity.assignable",
    "project.view", "project.create", "project.edit", "project.delete", "project.assignable", "resourcePlanning.view", "gantt.view",
    "goal.view", "goal.create", "goal.edit", "goal.delete",
    "ticket.view", "ticket.view.all", "ticket.create", "ticket.reply",
    "ticket.internalNote", "ticket.assign", "ticket.changeStatus", "ticket.assignable", "ticket.resolutionTime.edit",
    "ticket.department.change", "ticket.share.department", "ticket.share.subdepartment",
    "department.view", "department.manageSettings", "department.manageMembers", "department.email.manage",
    "department.user.assign", "department.user.unassign",
    "subdepartment.view", "subdepartment.create", "subdepartment.update", "subdepartment.delete",
    "subdepartment.user.assign", "subdepartment.user.unassign",
    "ticket.pending.view", "ticket.pending.accept", "ticket.pending.reject",
    ...TICKET_CONFIG_PERMISSION_KEYS,
  ],
  // Owns projects/Gantt within the department, not ticket triage or membership.
  // ticket.assignable stays off — a Project Manager isn't a ticket handler
  // by default (enable per-role from Roles & Permissions if a business needs it).
  PROJECT_MANAGER: [
    "activity.view", "activity.create", "activity.edit", "activity.assign", "activity.assignable",
    "project.view", "project.create", "project.edit", "project.assignable", "resourcePlanning.view", "gantt.view",
    "goal.view",
  ],
  // Works assigned tickets/activities — the department-scoped analog of the
  // global IT_AGENT role, so retrofitting department scoping onto ticket
  // actions doesn't regress what an agent can do (full ticket handling).
  // project.assignable stays off by default — an Agent/Assignee isn't a
  // project owner/member by default.
  AGENT_ASSIGNEE: [
    "activity.view", "activity.edit", "activity.assignable",
    "project.view", "resourcePlanning.view", "gantt.view",
    "ticket.view", "ticket.view.all", "ticket.create", "ticket.reply",
    "ticket.internalNote", "ticket.assign", "ticket.changeStatus", "ticket.assignable", "ticket.resolutionTime.edit",
    "ticket.share.department", "ticket.share.subdepartment",
    "ticket.pending.view", "ticket.pending.accept",
  ],
  // Creates and tracks own tickets within the department — deliberately
  // does NOT get ticket.view.all: this is the one built-in department role
  // that must stay own-tickets-only in the ticket list (see
  // splitTicketViewScope in department-scope-service.ts, the sole
  // consumer of ticket.view.all).
  REQUESTER: [
    "activity.view", "gantt.view",
    "ticket.view", "ticket.create", "ticket.reply",
  ],
  // Read-only.
  VIEWER: [
    "activity.view", "project.view", "goal.view", "ticket.view", "ticket.view.all", "gantt.view",
  ],
};

async function main() {
  // ─── Environment guards ────────────────────────────────────────────────────
  // ALLOW_MOCK_SEED=true  → allow mock/demo data even in production (explicit opt-in)
  const isProduction = process.env.NODE_ENV === "production";
  const allowMockSeed = process.env.ALLOW_MOCK_SEED === "true";

  console.log(`Seeding database... [env: ${process.env.NODE_ENV ?? "development"}]`);

  // ═══════════════════════════════════════════════════════════════════════════
  // BOOTSTRAP DATA — always runs in every environment including production.
  // This section contains ONLY required system/configuration records.
  // No fake users, no mock tickets, no demo projects.
  // ═══════════════════════════════════════════════════════════════════════════

  // Cancel Reasons — global (departmentId: null). Categories/Priorities/
  // Statuses were retired from this global pattern (see below, seeded
  // per-department instead) but Cancel Reasons stay global/shared.
  // Find-then-create (never upsert-by-id) matched on the real
  // (departmentId, name) natural key — see scripts/audit-and-dedupe-config.ts's
  // header comment for why an id-based upsert caused real duplicates before.
  const cancelReasons = [
    { name: "Duplicate", description: "Ticket is a duplicate of another" },
    { name: "Already Resolved", description: "The issue was already resolved before this ticket was processed" },
    { name: "Void Ticket", description: "Ticket is invalid or should not have been created" },
    { name: "User Request", description: "User requested cancellation" },
    { name: "Not an IT Issue", description: "Issue is outside IT scope" },
    { name: "Resolved by User", description: "User resolved the issue themselves" },
    { name: "Test Ticket", description: "Ticket was created for testing purposes" },
  ];

  for (const reason of cancelReasons) {
    const existing = await prisma.ticketCancelReason.findFirst({ where: { departmentId: null, name: reason.name } });
    if (!existing) await prisma.ticketCancelReason.create({ data: reason });
  }
  console.log("✓ Cancel reasons seeded");

  // Company
  const company = await prisma.company.upsert({
    where: { domain: "kinsen.gr" },
    update: {},
    create: { name: "Kinsen", domain: "kinsen.gr", normalizedName: normalizeCompanyName("Kinsen") },
  });
  console.log("✓ Company seeded");

  // Default Business Unit
  const defaultBU = await prisma.businessUnit.upsert({
    where: { id: "bu-default" },
    update: {},
    create: { id: "bu-default", name: "Information Technology", companyId: company.id },
  });

  // Same resolution chain as the "Monitored Mailbox" shown on
  // /admin/email and used by lib/microsoft-graph.ts — IT Department's
  // inboundEmail defaults to matching it, so mail arriving at the one
  // shared mailbox (the common case before any other department configures
  // its own distinct address) routes to IT Department's Pending Tickets
  // instead of landing unmatched/Admin-only. Never hardcoded independently.
  const supportMailbox = (process.env.GRAPH_USER_EMAIL || process.env.SUPPORT_EMAIL || "kinsenitsupport@kinsen.gr")
    .trim()
    .toLowerCase();

  // Default Departments
  const departments = [
    { id: "dept-it", name: "IT Department", slug: "it", inboundEmail: supportMailbox },
    { id: "dept-hr", name: "Human Resources", slug: "hr" },
    { id: "dept-finance", name: "Finance", slug: "finance" },
    { id: "dept-sales", name: "Sales", slug: "sales" },
    { id: "dept-operations", name: "Operations", slug: "operations" },
  ];

  for (const dept of departments) {
    await prisma.department.upsert({
      where: { id: dept.id },
      // inboundEmail is create-only, like the rest of this file's
      // non-destructive seeding convention — never re-applied on top of an
      // admin's later change (including clearing it back to null).
      update: { slug: dept.slug },
      create: { ...dept, businessUnitId: defaultBU.id },
    });
  }
  console.log("✓ Departments seeded");

  // Terminal-status (Project/Activity) + priority-order config — every
  // department must have a full row set (lib/status-terminal.ts and
  // lib/priority-config.ts treat a missing row as a real gap, never a
  // hardcoded-default fallback). createDepartment() seeds this for any
  // department created through the app; this seed script bypasses that
  // function (direct upsert, for idempotent re-seeding), so it seeds the
  // same rows itself. skipDuplicates makes this safe to re-run.
  for (const dept of departments) {
    await ensureStatusAndPriorityConfigForDepartment(prisma, dept.id);
  }
  console.log("✓ Status-terminal and priority-order config seeded");

  // Ticket Categories/Priorities/Statuses — fully department-owned, every
  // department gets its own independent copy of the same starter set (no
  // more global/shared departmentId:null rows — see the
  // 20260727_retire_global_config migration and scripts/retire-global-config.ts
  // for the one-time data migration that moved a pre-existing production DB
  // to this same shape). Uses the real (departmentId, name) natural key via
  // ensure*ForDepartment, never upsert-by-id — see scripts/audit-and-dedupe-config.ts's
  // header comment for why an id-based upsert caused real duplicates before.
  for (const dept of departments) {
    for (const category of STARTER_CATEGORIES) {
      await ensureCategoryForDepartment(prisma, dept.id, category);
    }
    for (const priority of STARTER_PRIORITIES) {
      await ensurePriorityForDepartment(prisma, dept.id, priority);
    }
    for (const status of STARTER_STATUSES) {
      await ensureStatusForDepartment(prisma, dept.id, status);
    }
    await ensureMergedStatusForDepartment(prisma, dept.id);
    await ensureActivityProgressConfigForDepartment(prisma, dept.id);
  }
  console.log("✓ Ticket categories/priorities/statuses seeded per department");
  console.log("✓ Activity progress-from-status config seeded per department");

  // Verifies the backfill above actually left every department fully
  // configured (every used ActivityStatus has one enabled progress row,
  // every active SLA priority has one policy row, no duplicates, valid
  // ranges, deterministic sort order) — logs loudly per department if not,
  // never silently. Idempotent (safe to run on every seed invocation).
  const healthResults = await checkAllDepartmentsConfigHealth(prisma, "seed");
  const unhealthyCount = healthResults.filter((r) => !r.healthy).length;
  console.log(unhealthyCount === 0
    ? "✓ Configuration completeness verified for all departments"
    : `⚠ Configuration completeness check found issues in ${unhealthyCount} department(s) — see [config-health] logs above`);

  // Microsoft Entra mapping examples — pure data, no code branches. These
  // are real, usable templates (not placeholders) demonstrating all three
  // mapping source types; add more via this table, never via new code.
  // `role` is the GLOBAL Role (matches /admin/roles) and `departmentRole` is
  // the DepartmentRole granted on the resulting DepartmentMembership — the
  // two are chosen independently (see lib/services/department-role-translation.ts).
  const microsoftMappings: {
    sourceType: "PROFILE_DEPARTMENT" | "ENTRA_GROUP" | "ENTRA_APP_ROLE";
    microsoftValue: string;
    departmentId: string;
    role: "ADMIN" | "IT_AGENT" | "DEPARTMENT_MANAGER" | "USER";
    departmentRole: DepartmentRole;
  }[] = [
    { sourceType: "ENTRA_GROUP", microsoftValue: "TicketApp - IT", departmentId: "dept-it", role: "DEPARTMENT_MANAGER", departmentRole: DepartmentRole.DEPARTMENT_MANAGER },
    { sourceType: "ENTRA_APP_ROLE", microsoftValue: "TicketApp.IT.Manager", departmentId: "dept-it", role: "DEPARTMENT_MANAGER", departmentRole: DepartmentRole.DEPARTMENT_MANAGER },
    { sourceType: "ENTRA_GROUP", microsoftValue: "TicketApp - Finance", departmentId: "dept-finance", role: "USER", departmentRole: DepartmentRole.REQUESTER },
    { sourceType: "PROFILE_DEPARTMENT", microsoftValue: "Human Resources", departmentId: "dept-hr", role: "USER", departmentRole: DepartmentRole.REQUESTER },
  ];

  // FIND-006 (docs/roadmap-handoff-register.md): canonical mapping identity
  // is (sourceType, domain, normalizedMicrosoftValue). None of these seed
  // examples use PROFILE_JOB_TITLE (the only domain-scoped sourceType — see
  // MicrosoftDepartmentMapping's own schema comment), so domain is always
  // the global "" sentinel and normalizedMicrosoftValue is an exact,
  // untouched copy of microsoftValue for every one of them.
  for (const mapping of microsoftMappings) {
    await prisma.microsoftDepartmentMapping.upsert({
      where: {
        sourceType_domain_normalizedMicrosoftValue: {
          sourceType: mapping.sourceType,
          domain: "",
          normalizedMicrosoftValue: mapping.microsoftValue,
        },
      },
      update: { departmentId: mapping.departmentId, role: mapping.role, departmentRole: mapping.departmentRole },
      create: { ...mapping, domain: "", normalizedMicrosoftValue: mapping.microsoftValue },
    });
  }
  console.log("✓ Microsoft department mapping examples seeded");

  // System admin user — required bootstrap record (safe to run in production)
  const adminPasswordHash = await bcrypt.hash(
    process.env.ADMIN_PASSWORD || "Kinsen123!",
    12
  );
  await prisma.user.upsert({
    where: { email: "admin@kinsen.gr" },
    update: {},
    create: {
      email: "admin@kinsen.gr",
      name: "System Administrator",
      role: Role.ADMIN,
      isActive: true,
      passwordHash: adminPasswordHash,
      authProvider: AuthProvider.CREDENTIALS,
      mustChangePassword: false,
    },
  });
  console.log("✓ Admin user seeded (admin@kinsen.gr)");

  // Permissions
  for (const perm of PERMISSIONS) {
    await prisma.permission.upsert({
      where: { key: perm.key },
      update: { description: perm.description, module: perm.module },
      create: perm,
    });
  }
  console.log("✓ Permissions seeded");

  // Role-Permission Mappings — bootstrap-once per role, not re-synced on
  // every run. If a role already has ANY RolePermission rows (from a prior
  // seed run, or because an admin has since edited its permissions via
  // /admin/roles), its entire default-permission loop is skipped entirely.
  // Without this guard, an admin removing one permission from a role that
  // still has others would see that single pair silently recreated on the
  // next `db:seed` — this table is non-destructive and never reverts
  // admin-customized role permissions. Trade-off, deliberate: a future code
  // change adding a new default key to an already-seeded role's entry here
  // will NOT retroactively apply to existing databases.
  for (const [roleKey, permKeys] of Object.entries(ROLE_PERMISSIONS)) {
    const existingCount = await prisma.rolePermission.count({ where: { roleKey } });
    if (existingCount > 0) continue;
    for (const permKey of permKeys) {
      const perm = await prisma.permission.findUnique({ where: { key: permKey } });
      if (!perm) continue;
      await prisma.rolePermission.upsert({
        where: { roleKey_permissionId: { roleKey, permissionId: perm.id } },
        update: {},
        create: { roleKey, permissionId: perm.id },
      });
    }
  }
  console.log("✓ Role-permission mappings seeded");

  // Always-runs, idempotent per (roleKey, permissionKey) pair — the standing
  // convention for onboarding brand-new permission keys going forward. The
  // bootstrap-once loop above skips a role entirely once it has ANY
  // RolePermission row, so on an existing (already-seeded) database a new
  // key added to ROLE_PERMISSIONS for an already-bootstrapped role would
  // otherwise never actually reach it. This loop only ever inserts a
  // specific (roleKey, permissionKey) pair if that exact pair doesn't exist
  // yet — it never touches any other pair for that role, so it can't revert
  // an admin's customization of anything else. On a genuinely fresh
  // database this is a no-op (the bootstrap-once loop above already created
  // these same pairs via ROLE_PERMISSIONS).
  const NEW_PERMISSION_DEFAULT_GRANTS: Record<string, string[]> = {
    DEPARTMENT_ADMIN: [...TICKET_CONFIG_PERMISSION_KEYS, "gantt.view", "ticket.resolutionTime.edit"],
    DEPARTMENT_MANAGER: [...TICKET_CONFIG_PERMISSION_KEYS, "gantt.view"],
    // ADMIN already bypasses hasPermission() unconditionally (see
    // lib/permissions.ts), so this grant is cosmetic-only — it just keeps the
    // /admin/roles Administrator matrix showing "integration.manage" as
    // checked on an already-seeded database, matching how role.manage/
    // user.manage already behave for that role.
    ADMIN: [
      "integration.manage",
      "activity.dependency.manage",
      "taskType.manage",
      "projectRequestType.manage",
      "projectExpenseType.manage",
      "projectParent.manage",
      "projectStatus.manage",
      "projectFeedback.view",
      "organization.sync",
      "organization.tree.view",
      "organization.sqlgeneralSync",
      "company.create",
      "company.update",
      "company.delete",
      "businessUnit.create",
      "businessUnit.update",
      "businessUnit.delete",
      "gantt.view",
      "ticket.linkProjectActivity",
      "category.create",
      "projectRequest.approve",
      "projectRequest.intermediateApprove",
      "ticket.resolutionTime.edit",
      "ticket.createOwnDepartment",
      "ticket.merge",
      "project.view.belongsTo",
      "project.view.implementedBy",
      "activity.view.belongsTo",
      "activity.view.implementedBy",
      "project.department.manage",
      "knowledgeBase.create", "knowledgeBase.edit", "knowledgeBase.review", "knowledgeBase.publish", "knowledgeBase.archive",
      "knowledgeBase.manageCategories", "knowledgeBase.manageMappings", "knowledgeBase.import", "knowledgeBase.linkTicket", "knowledgeBase.viewAnalytics",
      "activity.department.manage",
    ],
    DIRECTOR: ["organization.tree.view", "gantt.view"],
    // gantt.view backfill for every OTHER role that already had implicit
    // Gantt reachability via project.view/activity.view (see this key's own
    // doc comment in the PERMISSIONS array above) — behavior-preserving on
    // an already-seeded database, exactly like every other entry in this
    // map.
    IT_AGENT: ["gantt.view", "ticket.resolutionTime.edit"],
    USER: ["gantt.view"],
    PROJECT_MANAGER: ["gantt.view"],
    AGENT_ASSIGNEE: ["gantt.view", "ticket.resolutionTime.edit"],
    REQUESTER: ["gantt.view"],
    VIEWER: ["gantt.view"],
  };
  for (const [roleKey, permKeys] of Object.entries(NEW_PERMISSION_DEFAULT_GRANTS)) {
    for (const permKey of permKeys) {
      const perm = await prisma.permission.findUnique({ where: { key: permKey } });
      if (!perm) continue;
      await prisma.rolePermission.upsert({
        where: { roleKey_permissionId: { roleKey, permissionId: perm.id } },
        update: {},
        create: { roleKey, permissionId: perm.id },
      });
    }
  }
  console.log("✓ New permission-key default grants backfilled (idempotent)");

  // Built-in Custom Roles — global Role values, plus (below) every
  // DepartmentRole value, so /admin/roles can show a Department Roles tab
  // sourced from the same CustomRole table (see the RoleScope enum's
  // doc-comment in prisma/schema.prisma).
  const builtInRoles = [
    { key: "ADMIN", name: "Administrator", description: "Full access to all features", isBuiltIn: true, scope: RoleScope.GLOBAL },
    { key: "IT_AGENT", name: "IT Agent", description: "Manage tickets, projects and activities", isBuiltIn: true, scope: RoleScope.GLOBAL },
    // Shared roleKey with DepartmentRole.DEPARTMENT_MANAGER (see the
    // ROLE_PERMISSIONS comment above) — scope BOTH makes it appear on both
    // /admin/roles tabs rather than needing a second, duplicate row.
    { key: "DEPARTMENT_MANAGER", name: "Department Manager", description: "Manage department projects and goals", isBuiltIn: true, scope: RoleScope.BOTH },
    { key: "DIRECTOR", name: "Director", description: "View and create across all departments — tickets, projects, activities and goals", isBuiltIn: true, scope: RoleScope.GLOBAL },
    { key: "USER", name: "User", description: "Submit and view own tickets", isBuiltIn: true, scope: RoleScope.GLOBAL },
    // DepartmentRole values (everything except DEPARTMENT_MANAGER, already
    // listed above) — labels/descriptions reused verbatim from
    // lib/services/department-role-translation.ts, not re-typed here.
    ...DEPARTMENT_ROLE_OPTIONS.filter((r) => r !== DepartmentRole.DEPARTMENT_MANAGER).map((r) => ({
      key: r as string,
      name: DEPARTMENT_ROLE_LABELS[r],
      description: DEPARTMENT_ROLE_DESCRIPTIONS[r],
      isBuiltIn: true,
      scope: RoleScope.DEPARTMENT,
    })),
  ];

  // Create-if-missing only — an admin-renamed/redescribed built-in role
  // (now editable via PATCH /api/admin/roles/[id]) must never be reverted
  // back to these hardcoded defaults on a later `db:seed` run.
  for (const role of builtInRoles) {
    await prisma.customRole.upsert({
      where: { key: role.key },
      update: {},
      create: role,
    });
  }
  console.log("✓ Built-in custom roles seeded");

  // ═══════════════════════════════════════════════════════════════════════════
  // MOCK / DEMO DATA — development only.
  // Never runs automatically in production.
  // Set ALLOW_MOCK_SEED=true to allow in production explicitly (use with care).
  // ═══════════════════════════════════════════════════════════════════════════

  if (isProduction && !allowMockSeed) {
    console.log("\nSkipping mock seed data in production.");
    console.log("→ Set ALLOW_MOCK_SEED=true to seed mock/demo data explicitly.\n");
    console.log("✅ Bootstrap seed completed successfully!");
    return;
  }

  console.log("Running development mock seed data...");

  // Demo users — not for production
  const agentPasswordHash = await bcrypt.hash(
    process.env.DEMO_AGENT_PASSWORD || "Agent@123456",
    12
  );
  await prisma.user.upsert({
    where: { email: "agent@kinsen.gr" },
    update: {},
    create: {
      email: "agent@kinsen.gr",
      name: "Demo IT Agent",
      role: Role.IT_AGENT,
      isActive: true,
      passwordHash: agentPasswordHash,
      authProvider: AuthProvider.CREDENTIALS,
      mustChangePassword: false,
      departmentId: "dept-it",
    },
  });

  const managerPasswordHash = await bcrypt.hash(
    process.env.DEMO_MANAGER_PASSWORD || "Manager@123456",
    12
  );
  await prisma.user.upsert({
    where: { email: "manager@kinsen.gr" },
    update: {},
    create: {
      email: "manager@kinsen.gr",
      name: "Demo Manager",
      role: Role.DEPARTMENT_MANAGER,
      isActive: true,
      passwordHash: managerPasswordHash,
      authProvider: AuthProvider.CREDENTIALS,
      mustChangePassword: false,
      departmentId: "dept-hr",
    },
  });

  const userPasswordHash = await bcrypt.hash(
    process.env.DEMO_USER_PASSWORD || "User@123456",
    12
  );
  await prisma.user.upsert({
    where: { email: "user@kinsen.gr" },
    update: {},
    create: {
      email: "user@kinsen.gr",
      name: "Demo User",
      role: Role.USER,
      isActive: true,
      passwordHash: userPasswordHash,
      authProvider: AuthProvider.CREDENTIALS,
      mustChangePassword: false,
    },
  });

  const user2PasswordHash = await bcrypt.hash(
    process.env.DEMO_USER2_PASSWORD || "User2@123456",
    12
  );
  await prisma.user.upsert({
    where: { email: "user2@kinsen.gr" },
    update: {},
    create: {
      email: "user2@kinsen.gr",
      name: "Demo User 2",
      role: Role.USER,
      isActive: true,
      passwordHash: user2PasswordHash,
      authProvider: AuthProvider.CREDENTIALS,
      mustChangePassword: false,
    },
  });

  console.log("✓ Demo users seeded");

  // Department memberships for demo users with a home department — mirrors
  // what backfill.sql does for real existing users on migration cutover, so
  // a fresh dev seed already has usable membership data for Phase 2 to
  // authorize against. Demo users intentionally left without a department
  // (user@kinsen.gr, user2@kinsen.gr) get no membership row — this doubles
  // as a local test case for the "no department mapped yet" pending-setup
  // state. The system admin (Role.ADMIN) never needs one — it bypasses
  // department checks entirely (see requireDepartmentAccess).
  const demoMemberships = [
    { email: "agent@kinsen.gr", departmentId: "dept-it", role: "AGENT_ASSIGNEE" as const },
    { email: "manager@kinsen.gr", departmentId: "dept-hr", role: "DEPARTMENT_MANAGER" as const },
  ];
  for (const m of demoMemberships) {
    const demoUserRow = await prisma.user.findUnique({ where: { email: m.email } });
    if (!demoUserRow) continue;
    // Membership v2: written through the membership service (the only
    // authorized writer). Idempotent: an existing membership is left as-is.
    const existingMembership = await prisma.departmentMembership.findUnique({
      where: { userId_departmentId: { userId: demoUserRow.id, departmentId: m.departmentId } },
    });
    if (!existingMembership) {
      await mutateMemberships(demoUserRow.id, { type: "SYSTEM", correlationId: "seed" }, [
        { kind: "setManualGrant", departmentId: m.departmentId, role: m.role, customRoleId: null, reason: "seed" },
        { kind: "setPlacement", departmentId: m.departmentId, source: "MANUAL", role: m.role, customRoleId: null, keepPreviousDepartmentAccess: false, reason: "seed" },
      ]);
    }
  }
  console.log("✓ Demo department memberships seeded");

  const [
    adminUser, agentUser, managerUser, demoUser,
    openStatus, inProgressStatus, pendingStatus, resolvedStatus, closedStatus,
    highPri, mediumPri, lowPri,
    hardwareCat, softwareCat, networkCat, accessCat, emailCat, printingCat, securityCat,
  ] = await Promise.all([
    prisma.user.findUnique({ where: { email: "admin@kinsen.gr" } }),
    prisma.user.findUnique({ where: { email: "agent@kinsen.gr" } }),
    prisma.user.findUnique({ where: { email: "manager@kinsen.gr" } }),
    prisma.user.findUnique({ where: { email: "user@kinsen.gr" } }),
    // dept-it explicitly, not just findFirst-by-name — every department now
    // has its own identically-named rows, so an unscoped name lookup would
    // be ambiguous (arbitrary pick) rather than reliably resolving IT's.
    prisma.ticketStatus.findFirst({ where: { departmentId: "dept-it", name: "Open" } }),
    prisma.ticketStatus.findFirst({ where: { departmentId: "dept-it", name: "In Progress" } }),
    prisma.ticketStatus.findFirst({ where: { departmentId: "dept-it", name: "Pending User" } }),
    prisma.ticketStatus.findFirst({ where: { departmentId: "dept-it", name: "Resolved" } }),
    prisma.ticketStatus.findFirst({ where: { departmentId: "dept-it", name: "Closed" } }),
    prisma.ticketPriority.findFirst({ where: { departmentId: "dept-it", name: "High" } }),
    prisma.ticketPriority.findFirst({ where: { departmentId: "dept-it", name: "Medium" } }),
    prisma.ticketPriority.findFirst({ where: { departmentId: "dept-it", name: "Low" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Hardware" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Software" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Network" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Access & Permissions" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Email" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Printing" } }),
    prisma.ticketCategory.findFirst({ where: { departmentId: "dept-it", name: "Security" } }),
  ]);

  if (!adminUser || !agentUser || !managerUser || !demoUser) {
    console.error("Demo users not found — skipping mock data");
    return;
  }
  if (!openStatus || !inProgressStatus || !pendingStatus || !resolvedStatus || !closedStatus) {
    console.error("Statuses not found — skipping mock data");
    return;
  }
  if (!highPri || !mediumPri || !lowPri) {
    console.error("Priorities not found — skipping mock data");
    return;
  }

  // Department-scoped Status/Priority/Category lookups, memoized —
  // TicketStatus/TicketPriority/TicketCategory are owned by exactly one
  // department each (`@@unique([departmentId, name])`), so a ticket seeded
  // into Finance/HR/Sales/Operations below must resolve ITS OWN department's
  // "Open"/"High"/"Hardware"/etc. row, never reuse openStatus/highPri/
  // hardwareCat/etc. above (those are deliberately dept-it-scoped, correct
  // only for the IT tickets that already use them). Reusing them for a
  // ticket assigned to a different department previously produced exactly
  // the cross-department config FK corruption
  // scripts/repair-ticket-config-department-mismatch.ts was written to
  // detect and fix — this comment prevents it from recurring at the source.
  const deptConfigCache = new Map<string, { id: string } | null>();
  async function deptStatus(departmentId: string, name: string): Promise<{ id: string } | null> {
    const key = `status:${departmentId}:${name}`;
    if (!deptConfigCache.has(key)) {
      deptConfigCache.set(key, await prisma.ticketStatus.findFirst({ where: { departmentId, name }, select: { id: true } }));
    }
    return deptConfigCache.get(key) ?? null;
  }
  async function deptPriority(departmentId: string, name: string): Promise<{ id: string } | null> {
    const key = `priority:${departmentId}:${name}`;
    if (!deptConfigCache.has(key)) {
      deptConfigCache.set(key, await prisma.ticketPriority.findFirst({ where: { departmentId, name }, select: { id: true } }));
    }
    return deptConfigCache.get(key) ?? null;
  }
  async function deptCategory(departmentId: string, name: string): Promise<{ id: string } | null> {
    const key = `category:${departmentId}:${name}`;
    if (!deptConfigCache.has(key)) {
      deptConfigCache.set(key, await prisma.ticketCategory.findFirst({ where: { departmentId, name }, select: { id: true } }));
    }
    return deptConfigCache.get(key) ?? null;
  }

  // Projects
  const proj1 = await prisma.project.upsert({
    where: { id: "mock-proj-001" },
    update: {},
    create: {
      id: "mock-proj-001",
      title: "IT Infrastructure Upgrade",
      description: "Complete overhaul of network switches, servers, and UPS systems across all floors.",
      status: ProjectStatus.IN_PROGRESS,
      priority: 3,
      ownerId: adminUser.id,
      departmentId: "dept-it",
      businessUnitId: "bu-default",
      startDate: new Date("2026-03-01"),
      endDate: new Date("2026-09-30"),
      successTarget: "All network switches replaced, server room reorganised, 99.9% uptime maintained.",
      members: { connect: [{ id: adminUser.id }] },
    },
  });

  const proj2 = await prisma.project.upsert({
    where: { id: "mock-proj-002" },
    update: {},
    create: {
      id: "mock-proj-002",
      title: "Office 365 Migration",
      description: "Migrate all on-premises Exchange mailboxes and SharePoint data to Office 365.",
      status: ProjectStatus.PLANNING,
      priority: 3,
      ownerId: adminUser.id,
      departmentId: "dept-it",
      startDate: new Date("2026-07-01"),
      endDate: new Date("2026-12-31"),
      members: { connect: [{ id: adminUser.id }] },
    },
  });

  const proj3 = await prisma.project.upsert({
    where: { id: "mock-proj-003" },
    update: {},
    create: {
      id: "mock-proj-003",
      title: "Security Audit 2026",
      description: "Annual comprehensive security audit covering vulnerabilities, password policies, and access reviews.",
      status: ProjectStatus.IN_PROGRESS,
      priority: 3,
      ownerId: adminUser.id,
      departmentId: "dept-it",
      startDate: new Date("2026-05-01"),
      endDate: new Date("2026-07-31"),
      successTarget: "Zero critical vulnerabilities unmitigated at project close.",
    },
  });

  const proj4 = await prisma.project.upsert({
    where: { id: "mock-proj-004" },
    update: {},
    create: {
      id: "mock-proj-004",
      title: "New Employee Onboarding System",
      description: "Build a self-service portal for IT onboarding — account creation, hardware requests, software provisioning.",
      status: ProjectStatus.COMPLETED,
      priority: 2,
      ownerId: adminUser.id,
      departmentId: "dept-hr",
      startDate: new Date("2026-01-01"),
      endDate: new Date("2026-04-30"),
    },
  });

  console.log("✓ Projects seeded");

  // Activities
  const act1 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-001" },
    update: {},
    create: {
      id: "mock-act-001",
      title: "Network Switch Replacement",
      description: "Replace all Cat5 switches on floors 1–3 with new Cat6A managed switches.",
      status: ActivityStatus.IN_PROGRESS,
      priority: ActivityPriority.URGENT,
      projectId: proj1.id,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      startDate: new Date("2026-04-01"),
      dueDate: new Date("2026-06-30"),
    },
  });

  const act2 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-002" },
    update: {},
    create: {
      id: "mock-act-002",
      title: "Server Room Cleanup",
      description: "Decommission end-of-life servers, label all cables, update rack diagrams.",
      status: ActivityStatus.TODO,
      priority: ActivityPriority.MEDIUM,
      projectId: proj1.id,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      startDate: new Date("2026-07-01"),
      dueDate: new Date("2026-08-15"),
    },
  });

  await prisma.projectActivity.upsert({
    where: { id: "mock-act-003" },
    update: {},
    create: {
      id: "mock-act-003",
      title: "UPS Battery Check",
      description: "Test and replace UPS batteries in server room and on each floor.",
      status: ActivityStatus.COMPLETED,
      priority: ActivityPriority.HIGH,
      projectId: proj1.id,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      isCompleted: true,
      completedAt: new Date("2026-05-10"),
    },
  });

  const act4 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-004" },
    update: {},
    create: {
      id: "mock-act-004",
      title: "License Audit",
      description: "Audit existing Office 365 licenses, identify unused seats, and optimise the subscription.",
      status: ActivityStatus.TODO,
      priority: ActivityPriority.MEDIUM,
      projectId: proj2.id,
      assignedUserId: agentUser.id,
      createdById: agentUser.id,
      dueDate: new Date("2026-08-01"),
    },
  });

  const act5 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-005" },
    update: {},
    create: {
      id: "mock-act-005",
      title: "Email Migration Planning",
      description: "Define migration batches, create rollback plan, schedule maintenance windows.",
      status: ActivityStatus.IN_PROGRESS,
      priority: ActivityPriority.HIGH,
      projectId: proj2.id,
      assignedUserId: adminUser.id,
      createdById: agentUser.id,
      startDate: new Date("2026-07-01"),
      dueDate: new Date("2026-08-31"),
    },
  });

  const act6 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-006" },
    update: {},
    create: {
      id: "mock-act-006",
      title: "Vulnerability Scan",
      description: "Run full network and application vulnerability scan using Nessus.",
      status: ActivityStatus.IN_PROGRESS,
      priority: ActivityPriority.URGENT,
      projectId: proj3.id,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      startDate: new Date("2026-05-05"),
      dueDate: new Date("2026-06-15"),
    },
  });

  const act7 = await prisma.projectActivity.upsert({
    where: { id: "mock-act-007" },
    update: {},
    create: {
      id: "mock-act-007",
      title: "Password Policy Review",
      description: "Review and update password complexity requirements across all systems.",
      status: ActivityStatus.TODO,
      priority: ActivityPriority.HIGH,
      projectId: proj3.id,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      dueDate: new Date("2026-07-01"),
    },
  });

  await prisma.projectActivity.upsert({
    where: { id: "mock-act-008" },
    update: {},
    create: {
      id: "mock-act-008",
      title: "Onboarding Portal Design",
      description: "Design and implement the self-service onboarding portal UI.",
      status: ActivityStatus.COMPLETED,
      priority: ActivityPriority.HIGH,
      projectId: proj4.id,
      assignedUserId: agentUser.id,
      createdById: managerUser.id,
      isCompleted: true,
      completedAt: new Date("2026-04-15"),
    },
  });

  await prisma.projectActivity.upsert({
    where: { id: "mock-act-009" },
    update: {},
    create: {
      id: "mock-act-009",
      title: "Weekly IT Maintenance",
      description: "Routine weekly maintenance: patch updates, log reviews, backup checks.",
      status: ActivityStatus.IN_PROGRESS,
      priority: ActivityPriority.LOW,
      assignedUserId: agentUser.id,
      createdById: agentUser.id,
    },
  });

  await prisma.projectActivity.upsert({
    where: { id: "mock-act-010" },
    update: {},
    create: {
      id: "mock-act-010",
      title: "Software License Renewal",
      description: "Renew annual software licenses: Antivirus, Adobe, and monitoring tools.",
      status: ActivityStatus.TODO,
      priority: ActivityPriority.MEDIUM,
      assignedUserId: agentUser.id,
      createdById: adminUser.id,
      dueDate: new Date("2026-08-31"),
    },
  });

  console.log("✓ Activities seeded");

  async function upsertTicket(id: string, data: {
    title: string;
    description: string;
    statusId: string;
    requesterId: string;
    categoryId?: string | null;
    priorityId?: string | null;
    assignedAgentId?: string | null;
    departmentId?: string | null;
    projectId?: string | null;
    activityId?: string | null;
    source?: "WEB" | "EMAIL";
    messages?: Array<{ body: string; authorId: string; isInternal?: boolean }>;
  }) {
    const ticket = await prisma.ticket.upsert({
      where: { id },
      update: {},
      create: {
        id,
        title: data.title,
        description: data.description,
        source: data.source ?? "WEB",
        statusId: data.statusId,
        requesterId: data.requesterId,
        categoryId: data.categoryId,
        priorityId: data.priorityId,
        assignedAgentId: data.assignedAgentId,
        departmentId: data.departmentId,
        projectId: data.projectId,
        activityId: data.activityId,
      },
    });
    if (data.messages) {
      for (const msg of data.messages) {
        const existing = await prisma.ticketMessage.count({
          where: { ticketId: ticket.id, authorId: msg.authorId, body: msg.body },
        });
        if (!existing) {
          await prisma.ticketMessage.create({
            data: {
              ticketId: ticket.id,
              authorId: msg.authorId,
              body: msg.body,
              direction: msg.isInternal ? "INTERNAL_NOTE" : "OUTBOUND",
              isInternal: msg.isInternal ?? false,
            },
          });
        }
      }
    }
    return ticket;
  }

  const financeOpen1 = await deptStatus("dept-finance", "Open");
  const financeHigh1 = await deptPriority("dept-finance", "High");
  const financeHardware1 = await deptCategory("dept-finance", "Hardware");
  await upsertTicket("mock-tkt-001", {
    title: "Laptop won't start after Windows update",
    description: "My laptop stopped booting after the latest Windows update was applied. Stuck on a black screen with spinning dots. This is my primary work machine.",
    statusId: financeOpen1!.id,
    requesterId: demoUser.id,
    categoryId: financeHardware1?.id,
    priorityId: financeHigh1!.id,
    departmentId: "dept-finance",
    messages: [
      { body: "I've tried holding the power button for 10 seconds. Still no display. Power LED is on.", authorId: demoUser.id },
      { body: "Received your ticket. We'll have an agent with you within the hour. Please don't attempt further restarts.", authorId: agentUser.id },
    ],
  });

  const financeInProgress2 = await deptStatus("dept-finance", "In Progress");
  const financeHigh2 = await deptPriority("dept-finance", "High");
  const financeAccess2 = await deptCategory("dept-finance", "Access & Permissions");
  await upsertTicket("mock-tkt-002", {
    title: "Cannot access shared Finance drive",
    description: "Since this morning I've lost access to the \\\\fileserver\\Finance shared drive. My permissions haven't changed as far as I know. Getting 'Access Denied' error.",
    statusId: financeInProgress2!.id,
    requesterId: managerUser.id,
    categoryId: financeAccess2?.id,
    priorityId: financeHigh2!.id,
    assignedAgentId: agentUser.id,
    departmentId: "dept-finance",
    messages: [
      { body: "Investigating. Looks like a group policy pushed overnight may have reset your AD group membership.", authorId: agentUser.id },
      { body: "Thank you — how long will this take to fix?", authorId: managerUser.id },
    ],
  });

  const hrPending3 = await deptStatus("dept-hr", "Pending User");
  const hrMedium3 = await deptPriority("dept-hr", "Medium");
  const hrEmail3 = await deptCategory("dept-hr", "Email");
  await upsertTicket("mock-tkt-003", {
    title: "Outlook keeps crashing on send",
    description: "Outlook crashes every time I try to send an email with an attachment over 5MB. Happened 4 times today. Running Office 2021 on Windows 11.",
    statusId: hrPending3!.id,
    requesterId: demoUser.id,
    categoryId: hrEmail3?.id,
    priorityId: hrMedium3!.id,
    assignedAgentId: agentUser.id,
    departmentId: "dept-hr",
    messages: [
      { body: "Applied the latest Office patch (KB5002475). Please confirm if the issue persists after restarting Outlook.", authorId: agentUser.id },
      { body: "Restarted, will monitor. Will reply by end of day.", authorId: demoUser.id },
    ],
  });

  await upsertTicket("mock-tkt-004", {
    title: "Switch port configuration error on Floor 1",
    description: "After the new switch was installed on Floor 1, ports 12–16 are not passing traffic. Devices connected to these ports show link-up but no connectivity.",
    statusId: inProgressStatus.id,
    requesterId: demoUser.id,
    categoryId: networkCat?.id,
    priorityId: highPri.id,
    assignedAgentId: agentUser.id,
    activityId: act1.id,
    messages: [
      { body: "Ports 12–16 are missing the VLAN tag for the production network. Reconfiguring now.", authorId: agentUser.id },
    ],
  });

  await upsertTicket("mock-tkt-005", {
    title: "Old rack unit disposal — asbestos concern",
    description: "During the server room cleanup pre-work, a white fibrous material was found around one of the 1998-era rack units. Unsure if it's hazardous. Work has been paused.",
    statusId: openStatus.id,
    requesterId: agentUser.id,
    categoryId: hardwareCat?.id,
    priorityId: highPri.id,
    departmentId: "dept-it",
    activityId: act2.id,
  });

  await upsertTicket("mock-tkt-006", {
    title: "O365 license count mismatch in admin portal",
    description: "The Office 365 admin portal shows 147 assigned licenses but our HR system shows only 131 active employees. The audit needs to resolve 16 unaccounted licenses.",
    statusId: openStatus.id,
    requesterId: managerUser.id,
    categoryId: softwareCat?.id,
    priorityId: mediumPri.id,
    assignedAgentId: agentUser.id,
    activityId: act4.id,
  });

  await upsertTicket("mock-tkt-007", {
    title: "Test mailbox migration failed for user.test@kinsen.gr",
    description: "The pilot migration of the test mailbox failed at 67% with error: MigrationPermanentException — mailbox size limit exceeded. Blocking the planning activity.",
    statusId: inProgressStatus.id,
    requesterId: agentUser.id,
    categoryId: emailCat?.id,
    priorityId: highPri.id,
    assignedAgentId: adminUser.id,
    activityId: act5.id,
    messages: [
      { body: "The source mailbox is 48GB, exceeding the 50GB limit with archive included. We'll need to archive old items first. ETA 2 days.", authorId: adminUser.id },
    ],
  });

  await upsertTicket("mock-tkt-008", {
    title: "Nessus scan blocking production traffic",
    description: "The vulnerability scan started this morning is causing packet loss on the production VLAN. Three critical business applications are affected. Need immediate decision on pause/continue.",
    statusId: openStatus.id,
    requesterId: adminUser.id,
    categoryId: securityCat?.id,
    priorityId: highPri.id,
    assignedAgentId: agentUser.id,
    activityId: act6.id,
    messages: [
      { body: "Paused the scan on production VLAN. Continuing on DMZ only until off-hours.", authorId: agentUser.id },
    ],
  });

  await upsertTicket("mock-tkt-009", {
    title: "Password complexity policy blocking shared service accounts",
    description: "Applying the new password complexity policy via GPO is forcing service accounts to change their passwords at next login. This breaks 4 automated processes. Need an exclusion.",
    statusId: inProgressStatus.id,
    requesterId: agentUser.id,
    categoryId: accessCat?.id,
    priorityId: highPri.id,
    assignedAgentId: adminUser.id,
    activityId: act7.id,
    messages: [
      { body: "Created a separate OU for service accounts with a password-never-expires exception. Moving accounts now.", authorId: adminUser.id },
      { body: "INTERNAL: Service accounts excluded from the policy GPO. Activity can proceed.", authorId: adminUser.id, isInternal: true },
    ],
  });

  const financeOpen10 = await deptStatus("dept-finance", "Open");
  const financeLow10 = await deptPriority("dept-finance", "Low");
  const financePrinting10 = await deptCategory("dept-finance", "Printing");
  await upsertTicket("mock-tkt-010", {
    title: "HP printer on Finance floor not printing",
    description: "The HP LaserJet on the 2nd floor Finance area is showing 'Paper Jam' but the paper tray is clear. Colleagues can't print urgent documents.",
    statusId: financeOpen10!.id,
    requesterId: demoUser.id,
    categoryId: financePrinting10?.id,
    priorityId: financeLow10!.id,
    departmentId: "dept-finance",
  });

  await upsertTicket("mock-tkt-011", {
    title: "VPN drops connection every 30 minutes",
    description: "The VPN disconnects exactly every 30 minutes when working from home. Affects all remote workers since the firewall update on Monday.",
    statusId: resolvedStatus.id,
    requesterId: managerUser.id,
    categoryId: networkCat?.id,
    priorityId: highPri.id,
    assignedAgentId: agentUser.id,
    messages: [
      { body: "Root cause: VPN idle timeout was incorrectly set to 1800s during the firewall update. Fixed and pushed. Please test.", authorId: agentUser.id },
      { body: "Working perfectly now. Thanks!", authorId: managerUser.id },
    ],
  });

  const hrClosed12 = await deptStatus("dept-hr", "Closed");
  const hrLow12 = await deptPriority("dept-hr", "Low");
  const hrSoftware12 = await deptCategory("dept-hr", "Software");
  await upsertTicket("mock-tkt-012", {
    title: "Request: Adobe Acrobat Pro installation",
    description: "I need Adobe Acrobat Pro installed on my workstation (WIN-HR-042) for processing contract PDFs. I have manager approval.",
    statusId: hrClosed12!.id,
    requesterId: demoUser.id,
    categoryId: hrSoftware12?.id,
    priorityId: hrLow12!.id,
    assignedAgentId: agentUser.id,
    departmentId: "dept-hr",
    messages: [
      { body: "Approved and installed. License key registered under your email.", authorId: agentUser.id },
    ],
  });

  await upsertTicket("mock-tkt-013", {
    title: "New workstation needed for infrastructure team",
    description: "The infrastructure upgrade project requires two additional workstations with 32GB RAM for the team members running the switch management software.",
    statusId: openStatus.id,
    requesterId: adminUser.id,
    categoryId: hardwareCat?.id,
    priorityId: mediumPri.id,
    assignedAgentId: agentUser.id,
    projectId: proj1.id,
    messages: [
      { body: "Checking stock and procurement timeline. Will confirm by EOD.", authorId: agentUser.id },
      { body: "Ordered. ETA 5–7 business days. Ticket → [Infrastructure Upgrade].", authorId: agentUser.id, isInternal: true },
    ],
  });

  await upsertTicket("mock-tkt-014", {
    title: "Onboarding portal login broken for new hires",
    description: "New employees onboarded since April 25 cannot log into the onboarding portal. The SSO callback URL appears to be pointing at the old dev server.",
    statusId: inProgressStatus.id,
    requesterId: managerUser.id,
    categoryId: softwareCat?.id,
    priorityId: highPri.id,
    assignedAgentId: agentUser.id,
    projectId: proj4.id,
    messages: [
      { body: "Reproduced. The production redirect URI was overwritten during the April 28 deploy. Rolling back the OAuth app config now.", authorId: agentUser.id },
      { body: "Fixed in production. Please have one of the affected users retry.", authorId: agentUser.id },
    ],
  });

  const salesOpen15 = await deptStatus("dept-sales", "Open");
  const salesMedium15 = await deptPriority("dept-sales", "Medium");
  const salesHardware15 = await deptCategory("dept-sales", "Hardware");
  await upsertTicket("mock-tkt-015", {
    title: "USB mouse and keyboard not recognised",
    description: "After logging in this morning, neither my USB mouse nor keyboard respond. Tried different USB ports. Works fine on another PC.",
    statusId: salesOpen15!.id,
    requesterId: demoUser.id,
    categoryId: salesHardware15?.id,
    priorityId: salesMedium15!.id,
    departmentId: "dept-sales",
  });

  const hrPending16 = await deptStatus("dept-hr", "Pending User");
  const hrLow16 = await deptPriority("dept-hr", "Low");
  const hrEmail16 = await deptCategory("dept-hr", "Email");
  await upsertTicket("mock-tkt-016", {
    title: "Outlook calendar not syncing with Teams",
    description: "My Outlook calendar events don't appear in Microsoft Teams. Started after the Office update last Thursday. Meetings are appearing in Outlook but not Teams calendar.",
    statusId: hrPending16!.id,
    requesterId: managerUser.id,
    categoryId: hrEmail16?.id,
    priorityId: hrLow16!.id,
    assignedAgentId: agentUser.id,
    departmentId: "dept-hr",
    messages: [
      { body: "Cleared the Teams cache and re-signed in. Please confirm if calendar events now appear in Teams.", authorId: agentUser.id },
    ],
  });

  const opsOpen17 = await deptStatus("dept-operations", "Open");
  const opsLow17 = await deptPriority("dept-operations", "Low");
  const opsAccess17 = await deptCategory("dept-operations", "Access & Permissions");
  await upsertTicket("mock-tkt-017", {
    title: "MFA setup assistance needed",
    description: "I tried to set up the Microsoft Authenticator for MFA but the QR code scan keeps failing. Need help setting it up before the MFA enforcement deadline.",
    statusId: opsOpen17!.id,
    requesterId: demoUser.id,
    categoryId: opsAccess17?.id,
    priorityId: opsLow17!.id,
    departmentId: "dept-operations",
  });

  await upsertTicket("mock-tkt-018", {
    title: "Network performance degradation on 3rd floor",
    description: "Since we started the switch replacement work, the 3rd floor is experiencing intermittent packet loss (>5%). Affects the call centre team.",
    statusId: inProgressStatus.id,
    requesterId: adminUser.id,
    categoryId: networkCat?.id,
    priorityId: highPri.id,
    assignedAgentId: agentUser.id,
    projectId: proj1.id,
    messages: [
      { body: "Isolated to the temporary VLAN trunk during migration. Adjusting trunk settings now.", authorId: agentUser.id },
    ],
  });

  const financeInProgress19 = await deptStatus("dept-finance", "In Progress");
  const financeHigh19 = await deptPriority("dept-finance", "High");
  const financeSecurity19 = await deptCategory("dept-finance", "Security");
  await upsertTicket("mock-tkt-019", {
    title: "Phishing email targeting Finance team",
    description: "Several Finance team members received a convincing phishing email appearing to come from our CEO requesting urgent wire transfer approval. 2 staff clicked the link.",
    statusId: financeInProgress19!.id,
    requesterId: managerUser.id,
    categoryId: financeSecurity19?.id,
    priorityId: financeHigh19!.id,
    assignedAgentId: adminUser.id,
    departmentId: "dept-finance",
    projectId: proj3.id,
    messages: [
      { body: "INTERNAL: Reset credentials for the 2 affected users. Blocked the phishing domain at DNS level. Running endpoint scan.", authorId: adminUser.id, isInternal: true },
      { body: "Immediate actions taken: passwords reset, domain blocked, affected machines isolated for scanning. We'll send a company-wide warning email.", authorId: adminUser.id },
    ],
  });

  await upsertTicket("mock-tkt-020", {
    title: "License audit: Adobe licenses not reflected in O365 portal",
    description: "During the license audit, we found that 8 Adobe Creative Cloud licenses purchased via the O365 agreement do not appear in the M365 admin portal. Need to reconcile.",
    statusId: openStatus.id,
    requesterId: managerUser.id,
    categoryId: softwareCat?.id,
    priorityId: mediumPri.id,
    assignedAgentId: agentUser.id,
    activityId: act4.id,
  });

  await upsertTicket("mock-tkt-email-001", {
    title: "Request for laptop replacement — sent via email",
    description: "My current laptop (HP EliteBook 840 G5, 2018) is running very slowly. I've submitted this request via email as per the IT instructions on the intranet.",
    statusId: openStatus.id,
    requesterId: demoUser.id,
    categoryId: hardwareCat?.id,
    priorityId: mediumPri.id,
    source: "EMAIL",
    messages: [
      { body: "Thank you for your request. We'll assess your current hardware and get back to you within 3 business days.", authorId: agentUser.id },
    ],
  });

  console.log("✓ Mock tickets and messages seeded");

  console.log("\n✅ Database seeded successfully!");
  console.log("\nDemo accounts:");
  console.log("  admin@kinsen.gr       (Administrator)");
  console.log("  agent@kinsen.gr       (IT Agent)");
  console.log("  manager@kinsen.gr     (Dept. Manager)");
  console.log("  user@kinsen.gr        (User — has tickets)");
  console.log("  user2@kinsen.gr       (User — no tickets)");
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
