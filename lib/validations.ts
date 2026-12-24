import { z } from "zod";
import { resolutionTimeMinutesSchema } from "@/lib/resolution-time";
import { MAX_PROJECT_DURATION_DAYS } from "@/lib/project-duration";
import {
  MessageDirection,
  ProjectStatus,
  ActivityStatus,
  ActivityPriority,
  GoalStatus,
  Role,
  DependencyType,
  DepartmentRole,
  MicrosoftMappingSourceType,
  ProjectDatePrecision,
  ProjectQuarter,
} from "@prisma/client";

// ─── Ticket Schemas ────────────────────────────────────────────────────────────

export const createTicketSchema = z.object({
  title: z.string().min(5, "Title must be at least 5 characters").max(200),
  description: z.string().min(10, "Description must be at least 10 characters"),
  categoryId: z.string().optional(),
  priorityId: z.string().optional(),
  departmentId: z.string().optional(),
  subDepartmentId: z.string().optional(),
  projectId: z.string().optional(),
  activityId: z.string().optional(),
  // Ticket-only sharing — the requester creating this ticket is always
  // allowed to set these on their own ticket (owner bypass), see
  // POST /api/tickets.
  shareWithDepartment: z.boolean().default(false),
  // Only used when the requester has several active Departments and no
  // unique primary one — see lib/services/ticket-share-department-service.ts.
  shareDepartmentId: z.string().min(1).nullable().optional(),
  shareWithSubDepartment: z.boolean().default(false),
});

// POST /api/integrations/tickets — the server-to-server ticket-creation
// contract for external applications (see lib/services/integration-key-
// service.ts and lib/services/ticket-creation-service.ts). Deliberately
// `.strict()`: an unknown field (e.g. a caller trying to sneak in
// `departmentId`/`requesterId`/`statusId`) is a hard validation error
// rather than being silently dropped, so a misbehaving integration caller
// finds out immediately rather than assuming a field it sent was honored.
export const MAX_INTEGRATION_METADATA_BYTES = 10 * 1024;

export const createIntegrationTicketSchema = z
  .object({
    externalReferenceId: z.string().trim().min(1, "externalReferenceId is required").max(200),
    // Always required, unchanged — kept even when requesterMicrosoftUserId
    // is also supplied (see below). Backward-compatible by construction:
    // an existing integration that has never heard of Entra identity
    // fields sends exactly what it always has and nothing about its
    // behavior changes.
    requesterEmail: z.string().trim().email("requesterEmail must be a valid email address").max(320),
    requesterName: z.string().trim().min(1).max(200).optional(),
    // Entra `oid`/`tid` claims — optional, and only meaningful together.
    // See lib/services/requester-resolution-service.ts's
    // resolveOrCreateRequesterByEntraIdentity for how these are used:
    // oid becomes the PRIMARY identity signal (not email) once present,
    // with requesterEmail kept as a corroborating signal and as the
    // fallback/bootstrap path. Entra oid/tid are always GUIDs, hence the
    // length bound — not a strict format check, since this app has no
    // other precedent for rejecting a slightly-malformed GUID string
    // outright rather than just failing the lookup it's used for.
    requesterMicrosoftUserId: z.string().trim().min(1).max(100).optional(),
    requesterTenantId: z.string().trim().min(1).max(100).optional(),
    // Same lower bound as createTicketSchema above. The upper bound is new
    // here (createTicketSchema has none) — a human typing in the WEB form
    // self-limits in practice, but an external API caller doesn't, so this
    // endpoint bounds it explicitly rather than inheriting an unbounded field.
    title: z.string().min(5, "Title must be at least 5 characters").max(200),
    description: z.string().min(10, "Description must be at least 10 characters").max(50000, "Description must not exceed 50,000 characters"),
    // Real WHATWG URL parsing (new URL()), not a regex — rejects malformed
    // hosts/ports the same way the browser's own URL parser would, and
    // normalizes IDN hosts to punycode automatically. Beyond "is this a
    // valid URL", three explicit checks: only http/https (no javascript:,
    // data:, file:, etc.), no embedded credentials (https://user:pass@host
    // is rejected outright — never silently stripped), and a max length
    // matching the DB column's practical bound. sourceUrl is never fetched
    // server-side (it's only stored and later rendered as a clickable
    // target="_blank" link — see ticket-detail-client.tsx), so this
    // endpoint introduces no SSRF surface regardless of what host it
    // points to; localhost/private-network URLs are therefore deliberately
    // NOT blocked here (a self-hosted calling app on an internal address
    // is a legitimate case, and there is nothing server-side that would
    // ever dereference the URL). The URL's fragment (#...), if present, is
    // kept as-is as part of the stored string — it's meaningful only to
    // whatever the admin's own browser does when they click the link,
    // never parsed or acted on server-side.
    sourceUrl: z
      .string()
      .trim()
      .max(2000)
      .superRefine((value, ctx) => {
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "sourceUrl must be a valid URL" });
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "sourceUrl must use http or https" });
        }
        if (parsed.username || parsed.password) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "sourceUrl must not contain embedded credentials" });
        }
      })
      .optional(),
    categoryId: z.string().min(1).optional(),
    priorityId: z.string().min(1).optional(),
    subDepartmentId: z.string().min(1).optional(),
    // A plain JSON object (z.record already rejects arrays/primitives —
    // they have a different "parsed type" than "object" in Zod), capped at
    // ~10KB serialized so one caller's arbitrary metadata blob can never
    // become a storage/row-size problem.
    metadata: z
      .record(z.unknown())
      .optional()
      .refine(
        (value) => !value || Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_INTEGRATION_METADATA_BYTES,
        { message: `metadata must not exceed ${MAX_INTEGRATION_METADATA_BYTES} bytes when serialized` }
      ),
  })
  .strict()
  // An oid with no tenant to validate it against is not a usable identity
  // signal on its own — tid is what lets the route confirm the oid comes
  // from OUR configured Entra tenant before ever using it to resolve a
  // User. Enforced here (422, same as every other field-shape error on
  // this endpoint) rather than deeper in the resolution logic.
  .refine((data) => !data.requesterMicrosoftUserId || !!data.requesterTenantId, {
    message: "requesterTenantId is required when requesterMicrosoftUserId is supplied",
    path: ["requesterTenantId"],
  });

export type CreateIntegrationTicketInput = z.infer<typeof createIntegrationTicketSchema>;

// departmentId/subDepartmentId are deliberately NOT here — moving a ticket's
// department/sub-department goes through the dedicated, audited
// PATCH /api/tickets/[id]/department route (changeTicketDepartmentSchema
// below) instead, gated by ticket.department.change rather than whatever
// permission this generic update happens to be gated by.
export const updateTicketSchema = z.object({
  title: z.string().min(5).max(200).optional(),
  description: z.string().min(10).optional(),
  categoryId: z.string().nullable().optional(),
  priorityId: z.string().nullable().optional(),
  statusId: z.string().optional(),
  assignedAgentId: z.string().nullable().optional(),
  cancelReasonId: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  activityId: z.string().nullable().optional(),
  shareWithDepartment: z.boolean().optional(),
  // Explicit pick when turning sharing on — see ticket-share-department-service.ts.
  shareDepartmentId: z.string().min(1).nullable().optional(),
  shareWithSubDepartment: z.boolean().optional(),
});

// PATCH /api/tickets/[id]/department body — the one audited path for moving
// a ticket's department/sub-department (see decision #1 in the plan).
export const changeTicketDepartmentSchema = z.object({
  departmentId: z.string().min(1, "Department is required"),
  subDepartmentId: z.string().nullable().optional(),
});

export const replyTicketSchema = z.object({
  body: z.string().min(1, "Reply cannot be empty"),
  direction: z.nativeEnum(MessageDirection).default(MessageDirection.OUTBOUND),
  isInternal: z.boolean().default(false),
  // Candidate @mention user ids from the composer — NEVER trusted as-is;
  // only meaningful for an internal note (isInternal: true — see
  // app/api/tickets/[id]/reply/route.ts) and re-validated there against
  // lib/services/mention-service.ts's canonical ticket-view eligibility
  // check before anything is persisted or notified.
  mentionUserIds: z.array(z.string()).max(50).default([]),
});

export const assignTicketSchema = z.object({
  assignedAgentId: z.string().nullable(),
});

export const changeStatusSchema = z.object({
  statusId: z.string(),
  cancelReasonId: z.string().optional(),
  // Optional manual Resolution Time submitted WITH a resolution (target
  // status "Resolved" only). Omitted = leave the stored value untouched;
  // explicit null = clear it. See lib/resolution-time.ts.
  resolutionTimeMinutes: resolutionTimeMinutesSchema.optional(),
});

// Standalone Resolution Time edit — the key is REQUIRED (null clears), so a
// body that simply omits it can never be mistaken for "clear".
export const updateResolutionTimeSchema = z.object({
  resolutionTimeMinutes: resolutionTimeMinutesSchema,
});

// ─── Project Schemas ───────────────────────────────────────────────────────────

// A Project duration override (Expected Total Initial Days / Actual Total
// Days — see lib/project-duration.ts, the single canonical resolver).
// A number = manual override (whole, non-negative); null = reset to the
// automatically-calculated value; omitted = keep the current mode.
function projectDurationOverrideSchema(label: string) {
  return z
    .number({ invalid_type_error: `${label} must be a number` })
    .int(`${label} must be a whole number of days`)
    .nonnegative(`${label} cannot be negative`)
    .max(MAX_PROJECT_DURATION_DAYS, `${label} is too large`)
    .nullable()
    .optional();
}

// ─── Multi-Workspace: "Implemented by" ───────────────────────────────────────
// One or more implementing Departments (implementation Workspaces), each
// with an optional implementation Sub-department within that Department.
// Explicit, de-duplicated, >= 1 — validated again (active Departments,
// Sub-department ownership; an Activity's are independent of its Project's) in
// lib/services/workspace-assignment-service.ts.
export const implementationWorkspacesSchema = z
  .array(z.object({ departmentId: z.string().trim().min(1), subDepartmentId: z.string().trim().min(1).nullable().optional() }))
  .min(1, "Select at least one implementing department.")
  .refine((rows) => new Set(rows.map((r) => r.departmentId)).size === rows.length, "The same department was selected more than once.");

export const createProjectSchema = z.object({
  /** "Implemented by" — required for every new Project (route-enforced); optional on update (omit = unchanged). */
  implementationWorkspaces: implementationWorkspacesSchema.optional(),
  title: z.string().min(3, "Title must be at least 3 characters").max(200),
  description: z.string().optional(),
  // Canonical lifecycle state (legacy enum callers) and/or the configured
  // Project Status definition. Both optional: resolveProjectStatusWrite
  // (lib/services/project-status-service.ts) resolves them together —
  // contradictory values are rejected, and a new Project with neither gets
  // the default SYSTEM PLANNING status.
  status: z.nativeEnum(ProjectStatus).optional(),
  statusDefinitionId: z.string().trim().min(1).optional(),
  priority: z.number().int().min(1).max(3).default(2),
  departmentId: z.string().optional(),
  subDepartmentId: z.string().nullable().optional(),
  businessUnitId: z.string().optional(),
  // Nullable (not just optional) so an edit can explicitly clear either —
  // needed for a Facilities Services Project switching away from an exact
  // date (see lib/services/project-facilities-service.ts); every other
  // workspace simply never sends `null` here today, so this is a pure
  // widening, not a behavior change. `undefined` still means "leave
  // unchanged" wherever that distinction matters (PATCH).
  startDate: z.string().nullable().optional(),
  endDate: z.string().nullable().optional(),
  // Actual Total Days (startDate -> endDate) — see projectDurationOverrideSchema.
  actualTotalDaysOverride: projectDurationOverrideSchema("Actual Total Days"),
  successTarget: z.string().optional(),
  memberIds: z.array(z.string()).default([]),
  // Owner(s) of a MANUAL Project (owner-approved 2026-12-22): one or more
  // real, active users, system-wide. Omitted on create = the creator alone
  // (backward compatible); an explicit empty array is rejected. On PATCH
  // omitted = unchanged. The first id becomes the primary owner (ownerId)
  // on create; see app/api/projects/[id]/route.ts for the edit rule.
  ownerIds: z.array(z.string().trim().min(1)).min(1, "Select at least one Owner.").optional(),
  isGoal: z.boolean().default(false),
  // Audience — available on every Project, manual or request-origin.
  // Individual Users (audienceIds) were request-origin-only through Phase
  // 1; Phase 1.1 removes that restriction so manual Project
  // creation/editing can set it too, same as Departments/Business Units
  // (audienceDepartmentIds/audienceBusinessUnitIds — Phase 1, universal
  // from the start; see Project.audienceDepartments/audienceBusinessUnits'
  // own schema doc comment). Every id is independently re-verified
  // server-side against real, existing (and active, where applicable)
  // rows before being connected — never trusted as-is. `.partial()` below
  // (updateProjectSchema) makes all three optional on PATCH, same as every
  // other field on this schema; omitted means "leave unchanged," an empty
  // array means "clear." Project Owner semantics (ownerIds, request-origin
  // creation only) are explicitly UNCHANGED by this — see
  // createProjectFromRequestSchema below, still the only place ownerIds is
  // accepted.
  audienceIds: z.array(z.string()).default([]),
  audienceDepartmentIds: z.array(z.string()).default([]),
  audienceBusinessUnitIds: z.array(z.string()).default([]),
  // Responsible People (Phase 2) — a PERMANENT, independent relationship
  // (Project.responsiblePeople), never written into audienceIds/owners/
  // memberIds. Available on every Project, manual or request-origin,
  // regardless of Department or status — same universal availability and
  // "any active user in the system" re-verification (resolveSystemWideActiveUserIds
  // in lib/services/project-audience-service.ts) as audienceIds. Same
  // omitted-vs-explicit-empty-array PATCH convention as every field above.
  responsiblePeopleIds: z.array(z.string()).default([]),
});

export const updateProjectSchema = createProjectSchema.partial();

// POST /api/projects ONLY — deliberately never merged into
// createProjectSchema/updateProjectSchema itself (so PATCH /api/projects/[id]
// never accepts or has to strip this field; see that route's own `rest`
// spread straight into prisma.project.update, which has no matching
// column). Selects which Member-eligibility RULE this request enforces —
// never which users are actually accepted; every id is independently
// re-validated against whichever rule applies, same as always.
// "assignable" (the default — every pre-existing caller, in particular
// inline/ticket-linking Project creation, keeps sending this implicitly by
// simply omitting the field) preserves the historical `project.assignable`
// permission check untouched. "workspaceMembership" is sent ONLY by the
// standalone manual-creation form (components/projects/project-form.tsx),
// whose Members picker is itself now Workspace-DepartmentMembership-based
// (see GET /api/departments/[id]/members) — this keeps write-time
// validation honest with what that UI actually offered, without touching
// the semantics any other caller relies on.
export const createProjectMemberEligibilitySchema = z.object({
  memberEligibilitySource: z.enum(["assignable", "workspaceMembership"]).optional().default("assignable"),
});

// A plain number from the client — never trusted as-is for currency storage
// without re-validating precision here: non-negative, at most 2 decimal
// places (the refine check tolerates tiny floating-point representation
// error, e.g. 19.99 * 100 landing at 1998.9999999999998, rather than
// requiring exact binary equality), and capped well above any realistic
// amount (matches Decimal(10,2)'s own storage ceiling). Reused as-is (not
// duplicated) for Task Sub Type cost below — kept as its own factory
// (not a shared const) so every caller gets its own field-specific error
// messages.
function moneyAmountSchema(label: string) {
  return z
    .number({ invalid_type_error: `${label} must be a number` })
    .finite(`${label} must be a finite number`)
    .nonnegative(`${label} cannot be negative`)
    .max(99999999.99, `${label} is too large`)
    .refine((v) => Math.abs(Math.round(v * 100) - v * 100) < 1e-6, `${label} supports at most 2 decimal places`);
}

// The request-origin Project creation payload — POST
// /api/project-requests/[id]/project only (see
// createProjectFromApprovedRequest in lib/services/project-request-service.ts).
// Deliberately a SEPARATE schema from createProjectSchema, never merged
// into it: createProjectSchema must stay exactly as it is so normal/manual
// Project creation never requires (or even accepts) any of these fields —
// see this feature's own "UI visibility rule" and "malicious caller can't
// forge provenance into the generic create API" requirements.
//
// departmentId is deliberately OMITTED (not just optional) — the
// department is always the Project Request's own, authoritative and
// server-resolved, never a client choice in this flow.
export const createProjectFromRequestSchema = createProjectSchema
  .omit({ departmentId: true })
  .extend({
    // "Department Belongs to" for the new Project — optional; omitted means
    // the Project Request's own Department (the default shown in the form).
    // Any active Department (approved); changing it never touches the
    // Project Request, its approvals or obligations. Implementation
    // Workspaces ("Implemented by") are separate and REQUIRED — see
    // implementationWorkspaces (createProjectSchema) and
    // createProjectFromApprovedRequest.
    departmentId: z.string().trim().min(1).optional(),
    // The approver's own explicit choice of who should own the new
    // Project — one or more, re-verified server-side (every id must be a
    // real, active user — system-wide, NEVER Department-scoped, see
    // resolveSystemWideActiveUserIds in project-request-service.ts)
    // regardless of what the client sent. ownerIds[0] becomes the
    // canonical Project.ownerId; the full array becomes Project.owners.
    ownerIds: z.array(z.string().trim().min(1)).min(1, "Select at least one Owner."),
    // Optional — zero or more users who may follow this Project's progress
    // without being a Member or an Owner. Same system-wide (never
    // Department-scoped) re-verification as ownerIds above.
    audienceIds: z.array(z.string().trim().min(1)).default([]),
    // Business Unit Audience is NOT available when creating a Project from
    // a Project Request — the UI never offers it, and any non-empty value
    // here is rejected (never silently connected). An omitted key or an
    // empty array is accepted. Department Audience is unaffected, and
    // standalone Project creation/editing (createProjectSchema /
    // updateProjectSchema) keeps Business Unit Audience unchanged.
    audienceBusinessUnitIds: z
      .array(z.string())
      .max(0, "Business Units cannot be selected as Audience when creating a Project from a Project Request.")
      .optional(),
    expectedStartDate: z.string().min(1, "Expected Start Date is required."),
    expectedFinishDate: z.string().min(1, "Expected Finish Date is required."),
    // expectedTotalInitialDays itself is never accepted — it is always
    // resolved server-side (lib/project-duration.ts) from Expected
    // Start/Finish, unless this explicit manual override is supplied.
    expectedTotalInitialDaysOverride: projectDurationOverrideSchema("Expected Total Initial Days"),
    expenseTypeId: z.string().trim().min(1, "Select an Expense Type."),
    // Budget was REMOVED entirely (no replacement) — see
    // prisma/migrations/20261005090000_remove_project_budget_and_cost_columns.
    // Estimated Cost / Actual Cost are no longer client-submitted at all,
    // at creation or edit — both are now fully derived from the Project's
    // own Activities (lib/services/project-financials-service.ts), so
    // neither is a field on this schema any more.
    external: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    const start = new Date(data.expectedStartDate);
    const finish = new Date(data.expectedFinishDate);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(finish.getTime()) && finish < start) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["expectedFinishDate"], message: "Expected Finish Date cannot be before Expected Start Date." });
    }
  });

// The subset of request-origin-only fields a Project may have maintained
// LATER through the normal edit workflow (PATCH /api/projects/[id]) — never
// expectedTotalInitialDays directly (only via expectedTotalInitialDaysOverride,
// resolved server-side) and never projectOwnerId (ownership reassignment, if ever
// needed, is a separate concern outside this feature's scope). Every field
// here is optional on its own — a PATCH touching only, say, actualCost must
// still work without resupplying every other field — so the
// expectedFinishDate >= expectedStartDate invariant is re-checked against
// the EXISTING stored values at the route level instead of here (a pure
// schema-level refine can't see what's already in the database).
//
// Unlike createProjectFromRequestSchema (which stays strictly REQUIRED —
// this schema intentionally never weakens that), every field here is both
// OPTIONAL (the key may be omitted — "leave this field untouched") AND
// NULLABLE (the key may be explicitly `null` — "clear this field"). The
// route (PATCH /api/projects/[id]) relies on telling those two states
// apart: `undefined` passed through to Prisma leaves a column untouched,
// `null` sets it to NULL. external stays a plain boolean (no null) — it
// already defaults to false and the task this schema was last revised for
// explicitly asked not to introduce tri-state for it.
export const updateProjectRequestOriginFieldsSchema = z.object({
  expectedStartDate: z.string().min(1).nullable().optional(),
  expectedFinishDate: z.string().min(1).nullable().optional(),
  // number = manual override, null = reset to calculated, omitted = keep
  // current mode (see lib/project-duration.ts).
  expectedTotalInitialDaysOverride: projectDurationOverrideSchema("Expected Total Initial Days"),
  // Owner(s) — editable for a Request-origin Project with the SAME rule as
  // Project setup (createProjectFromRequestSchema.ownerIds): one or more
  // real, active users, system-wide. Omitted = unchanged. Manual Projects
  // use the same key through createProjectSchema.ownerIds.
  ownerIds: z.array(z.string().trim().min(1)).min(1, "Select at least one Owner.").optional(),
  expenseTypeId: z.string().trim().min(1).nullable().optional(),
  // Budget/Estimated Cost/Actual Cost are no longer editable fields at all
  // — see createProjectFromRequestSchema's own doc comment above. A client
  // sending any of these three keys now has them silently stripped by Zod
  // (unknown keys), never persisted.
  external: z.boolean().optional(),
});

// ─── Historical Project Request Import (Phase 3) ───────────────────────────
// A deliberately SEPARATE schema from createProjectRequestSchema/
// createProjectFromRequestSchema — Historical Import creates the
// ProjectRequest AND its Project together in one call (see
// createHistoricalProjectRequest in
// lib/services/project-request-historical-import-service.ts), so its
// required-field shape differs meaningfully from either normal-flow
// schema: requesterId/submittedAt/approverId/approvedAt/businessAssessment
// are all OPTIONAL (never fabricated when the source data doesn't support
// them), while departmentId, ownerIds, externalSourceId, and the Project's
// own projectStatus are REQUIRED (there is no separate request-origin
// Project-setup step to collect them later). Only ever accepted by the
// privileged, permission-gated POST /api/admin/project-requests/
// historical-import route — never the standard user-facing
// POST /api/project-requests endpoint.
// Phase 4.1 — see ProjectRequest.historicalSourceMetadata's own doc
// comment. `.strict()` so an unrecognized key (e.g. a future caller
// accidentally trying to smuggle in Ticket ID/Zoho Link, both explicitly
// out of scope) is rejected loudly rather than silently persisted.
export const historicalSourceMetadataSchema = z
  .object({
    feedbackUsers: z.string().trim().min(1).nullable().optional(),
    originalEstimatedCost: z.number().nullable().optional(),
    originalActualCost: z.number().nullable().optional(),
    originalTotalDays: z.number().int().nullable().optional(),
  })
  .strict();

export const createHistoricalProjectRequestSchema = z.object({
  title: z.string().trim().min(3, "Title must be at least 3 characters").max(200),
  // Phase 4.1 — optional/nullable: the real first import batch has at
  // least one source row with no description at all. Never fabricated;
  // renders as "Not recorded". STANDARD submissions are unaffected — this
  // schema is never used for those (createProjectRequestSchema still
  // requires it there).
  description: z.string().trim().max(5000).nullable().optional(),
  // Phase 4.1 — optional/nullable: no source column exists for this at
  // all in the real first import batch.
  importance: z.number().int().min(1).max(3).nullable().optional(),
  // Phase 4.1 — both optional/nullable, same reason as importance above.
  teamConcerned: z.string().trim().max(200).nullable().optional(),
  expectedBenefits: z.string().trim().max(5000).nullable().optional(),
  replacesExisting: z.boolean().default(false),
  replacementDescription: z.string().trim().max(5000).optional(),
  // A stable identifier from the external source system — required, so
  // every import is idempotency-checked; never left to an auto-generated
  // id a re-run couldn't recognize.
  externalSourceId: z.string().trim().min(1, "External source id is required"),

  // null = Department Belongs to unknown (historical only; DB CHECK allows it
  // only for HISTORICAL_IMPORT). Never defaulted.
  departmentId: z.string().trim().min(1, "Department is required").nullable(),
  // Multi-Workspace: the historical Project's implementation Workspaces.
  // Explicit when known; omitted → the record is implemented by its own
  // recorded Department (the same documented rule the multi-workspace
  // migration applied to every historical record), audited as such.
  implementationDepartmentIds: z.array(z.string().trim().min(1)).min(1).optional()
    .refine((ids) => !ids || new Set(ids).size === ids.length, "Each implementing department can be selected only once."),
  // true = explicitly NO implementation Workspace (never defaulted).
  noImplementationWorkspaces: z.literal(true).optional(),

  // All optional/nullable — set ONLY when the source data genuinely
  // supports them. `null` and omission are both "unknown", never a
  // fabricated value.
  requesterId: z.string().trim().min(1).nullable().optional(),
  requesterDepartmentId: z.string().trim().min(1).nullable().optional(),
  // Accepts an ISO date string (the request boundary's own transport
  // shape); the route converts to a real Date before calling the service.
  submittedAt: z.string().min(1).nullable().optional(),
  approverId: z.string().trim().min(1).nullable().optional(),
  approvedAt: z.string().min(1).nullable().optional(),
  businessAssessment: z.string().trim().max(5000).nullable().optional(),

  // The Project's OWN current lifecycle state — independent of the
  // request's (always APPROVED) status; see this feature's own "Preserve
  // Project lifecycle status independently from Request approval state."
  // Either the canonical status, the EXACT status definition (canonical
  // status derived from it), or both (must agree — checked by the service).
  projectStatus: z.nativeEnum(ProjectStatus).optional(),
  projectStatusDefinitionId: z.string().trim().min(1).optional(),
  // Manual Expected Total Initial Days (null allowed); omitted = automatic.
  expectedTotalInitialDays: z.number().int().min(0).nullable().optional(),
  projectTitle: z.string().trim().min(3).max(200).optional(),
  projectDescription: z.string().trim().max(5000).nullable().optional(),
  startDate: z.string().min(1).nullable().optional(),
  endDate: z.string().min(1).nullable().optional(),
  // Phase 4.1 — extends the historical contract to the same canonical
  // Expected Start/Finish fields createProjectFromApprovedRequest already
  // populates for a standard request-origin Project.
  expectedStartDate: z.string().min(1).nullable().optional(),
  expectedFinishDate: z.string().min(1).nullable().optional(),

  // Phase 4.1 — see historicalSourceMetadataSchema above.
  historicalSourceMetadata: historicalSourceMetadataSchema.nullable().optional(),

  ownerIds: z.array(z.string()).min(1, "At least one Project Owner is required"),
  audienceIds: z.array(z.string()).default([]),
  audienceDepartmentIds: z.array(z.string()).default([]),
  audienceBusinessUnitIds: z.array(z.string()).default([]),
  responsiblePeopleIds: z.array(z.string()).default([]),
})
  .refine((d) => !!d.projectStatus || !!d.projectStatusDefinitionId, { message: "Project status or status definition is required", path: ["projectStatus"] })
  .refine((d) => !(d.noImplementationWorkspaces && d.implementationDepartmentIds?.length), { message: "Choose implementing departments or none, not both.", path: ["implementationDepartmentIds"] });

export type CreateHistoricalProjectRequestSchemaInput = z.infer<typeof createHistoricalProjectRequestSchema>;

// Facilities Services-only Project metadata — a SEPARATE schema, merged in
// at each of the 3 creation paths and at PATCH /api/projects/[id], same
// "never baked into createProjectSchema itself" convention as
// updateProjectRequestOriginFieldsSchema above. Every field optional AND
// nullable — `undefined` means "untouched" (PATCH only; a create request
// simply never sends the key at all), `null` means "explicitly cleared".
// Whether any of these 15 keys is even ALLOWED on a given Project (it
// belonging to the Facilities Services Department) is a server-side
// business rule, not a Zod concern — see hasFacilitiesFieldsPresent/
// resolveFacilitiesWrite in lib/services/project-facilities-service.ts,
// the actual enforcement point in every route.
//
// Category/Estimated-Actual Cost/Notes are plain direct inputs — no
// resolver/derivation involved (unlike Start/End), so they're written
// straight through wherever facilitiesCompany/facilitiesLocation already
// are. The two cost fields reuse moneyAmountSchema verbatim (same
// non-negative/2-decimal-place/Decimal(10,2)-range rule as every other
// money input in this app) — never a bespoke precision rule.
//
// facilitiesPlannedForAnnualTargets/facilitiesIsBigProject are plain
// booleans — unlike every other field above, there is no tri-state
// "unset"/`null` to represent (the DB column itself is non-nullable,
// @default(false)), so these are `.optional()` only: omitted means
// "leave as-is" on a PATCH, and any explicit `true`/`false` (including
// false) is a real, intentional write — never nullable.
export const facilitiesProjectFieldsSchema = z.object({
  facilitiesCompany: z.string().trim().min(1).nullable().optional(),
  facilitiesLocation: z.string().trim().min(1).nullable().optional(),
  facilitiesStartPrecision: z.nativeEnum(ProjectDatePrecision).nullable().optional(),
  facilitiesStartQuarter: z.nativeEnum(ProjectQuarter).nullable().optional(),
  facilitiesStartYear: z.number().int().min(1900).max(2999).nullable().optional(),
  facilitiesEndPrecision: z.nativeEnum(ProjectDatePrecision).nullable().optional(),
  facilitiesEndQuarter: z.nativeEnum(ProjectQuarter).nullable().optional(),
  facilitiesEndYear: z.number().int().min(1900).max(2999).nullable().optional(),
  facilitiesCategory: z.string().trim().min(1).nullable().optional(),
  facilitiesEstimatedCost: moneyAmountSchema("Estimated Cost").nullable().optional(),
  facilitiesEstimatedCostNotes: z.string().trim().min(1).nullable().optional(),
  facilitiesActualCost: moneyAmountSchema("Actual Cost").nullable().optional(),
  facilitiesActualCostNotes: z.string().trim().min(1).nullable().optional(),
  facilitiesPlannedForAnnualTargets: z.boolean().optional(),
  facilitiesIsBigProject: z.boolean().optional(),
  // Project Scoring — the only two persisted inputs (Importance Score/
  // Score are derived, never accepted here). Nullable (explicit clear,
  // same as every other optional-rating field above) + strict integer
  // ranges, enforced server-side regardless of what a <select> UI already
  // constrains client-side.
  facilitiesProjectImportanceOverall: z.number().int().min(1, "Project Importance Overall must be 1, 2, or 3").max(3, "Project Importance Overall must be 1, 2, or 3").nullable().optional(),
  facilitiesProjectScore: z.number().int().min(1, "Project Score must be between 1 and 5").max(5, "Project Score must be between 1 and 5").nullable().optional(),
});

export const projectExpenseTypeSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  isActive: z.boolean().optional(),
});

// ─── Project Feedback Schema ────────────────────────────────────────────────────
// The ORIGINAL Project Request requester's evaluation of a delivered,
// request-origin Project — five independent 1-5 ratings (replacing the old
// single 1-10 satisfactionScore, see prisma/schema.prisma's ProjectFeedback
// model doc comment for the full migration/legacy-preservation story) plus
// a separate explicit requirementsDelivered boolean, never derived from the
// ratings. See POST /api/projects/[id]/feedback's own authorization checks
// (requester identity, Project completion, request-origin provenance are
// ALL re-verified server-side; this schema only validates shape).
// submittedByUserId/projectId/projectRequestId are never fields here —
// they're never accepted from the client at all, only ever set server-side
// from the authenticated session and the already-verified Project row.
//
// Integer 1-5 inclusive, one factory reused for all five questions so every
// field gets its own labeled error message. z.coerce is deliberately
// NOT used — this repo's other rating-shaped inputs are sent as real
// numbers by their own client components (a real <input type="radio">
// value, parsed to a number before it ever reaches this schema), never
// form-encoded strings.
function fiveScaleRatingSchema(label: string) {
  return z.number().int(`${label}: the rating must be a whole number.`).min(1, `${label}: select a rating from 1 to 5.`).max(5, `${label}: select a rating from 1 to 5.`);
}

export const projectFeedbackSchema = z.object({
  deliverySpeedRating: fiveScaleRatingSchema("Delivery"),
  communicationRating: fiveScaleRatingSchema("Communication"),
  functionalityRating: fiveScaleRatingSchema("Functionality"),
  easeOfUseRating: fiveScaleRatingSchema("Ease of Use"),
  overallRating: fiveScaleRatingSchema("Overall"),
  // A separate, explicit boolean answer — required (never defaulted),
  // same reasoning as the five ratings: an unanswered question must fail
  // validation rather than silently resolving to false.
  requirementsDelivered: z.boolean({ invalid_type_error: "Please indicate whether all agreed requirements were delivered." }),
  // Optional — an empty/whitespace-only string normalizes to undefined
  // (never persisted as an empty string), same convention as this
  // feature's own comments field is documented to use in the Prisma
  // schema. 2000 chars is a deliberately smaller ceiling than
  // createNoteSchema's 10,000 — feedback comments are a short evaluation,
  // not a running discussion thread. Unchanged by the replacement — the
  // SAME field/meaning the old model already used.
  comments: z
    .string()
    .trim()
    .max(2000, "Comments must not exceed 2,000 characters.")
    .optional()
    .transform((v) => (v === "" ? undefined : v)),
});

export type ProjectFeedbackInput = z.infer<typeof projectFeedbackSchema>;

// ─── Activity Sequence (reorder) Schema ─────────────────────────────────────────
// The full, ordered list of Activity ids for a request-origin Project's
// vertical sequence — see lib/services/activity-sequence-service.ts's
// reorderProjectActivities for the authoritative server-side validation
// (every id must belong to THIS Project, no duplicates, no partial list —
// re-verified there, never trusted from this shape check alone).
export const reorderActivitiesSchema = z.object({
  activityIds: z.array(z.string().trim().min(1)).min(1, "At least one Activity id is required."),
});

export type ReorderActivitiesInput = z.infer<typeof reorderActivitiesSchema>;

// ─── Activity Schemas ──────────────────────────────────────────────────────────

export const createActivitySchema = z.object({
  /** "Implemented by" — required for every new Activity (route-enforced); optional on update (omit = unchanged). */
  implementationWorkspaces: implementationWorkspacesSchema.optional(),
  title: z.string().min(3, "Title must be at least 3 characters").max(200),
  description: z.string().optional(),
  // Nullable (not just optional) so an update can explicitly clear it back
  // to Standalone — `undefined` means "leave unchanged", `null` means "make
  // Standalone", same distinction subDepartmentId below already uses.
  projectId: z.string().nullable().optional(),
  status: z.nativeEnum(ActivityStatus).default(ActivityStatus.TODO),
  priority: z.nativeEnum(ActivityPriority).default(ActivityPriority.MEDIUM),
  // "Related Users" (OPTIONAL for every Activity, request-origin included) —
  // this reuses the SAME field/relation every other Activity assignment
  // already uses; see this field's own canonical relation
  // (assignedUsers/"ActivityAssignees") in prisma/schema.prisma. No
  // separate "related users" relation was added.
  assignedUserIds: z.array(z.string()).default([]),
  departmentId: z.string().optional(),
  subDepartmentId: z.string().nullable().optional(),
  businessUnitId: z.string().optional(),
  // Nullable (not just optional) so an update can explicitly clear either
  // back to unset — same `undefined` = "leave unchanged" / `null` = "clear"
  // convention projectId/subDepartmentId/expectedStartDate/
  // expectedFinishDate already use on this same schema. Both are already
  // nullable at the DB level (ProjectActivity.startDate/dueDate); PATCH
  // /api/activities/[id] already branches on a literal `null` for both
  // (`startDate === null ? null : undefined`) — this was simply never
  // reachable before now, since no caller could get a `null` past this
  // schema. Harmless at creation too: POST /api/activities already treats
  // a falsy startDate/dueDate (so `null` included) as "don't set it",
  // identical to omitting the field.
  startDate: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
  isCompleted: z.boolean().default(false),
  // progress is deliberately NOT accepted here — it's fully derived from
  // status (per-department configurable, see
  // lib/activities/activity-progress.ts) and set server-side on every
  // write, never manually editable. Any progress a client sends is simply
  // dropped by Zod before it ever reaches the route handler.
  isMilestone: z.boolean().optional(),
  // Activity classification — independent, optional, available to EVERY
  // Activity (request-origin or not). Omitted = false at creation (DB
  // default) / unchanged on update; both may be true together.
  isExtraRequirement: z.boolean().optional(),
  isDayToDayTask: z.boolean().optional(),
  // ─── Request-origin-only Activity metadata ────────────────────────────
  // Every field below is OPTIONAL at the schema level — this is the SAME
  // single schema used for every Activity, manual or request-origin alike
  // (there is only one Activity creation endpoint, unlike Project's two
  // separate create paths). Requiredness for a request-origin parent
  // Project is enforced in the ROUTE (POST /api/activities and PATCH
  // .../[id]), AFTER resolving the parent Project server-side and checking
  // project.projectRequestId — never here, and never from a client flag.
  // expectedDays/actualDays/taskSubTypeCost are deliberately NOT fields on
  // this schema at all — every one of them is server-computed only.
  expectedStartDate: z.string().nullable().optional(),
  expectedFinishDate: z.string().nullable().optional(),
  // Owner — a NEW single-user field (see prisma/schema.prisma's
  // ProjectActivity.ownerId doc comment for why this isn't a reuse of the
  // legacy, unused singular `assignedUser`).
  ownerId: z.string().trim().min(1).nullable().optional(),
  // Task Type (see TaskType in prisma/schema.prisma — the former
  // ProjectRequestType/"Project Type," now an Activity classification) —
  // REQUIRED for every Activity, manual or request-origin alike, unlike
  // every other field in this "request-origin-only" block. `.partial()`
  // below (updateActivitySchema) still correctly makes it optional for
  // PATCH — editing an unrelated field never forces re-selecting it.
  taskTypeId: z.string().trim().min(1, "Task Type is required."),
  // Task Sub Type — RENAMED from this field's old name `taskTypeId` (see
  // TaskSubType in prisma/schema.prisma). Same optional-unless-
  // request-origin business semantics as before this rename, completely
  // unchanged — see requestOriginActivityMissingFields below.
  taskSubTypeId: z.string().trim().min(1).nullable().optional(),
  // Manual Estimated Cost — ONLY meaningful (and ONLY ever honored
  // server-side) when the submitted Task Sub Type currently has NO
  // configured cost (TaskSubType.cost === null); see POST /api/activities
  // and PATCH /api/activities/[id]'s own cost-resolution logic. A value
  // sent while the selected Task Sub Type DOES have a configured cost is
  // silently ignored — the configured cost always wins, never overridable
  // through this field. Reuses moneyAmountSchema verbatim — the same
  // exact-money convention as every other cost field in this app.
  manualEstimatedCost: moneyAmountSchema("Estimated Cost").optional(),
  // Manual Expected Days — EVERY Activity (request-origin, Project or
  // standalone). Same contract as the Project-level
  // expectedTotalInitialDaysOverride: a number sets a MANUAL value (kept
  // across later Expected date changes), null resets it to the automatic
  // working-day count of the Expected dates, omitted keeps the current mode.
  // See resolveActivityExpectedDays in lib/project-duration.ts.
  expectedDaysOverride: projectDurationOverrideSchema("Expected Days"),
  // Total Actual Days — same contract on the Activity's own Start/Due dates
  // (resolveActivityActualDays in lib/project-duration.ts): a number sets a
  // manual value, null resets to the working-day count, omitted keeps the mode.
  actualDaysOverride: projectDurationOverrideSchema("Total Actual Days"),
});

export const updateActivitySchema = createActivitySchema.partial();

// The exact set of request-origin-only fields required at INITIAL Activity
// creation when the parent Project itself originates from a Project Request
// (Related Users / assignedUserIds are deliberately NOT among them — optional)
// — re-checked in the route against the ALREADY-PARSED createActivitySchema
// output (not a separate schema merge) because, unlike Project's two
// distinct create endpoints, Activity has only ONE — see this schema's own
// doc comment above.
export function requestOriginActivityMissingFields(data: {
  expectedStartDate?: string | null;
  expectedFinishDate?: string | null;
  taskSubTypeId?: string | null;
  ownerId?: string | null;
}): string[] {
  const missing: string[] = [];
  if (!data.expectedStartDate) missing.push("expectedStartDate");
  if (!data.expectedFinishDate) missing.push("expectedFinishDate");
  if (!data.taskSubTypeId) missing.push("taskSubTypeId");
  if (!data.ownerId) missing.push("ownerId");
  return missing;
}

// Global reference data (see TaskSubType in prisma/schema.prisma — the
// renamed former ActivityTaskType/"Task Type") — cost is now OPTIONAL
// (some Task Sub Types, e.g. "Others"/"External", have no fixed
// predefined cost; omitting it or sending `null` means exactly that,
// never coerced to 0 — see TaskSubType's own schema doc comment). Reuses
// moneyAmountSchema verbatim when a cost IS supplied — the same
// exact-money convention as Project Budget/Estimated/Actual Cost, never a
// duplicated factory.
export const taskSubTypeSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  isActive: z.boolean().optional(),
  cost: moneyAmountSchema("Cost").nullable().optional(),
});

// ─── Notes Schemas ─────────────────────────────────────────────────────────────
// Shared by ProjectNote and ActivityNote — deliberately just a plain-text
// body. No isInternal/direction/visibility/email fields exist here or ever
// should: a Project/Activity note has exactly one concept (see
// components/notes/ and app/api/{projects,activities}/[id]/notes/route.ts).
// authorId is never accepted from the client — it always comes from the
// authenticated session in the route handler.

export const createNoteSchema = z.object({
  body: z.string().trim().min(1, "Note cannot be empty").max(10000, "Note must not exceed 10,000 characters"),
  // Candidate @mention user ids from the composer — NEVER trusted as-is;
  // re-validated in the route handler against
  // lib/services/mention-service.ts's canonical view-eligibility check
  // before anything is persisted or notified. See that module's doc
  // comment for the full security model.
  mentionUserIds: z.array(z.string()).max(50).default([]),
});

export type CreateNoteInput = z.infer<typeof createNoteSchema>;

export const createDependencySchema = z.object({
  predecessorId: z.string().min(1),
  successorId: z.string().min(1),
  type: z.nativeEnum(DependencyType).default(DependencyType.FINISH_TO_START),
});

// ─── Goal Schemas ──────────────────────────────────────────────────────────────

export const createGoalSchema = z.object({
  year: z.number().int().min(2020).max(2100),
  status: z.nativeEnum(GoalStatus).default(GoalStatus.NOT_STARTED),
  targetValue: z.number().optional(),
  currentValue: z.number().optional(),
  unit: z.string().optional(),
  projectIds: z.array(z.string()).default([]),
});

export const updateGoalSchema = createGoalSchema.partial();

// ─── Admin Schemas ─────────────────────────────────────────────────────────────

// A single "Department Memberships" row from the Add/Edit User dialog —
// exactly one of role/customRoleId, matching the same shape
// grantManualMembership's DepartmentRoleSelection already expects.
const departmentMembershipInputSchema = z
  .object({
    departmentId: z.string().min(1),
    role: z.nativeEnum(DepartmentRole).optional(),
    customRoleId: z.string().nullable().optional(),
  })
  .refine((data) => !!data.role !== !!data.customRoleId, {
    message: "Provide exactly one of role or customRoleId",
  });

export const updateUserRoleSchema = z.object({
  role: z.nativeEnum(Role),
  customRoleId: z.string().nullable().optional(),
  // Explicit admin action: protect the user's CURRENT Global Role from
  // Microsoft sign-in role sync (globalRoleSource = MANUAL) without changing
  // it — e.g. a custom Global Role assigned before role changes were
  // protected. Never implied by saving unrelated fields.
  protectGlobalRole: z.boolean().optional(),
  // departmentId is the legacy field name — primaryDepartmentId is the
  // preferred alias the Add/Edit User UI now sends; the route treats them
  // as the same write (see app/api/admin/users/[id]/route.ts).
  departmentId: z.string().nullable().optional(),
  primaryDepartmentId: z.string().nullable().optional(),
  // Explicit, separate action (REQUIRED DO #4) — never implied by setting
  // primaryDepartmentId above. Omitted entirely: lock state is left
  // exactly as it was. true/false: lock/unlock the user's CURRENT active
  // primary (see setPrimaryDepartmentLock). Composable with a primary
  // department change in the SAME request — the route applies the
  // department change first, then locks/unlocks whichever row ends up
  // primary as a result.
  primaryDepartmentLocked: z.boolean().optional(),
  // Explicit admin primary change / clear: keep access to the previous
  // primary department as a MANUAL grant (membership v2). Default true.
  keepPreviousDepartmentAccess: z.boolean().optional(),
  // The membership stateVersion the Edit User dialog was built from — checked
  // inside the membership service's locked transaction (409 on mismatch).
  expectedMembershipVersion: z.string().optional(),
  businessUnitId: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Email is required")
    .email("Invalid email address")
    .optional(),
});

export const createUserSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  email: z.string().trim().toLowerCase().email("Invalid email address"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  role: z.nativeEnum(Role).default(Role.USER),
  // Custom GLOBAL/BOTH-scope role (see getGlobalRoleOptions) — mirrors
  // updateUserRoleSchema's field. `role` still carries the required-column
  // placeholder (Role.USER) when this is set, exactly as the edit path
  // already does.
  customRoleId: z.string().nullable().optional(),
  // Legacy single-department field — kept for backward compatibility with
  // any other caller; the Add User UI now sends primaryDepartmentId +
  // departmentMemberships instead (see app/api/admin/users/route.ts).
  departmentId: z.string().optional(),
  primaryDepartmentId: z.string().nullable().optional(),
  departmentMemberships: z.array(departmentMembershipInputSchema).default([]),
  businessUnitId: z.string().optional(),
  isActive: z.boolean().default(true),
});

export const resetPasswordSchema = z.object({
  password: z.string().min(8, "Password must be at least 8 characters"),
});

// Deliberately not a full URL/hostname validator — just enough to catch
// obvious mistakes (spaces, missing a dot) while accepting anything a real
// registrar could issue, same permissiveness level as the rest of this
// file's domain-shaped fields.
const domainRegex = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export const createCompanySchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters"),
  domain: z.string().trim().toLowerCase().regex(domainRegex, "Enter a valid domain, e.g. company.com"),
});

export const updateCompanySchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").optional(),
  domain: z.string().trim().toLowerCase().regex(domainRegex, "Enter a valid domain, e.g. company.com").optional(),
});

export const createBusinessUnitSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters"),
  companyId: z.string().min(1, "Company is required"),
});

export const updateBusinessUnitSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").optional(),
  companyId: z.string().min(1, "Company is required").optional(),
});

export const createDepartmentSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  description: z.string().trim().min(1).optional(),
  // Manual Admin creation (POST /api/admin/departments — this schema's only
  // caller) requires a Company; Business Unit stays optional. Internal
  // creation (createDepartment() in lib/services/department-service.ts, used
  // by Microsoft/SQLGeneral sync and imports) is unaffected — it never goes
  // through this schema. Validated together by resolveDepartmentPlacement
  // (lib/services/department-placement-service.ts).
  companyId: z.string({ required_error: "Select a company" }).min(1, "Select a company"),
  businessUnitId: z.string().min(1).optional(),
});

export const updateDepartmentSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Slug is required")
    .regex(/^[a-z0-9-]+$/, "Slug may only contain lowercase letters, numbers and hyphens")
    .optional(),
  description: z.string().trim().nullable().optional(),
  // Placement (validated together by resolveDepartmentPlacement,
  // lib/services/department-placement-service.ts). companyId can be changed
  // but never cleared (deliberately not nullable). businessUnitId is
  // optional: null = no Business Unit, i.e. placed directly under the
  // Company. `.min(1)` rejects empty-string payloads outright.
  companyId: z.string().min(1, "Select a company").optional(),
  businessUnitId: z.string().min(1, "Select a business unit").nullable().optional(),
  isActive: z.boolean().optional(),
});

// Separate from updateDepartmentSchema on purpose — inbound email is gated
// by department.email.manage, a different permission than the general
// department.manageSettings/department.update fields above, and mixing them
// into one PATCH body would conflate the two checks. See
// PATCH /api/admin/departments/[id]/inbound-email.
export const updateDepartmentInboundEmailSchema = z.object({
  inboundEmail: z
    .string()
    .trim()
    .toLowerCase()
    .email("Enter a valid email address")
    .nullable(),
});

// ─── External Integrations (admin) ─────────────────────────────────────────────

// .strict() so a caller sending apiKeyHash/apiKeyPrefix/createdById/slug/
// isActive gets an explicit 422 rather than those fields being silently
// stripped (Zod's default for a plain z.object()) — createdById in
// particular must only ever come from the authenticated session, never the
// request body, and .strict() makes any attempt to smuggle it in visible
// as a rejected request instead of a quietly-ignored no-op.
export const createIntegrationSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
    departmentId: z.string().min(1, "departmentId is required"),
    defaultCategoryId: z.string().min(1).optional(),
    defaultPriorityId: z.string().min(1).optional(),
    baseUrl: z.string().trim().url("baseUrl must be a valid URL").max(2000).optional(),
  })
  .strict();

// Deliberately excludes apiKeyPrefix/apiKeyHash (rotation is its own
// dedicated endpoint, never a side effect of a general edit) and slug
// (immutable once created, matching Department's own id/slug stability
// convention — nothing else stores a slug-based reference to an
// integration, but keeping it stable avoids surprising an admin who copied
// it into their own notes/runbook).
export const updateIntegrationSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(100).optional(),
    departmentId: z.string().min(1).optional(),
    defaultCategoryId: z.string().min(1).nullable().optional(),
    defaultPriorityId: z.string().min(1).nullable().optional(),
    baseUrl: z.string().trim().url("baseUrl must be a valid URL").max(2000).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const createSubDepartmentSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  description: z.string().trim().min(1).optional(),
});

export const updateSubDepartmentSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  description: z.string().trim().nullable().optional(),
  isActive: z.boolean().optional(),
});

export const createCategorySchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  description: z.string().optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color").default("#6366f1"),
  // Required — every category belongs to exactly one department, there is
  // no more global/shared category. Enforced (with a clean department_required
  // error code) in the route, not here — kept nullable/optional in the schema
  // itself so that omission surfaces as that specific code, not a generic
  // Zod validation error.
  departmentId: z.string().nullable().optional(),
});

// departmentId deliberately excluded — moving a category between
// departments isn't supported by PATCH /api/admin/categories.
export const updateCategorySchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  description: z.string().optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color").optional(),
  isActive: z.boolean().optional(),
});

// ─── Department Membership Schemas (Phase 3) ────────────────────────────────────

// Either a built-in DepartmentRole or a custom department role (CustomRole,
// scope DEPARTMENT/BOTH) — never both. See getDepartmentRoleOptions()
// (lib/services/department-role-options-service.ts) for the unified list
// the "Add Member"/"Change Role" dropdown offers.
export const grantMembershipSchema = z
  .object({
    userId: z.string().min(1, "User is required"),
    role: z.nativeEnum(DepartmentRole).optional(),
    customRoleId: z.string().optional(),
  })
  .refine((data) => !!data.role !== !!data.customRoleId, {
    message: "Provide exactly one of role or customRoleId",
  });

// ─── Microsoft Mapping Schemas (Phase 3) ─────────────────────────────────────────

// Global Role is either a built-in Role enum value or a custom GLOBAL/BOTH-
// scope role (globalCustomRoleId, see
// lib/services/microsoft-mapping-role-options-service.ts) — never both;
// omitting both keeps the pre-existing "defaults to USER" behavior (applied
// in lib/services/microsoft-mapping-service.ts, not here, same reasoning as
// grantMembershipSchema above not using z.default() alongside a mutual-
// exclusion refine). Department Role is REQUIRED (an admin must make an
// explicit choice, no silent default) but, same idea, either the built-in
// enum or a custom DEPARTMENT/BOTH-scope role — never both.
export const createMicrosoftMappingSchema = z
  .object({
    sourceType: z.nativeEnum(MicrosoftMappingSourceType),
    microsoftValue: z.string().trim().min(1, "Value is required"),
    departmentId: z.string().min(1, "Department is required"),
    // Global Role (matches /admin/roles), not DepartmentRole — a stale client
    // sending an old DepartmentRole string (e.g. "AGENT_ASSIGNEE") is rejected
    // here automatically, since it isn't a member of Role.
    role: z.nativeEnum(Role).optional(),
    globalCustomRoleId: z.string().min(1).nullable().optional(),
    // DepartmentRole granted on the resulting DepartmentMembership —
    // independent of `role` above (see department-role-translation.ts).
    departmentRole: z.nativeEnum(DepartmentRole).optional(),
    departmentCustomRoleId: z.string().min(1).nullable().optional(),
    // FIND-006: required (and server-validated against the allowed-domain
    // set) only when sourceType is domain-scoped (today: PROFILE_JOB_TITLE) —
    // ignored for every other sourceType. See
    // lib/services/microsoft-mapping-service.ts's isDomainScopedMicrosoftMappingSourceType.
    domain: z.string().trim().min(1).optional(),
  })
  .refine((data) => !(data.role && data.globalCustomRoleId), {
    message: "Provide at most one of role or globalCustomRoleId",
    path: ["globalCustomRoleId"],
  })
  .refine((data) => !(data.departmentRole && data.departmentCustomRoleId), {
    message: "Provide at most one of departmentRole or departmentCustomRoleId",
    path: ["departmentCustomRoleId"],
  })
  .refine((data) => !!data.departmentRole || !!data.departmentCustomRoleId, {
    message: "Provide either departmentRole or departmentCustomRoleId",
    path: ["departmentRole"],
  });

export const updateMicrosoftMappingSchema = z
  .object({
    sourceType: z.nativeEnum(MicrosoftMappingSourceType).optional(),
    microsoftValue: z.string().trim().min(1, "Value is required").optional(),
    departmentId: z.string().min(1).optional(),
    role: z.nativeEnum(Role).optional(),
    globalCustomRoleId: z.string().min(1).nullable().optional(),
    departmentRole: z.nativeEnum(DepartmentRole).optional(),
    departmentCustomRoleId: z.string().min(1).nullable().optional(),
    isActive: z.boolean().optional(),
    domain: z.string().trim().min(1).optional(),
  })
  .refine((data) => !(data.role && data.globalCustomRoleId), {
    message: "Provide at most one of role or globalCustomRoleId",
    path: ["globalCustomRoleId"],
  })
  .refine((data) => !(data.departmentRole && data.departmentCustomRoleId), {
    message: "Provide at most one of departmentRole or departmentCustomRoleId",
    path: ["departmentCustomRoleId"],
  });

export const createPrioritySchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  level: z.number().int().min(1).max(10),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color"),
  // Required — every priority belongs to exactly one department, there is
  // no more global/shared priority. Enforced (with a clean department_required
  // error code) in the route, not here.
  departmentId: z.string().nullable().optional(),
});

// departmentId deliberately excluded — moving a priority between
// departments isn't supported by PATCH /api/admin/priorities.
export const updatePrioritySchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  level: z.number().int().min(1).max(10).optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color").optional(),
  isActive: z.boolean().optional(),
});

export const createStatusSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color"),
  isDefault: z.boolean().default(false),
  isClosed: z.boolean().default(false),
  order: z.number().int().default(0),
  // Required — every status belongs to exactly one department, there is no
  // more global/shared status. Enforced (with a clean department_required
  // error code) in the route, not here.
  departmentId: z.string().nullable().optional(),
});

// departmentId deliberately excluded — moving a status between departments
// isn't supported by PATCH /api/admin/statuses. Includes isActive (unlike
// createStatusSchema, since new statuses always start active via Prisma's
// own @default(true) and only PATCH ever needs to toggle it).
export const updateStatusSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Invalid color").optional(),
  isDefault: z.boolean().optional(),
  isClosed: z.boolean().optional(),
  isActive: z.boolean().optional(),
  order: z.number().int().optional(),
});

export const createCancelReasonSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  description: z.string().trim().max(500).optional(),
  // Nullable/omitted = global/shared reason. Only System Admin may create
  // one without a departmentId — enforced in the route, not here.
  departmentId: z.string().nullable().optional(),
});

export const updateCancelReasonSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().optional(),
});

// ─── Auth Schemas ──────────────────────────────────────────────────────────────

export const adminLoginSchema = z.object({
  // Normalized the same way every User row is stored (see
  // lib/services/email-identity.ts) — without this, a credentials login
  // typed as "Admin@Kinsen.gr" would fail to match the stored
  // "admin@kinsen.gr" row even though the account genuinely exists.
  email: z.string().trim().toLowerCase().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
});

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Current password is required"),
    newPassword: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .regex(/[A-Z]/, "Must contain at least one uppercase letter")
      .regex(/[a-z]/, "Must contain at least one lowercase letter")
      .regex(/[0-9]/, "Must contain at least one number")
      .regex(/[^A-Za-z0-9]/, "Must contain at least one special character"),
    confirmPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

// Optional free text: trimmed; omitted, null, empty and whitespace-only
// values all normalize to null. When a value IS present it must still
// satisfy `max` (and `min`, if given).
function optionalTrimmedText(max: number, min?: { length: number; message: string }) {
  return z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null))
    .refine((v) => v === null || !min || v.length >= min.length, { message: min?.message });
}

// ─── Project Request Form Schemas ──────────────────────────────────────────────
// Client-submittable fields ONLY — requesterId, status, and every
// approval/audit field (including businessAssessment, now an APPROVER-side
// field written only at decision time — see projectRequestApprovalDecisionSchema
// below) are always server-derived (see lib/services/project-request-service.ts)
// and never accepted here.
// `departmentId` is accepted as the caller's CHOICE among their own real
// memberships, never trusted as an authorization decision by itself — the
// route re-verifies it via resolveDepartmentForRequest before it's ever used.

/**
 * Project Request "Team Concerned" — Department ids of any Company, optional,
 * empty by default, no duplicates. Shared by creation and the Administrator's
 * edit; existence / active status is re-checked server-side
 * (validateTeamConcernedDepartmentIds).
 */
export const teamConcernedDepartmentIdsSchema = z
  .array(z.string().trim().min(1))
  .max(100, "Select at most 100 departments")
  .refine((ids) => new Set(ids).size === ids.length, "The same department was selected more than once")
  .default([]);

export const createProjectRequestSchema = z
  .object({
    title: z.string().trim().min(3, "Title must be at least 3 characters").max(200),
    // OPTIONAL (like Team concerned / Expected benefits): omitted, null, empty
    // or whitespace-only → null; a populated value keeps its length rules.
    description: optionalTrimmedText(5000, { length: 10, message: "Description must be at least 10 characters" }),
    // Reuses Project's own 1(Low)/2(Medium)/3(High) Int scale — see
    // lib/project-priority.ts. Never a second/independent importance mapping.
    importance: z.number().int().min(1).max(3),
    // Project Type / the former ProjectRequestType is deliberately NOT
    // accepted here any more — that classification moved to Activity (see
    // TaskType in prisma/schema.prisma). A client sending `projectTypeId`
    // has it silently stripped (Zod's default unknown-key behavior), never
    // persisted; ProjectRequest.projectTypeId stays null for every NEW
    // request going forward.
    // Both OPTIONAL — an omitted/null/empty/whitespace-only value is
    // normalized to null (see optionalTrimmedText). A populated value keeps
    // its original minimum/maximum length rules.
    teamConcerned: optionalTrimmedText(200, { length: 2, message: "Team concerned must be at least 2 characters" }),
    // Team Concerned as Department ids — see teamConcernedDepartmentIdsSchema.
    // The free-text `teamConcerned` above is kept only for historical rows /
    // other callers.
    teamConcernedDepartmentIds: teamConcernedDepartmentIdsSchema,
    expectedBenefits: optionalTrimmedText(5000, { length: 10, message: "Expected benefits must be at least 10 characters" }),
    // businessAssessment is deliberately NOT accepted here — it moved to the
    // approver's decision (see projectRequestApprovalDecisionSchema). Any
    // businessAssessment a client sends in the create payload is discarded
    // server-side (zod's default strip-unknown-keys behavior), never
    // persisted anywhere.
    replacesExisting: z.boolean().default(false),
    // Required (trimmed, non-empty) EXACTLY when replacesExisting is true —
    // enforced below via .superRefine, never trusted from client state or
    // HTML `required` alone. When replacesExisting is false, ANY value sent
    // here (forged or otherwise) is simply discarded — the route always
    // persists null in that case (see POST /api/project-requests), never
    // whatever a client happened to submit. max(5000) matches every other
    // free-text Project Request field.
    replacementDescription: z.string().trim().max(5000).optional(),
    // REQUIRED destination Department (who the request is for) — any ACTIVE
    // Department in any Company, independent of the requester's own
    // memberships; existence + active re-checked server-side
    // (resolveProjectRequestDestinationDepartment).
    departmentId: z.string({ required_error: "Select the department this request is for" }).trim().min(1, "Select the department this request is for"),
    // Intermediate Approver(s): ANY active application user (any Company /
    // Department / Workspace) except the requester — the verified manager is
    // only the UI's default. Existence, activeness and self-approval are
    // re-checked server-side (resolveIntermediateApprovers).
    intermediateApproverIds: z
      .array(z.string().min(1))
      .refine((ids) => new Set(ids).size === ids.length, "The same approver was selected more than once"),
    // Explicit opt-out of Intermediate Approval — available to EVERY
    // requester (no permission). When true, no manager selection or
    // SQLGeneral resolution happens and intermediateApproverIds is ignored.
    // Off by default.
    skipIntermediateApproval: z.boolean().default(false),
    // Skip Final Approval — honoured ONLY when the requester holds the
    // effective projectRequest.skipFinalApproval for the request's resolved
    // department (re-checked server-side; an unauthorized attempt is
    // rejected, never silently ignored). Off by default.
    skipFinalApproval: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.replacesExisting && !data.replacementDescription) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Describe the existing solution or project that this request will replace.",
        path: ["replacementDescription"],
      });
    }
  });

// businessAssessment is OPTIONAL for every FINAL decision (both approve and
// reject) — the approver's own contextual justification, never the
// requester's. max(5000) matches every other large Project Request text
// field. Omitted/null/empty/whitespace-only is normalized to null.
//
// FINAL approval is responsible ONLY for the approval decision itself —
// it no longer creates a Project (that moved to a dedicated follow-up step,
// see POST /api/project-requests/[id]/project and
// createProjectFromApprovedRequest in lib/services/project-request-service.ts),
// so this schema no longer accepts/requires a projectOwnerId at all.
export const projectRequestApprovalDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  businessAssessment: optionalTrimmedText(5000),
});

// The intermediate stage deliberately does NOT require a Business
// Assessment (confirmed with the user: only the FINAL decision needs one) —
// accepted here only as optional free text, trimmed, capped at 5000 like
// every other large Project Request text field. No projectOwnerId either:
// a Project is only ever created once the FINAL stage approves, never from
// an intermediate decision.
export const projectRequestIntermediateApprovalDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  businessAssessment: z.string().trim().max(5000).optional(),
});

// ─── Project Request administration (global ADMIN only) ───────────────────────
// POST /api/project-requests/[id]/admin — every action carries a MANDATORY
// reason, persisted in ProjectRequestAuditEvent. Field rules for "edit" are
// the same as createProjectRequestSchema's (same limits/minimums).
const adminReasonSchema = z.string().trim().min(5, "Give a reason of at least 5 characters").max(2000);

export const projectRequestAdminActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    reason: adminReasonSchema,
    title: z.string().trim().min(3, "Title must be at least 3 characters").max(200),
    // OPTIONAL (like Team concerned / Expected benefits): omitted, null, empty
    // or whitespace-only → null; a populated value keeps its length rules.
    description: optionalTrimmedText(5000, { length: 10, message: "Description must be at least 10 characters" }),
    importance: z.number().int().min(1).max(3),
    // Team Concerned is edited as Departments (same rules as creation); the
    // historical free-text value is never written here — it stays as stored
    // and is shown read-only.
    teamConcernedDepartmentIds: teamConcernedDepartmentIdsSchema,
    expectedBenefits: optionalTrimmedText(5000, { length: 10, message: "Expected benefits must be at least 10 characters" }),
    replacesExisting: z.boolean(),
    replacementDescription: z.string().trim().max(5000).optional(),
    departmentId: z.string().trim().min(1, "Select the department this request is for"),
  }),
  z.object({
    action: z.literal("reassign_intermediate"),
    reason: adminReasonSchema,
    /** The complete set of OUTSTANDING intermediate approvers after reassignment (decided rows are preserved and cannot be changed). */
    approverIds: z
      .array(z.string().min(1))
      .min(1, "Select at least one intermediate approver")
      .refine((ids) => new Set(ids).size === ids.length, "The same approver was selected more than once"),
  }),
  z.object({ action: z.literal("override_intermediate"), reason: adminReasonSchema, decision: z.enum(["approve", "reject"]) }),
  z.object({ action: z.literal("skip_intermediate"), reason: adminReasonSchema }),
  z.object({ action: z.literal("skip_final"), reason: adminReasonSchema }),
  // FINAL decision on administrative authority (no ordinary grant) — performed by the
  // existing transactional decideApproval with an administrativeOverrideReason.
  z.object({
    action: z.literal("override_final"),
    reason: adminReasonSchema,
    decision: z.enum(["approve", "reject"]),
    businessAssessment: z.string().trim().max(5000).optional(),
  }),
]);
export type ProjectRequestAdminActionInput = z.infer<typeof projectRequestAdminActionSchema>;

// Task Type (formerly "Project Request Type" / "Project Type" on
// ProjectRequest — see TaskType in prisma/schema.prisma for the full move
// to an Activity classification). Identity/name + lifecycle (isActive)
// only — NO cost field, unlike Task Sub Type (`taskSubTypeSchema` above),
// which this must never be confused with.
export const taskTypeSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  isActive: z.boolean().optional(),
});

// ─── Types ─────────────────────────────────────────────────────────────────────

export type CreateTicketInput = z.infer<typeof createTicketSchema>;
export type UpdateTicketInput = z.infer<typeof updateTicketSchema>;
export type ReplyTicketInput = z.infer<typeof replyTicketSchema>;
export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type FacilitiesProjectFieldsInput = z.infer<typeof facilitiesProjectFieldsSchema>;
export type CreateActivityInput = z.infer<typeof createActivitySchema>;
export type UpdateActivityInput = z.infer<typeof updateActivitySchema>;
export type CreateGoalInput = z.infer<typeof createGoalSchema>;
export type UpdateGoalInput = z.infer<typeof updateGoalSchema>;
export type UpdateUserRoleInput = z.infer<typeof updateUserRoleSchema>;
export type CreateUserInput = z.infer<typeof createUserSchema>;
export type AdminLoginInput = z.infer<typeof adminLoginSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type CreateProjectRequestInput = z.infer<typeof createProjectRequestSchema>;
export type ProjectRequestApprovalDecisionInput = z.infer<typeof projectRequestApprovalDecisionSchema>;
export type ProjectRequestIntermediateApprovalDecisionInput = z.infer<typeof projectRequestIntermediateApprovalDecisionSchema>;
export type TaskTypeInput = z.infer<typeof taskTypeSchema>;
export type TaskSubTypeInput = z.infer<typeof taskSubTypeSchema>;
export type CreateProjectFromRequestInput = z.infer<typeof createProjectFromRequestSchema>;
export type ProjectExpenseTypeInput = z.infer<typeof projectExpenseTypeSchema>;
