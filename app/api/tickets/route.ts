import { canViewTicketLinkTargets } from "@/lib/services/ticket-link-access-service";
import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import {
  buildTicketListWhere,
  resolveTicketDestinationDepartment,
  departmentDenialMessage,
  departmentDenialStatus,
  resolveDefaultStatusId,
  validateTicketProjectActivityLink,
  validateTicketConfigOwnership,
  getNavVisibilityFlags,
  hasEffectiveEntityPermission,
} from "@/lib/services/department-scope-service";
import { getActiveWorkspace } from "@/lib/services/workspace-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { createTicketAtomic } from "@/lib/services/ticket-creation-service";
import { resolveShareDepartment } from "@/lib/services/ticket-share-department-service";
import { isOwnDepartmentTicketCreationAllowed, OWN_DEPARTMENT_DENIAL_CODE, OWN_DEPARTMENT_DENIAL_MESSAGE } from "@/lib/services/own-department-ticket-rule";
import { createTicketSchema } from "@/lib/validations";
import { notifyRequesterCreated, notifyDepartmentOfNewTicket } from "@/lib/ticket-notification-service";

export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();

    // Same union app/(main)/tickets/page.tsx and the sidebar use — a raw
    // hasPermission(...) call only sees GLOBAL grants and would 403 a user
    // whose ticket.view comes solely from a department built-in/custom role,
    // even though buildTicketListWhere below already scopes correctly.
    const canView = (
      await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId)
    ).canViewTickets;
    if (!canView) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    const { searchParams } = new URL(req.url);

    const page = parseInt(searchParams.get("page") ?? "1");
    const limit = parseInt(searchParams.get("limit") ?? "20");
    const search = searchParams.get("search") ?? "";
    const statusId = searchParams.get("statusId");
    const priorityId = searchParams.get("priorityId");
    const categoryId = searchParams.get("categoryId");
    const assignedAgentId = searchParams.get("assignedAgentId");
    const departmentId = searchParams.get("departmentId");
    const subDepartmentId = searchParams.get("subDepartmentId");
    const source = searchParams.get("source"); // WEB | EMAIL | API
    const createdAfter = searchParams.get("createdAfter");
    const createdBefore = searchParams.get("createdBefore");
    const sortBy = searchParams.get("sortBy") ?? "createdAt"; // createdAt | updatedAt | priority | status
    const sortDir = (searchParams.get("sortDir") ?? "desc") as "asc" | "desc";
    const unassigned = searchParams.get("unassigned") === "true";
    const myOnly = searchParams.get("myOnly") === "true";
    const projectId = searchParams.get("projectId");
    const activityId = searchParams.get("activityId");

    const skip = (page - 1) * limit;

    // Department-scoped visibility — never trust a client-supplied
    // departmentId; buildTicketListWhere validates it against real
    // membership, or unions the caller's accessible departments if omitted.
    // Every other filter below is AND-ed alongside it (not merged into the
    // same object) so it can never accidentally clobber the scope's own OR
    // clause (own-tickets-only vs full department view).
    const scope = await buildTicketListWhere(session.user.id, session.user.role, departmentId);
    if ("denied" in scope) {
      return NextResponse.json({ error: "You don't have access to this department" }, { status: 403 });
    }

    const andConditions: any[] = [scope];
    if (myOnly) andConditions.push({ requesterId: session.user.id });
    // A narrowing filter within whatever department scope already resolved
    // above — never a second access-control dimension (see Decision §0.5).
    if (subDepartmentId) andConditions.push({ subDepartmentId });

    if (search) {
      const numSearch = parseInt(search);
      andConditions.push({
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
          { requester: { name: { contains: search, mode: "insensitive" } } },
          { requester: { email: { contains: search, mode: "insensitive" } } },
          ...(!isNaN(numSearch) ? [{ ticketNumber: numSearch }] : []),
        ],
      });
    }
    if (statusId) andConditions.push({ statusId });
    if (priorityId) andConditions.push({ priorityId });
    if (categoryId) andConditions.push({ categoryId });
    if (source) andConditions.push({ source });
    if (unassigned) {
      andConditions.push({ assignedAgentId: null });
    } else if (assignedAgentId) {
      andConditions.push({ assignedAgentId });
    }
    if (createdAfter || createdBefore) {
      andConditions.push({
        createdAt: {
          ...(createdAfter ? { gte: new Date(createdAfter) } : {}),
          ...(createdBefore ? { lte: new Date(createdBefore) } : {}),
        },
      });
    }
    if (projectId) andConditions.push({ projectId });
    if (activityId) andConditions.push({ activityId });

    const where: any = { AND: andConditions };

    // `id` as a secondary key is required for deterministic skip/take
    // pagination whenever rows can share the exact same primary sort value
    // (e.g. several tickets created in the same millisecond, or the same
    // priority/status) — without it, two separate paginated requests
    // against the identical where/orderBy can return overlapping or
    // missing rows, since Postgres is free to order ties differently each
    // time. Same reasoning as lib/list-sort.ts's resolveListSort (used by
    // app/(main)/tickets/page.tsx itself), which this intentionally mirrors
    // without adopting its different default-direction-for-an-explicit-key
    // behavior — this endpoint's own existing sortBy/sortDir semantics are
    // unchanged, only now provably stable across pages.
    const orderBy: any[] =
      sortBy === "priority"
        ? [{ priority: { level: sortDir } }, { id: "asc" }]
        : sortBy === "status"
        ? [{ status: { order: sortDir } }, { id: "asc" }]
        : [{ [sortBy]: sortDir }, { id: "asc" }];

    const [tickets, total] = await Promise.all([
      prisma.ticket.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          requester: { select: { id: true, name: true, email: true, image: true } },
          assignedAgent: { select: { id: true, name: true, email: true, image: true } },
          status: { select: { id: true, name: true, color: true } },
          priority: { select: { id: true, name: true, color: true, level: true } },
          category: { select: { id: true, name: true, color: true } },
          department: { select: { id: true, name: true } },
          project: { select: { id: true, title: true } },
          _count: { select: { messages: true, attachments: true } },
        },
      }),
      prisma.ticket.count({ where }),
    ]);

    return NextResponse.json({
      tickets,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();

    const body = await req.json();
    const data = createTicketSchema.parse(body);

    // A ticket attached to a project must live in that project's department
    // — inherit it if the caller didn't specify one. The actual scope/pair
    // validation (project exists, belongs to this department, activity
    // exists/matches) happens once below via validateTicketProjectActivityLink,
    // after the department is fully resolved.
    let effectiveRequestedDepartmentId = data.departmentId;
    if (data.projectId) {
      const project = await prisma.project.findUnique({
        where: { id: data.projectId },
        select: { departmentId: true },
      });
      if (!project) {
        return NextResponse.json({ error: "Project not found", code: "project_not_found" }, { status: 404 });
      }
      effectiveRequestedDepartmentId = data.departmentId ?? project.departmentId ?? undefined;
    }

    // Still nothing explicit (no body departmentId, no linked project) —
    // fall back to the caller's active workspace (Phase 2B) instead of
    // resolveDepartmentForCreate's own primary/sole-membership fallback,
    // so creation respects a workspace the user explicitly switched to.
    if (!effectiveRequestedDepartmentId) {
      const activeWorkspace = await getActiveWorkspace(session.user.id, session.user.role);
      effectiveRequestedDepartmentId = activeWorkspace.departmentId ?? undefined;
    }

    // The sole authoritative ticket.create check. Deliberately
    // resolveTicketDestinationDepartment, NOT resolveDepartmentForCreate
    // (which Project/Activity creation still uses, and correctly still
    // requires DepartmentMembership in the department being created into) —
    // a ticket's destination department is who it's being SENT TO, not a
    // department the requester must already operate inside of (e.g. a
    // Finance user addressing a ticket to IT without ever holding an IT
    // DepartmentMembership row). Authorization here is two independent
    // checks: can this user submit a ticket AT ALL (department-scoped
    // ticket.create ANYWHERE, or global, or the ADMIN/DIRECTOR bypass —
    // never dependent on which department they pick), and is the requested
    // department a real, active department accepting new tickets (never
    // dependent on the requester's membership in it). A prior standalone
    // `hasPermission(role, "ticket.create", customRoleId)` pre-check used to
    // gate this route first — GLOBAL-only, so it wrongly 403'd a user whose
    // ticket.create came solely from a department built-in/custom role
    // before ever reaching this check. Removed rather than fixed-in-place,
    // since this resolver already IS the correct, single check.
    const deptResolution = await resolveTicketDestinationDepartment(
      session.user.id,
      session.user.role,
      session.user.customRoleId,
      effectiveRequestedDepartmentId
    );
    if ("denied" in deptResolution) {
      return NextResponse.json(
        { error: departmentDenialMessage(deptResolution.denied) },
        { status: departmentDenialStatus(deptResolution.denied) }
      );
    }

    // Create Tickets to Own Department — an additional restriction on top of
    // the creation rules above (never a grant): addressing a ticket to a
    // department the caller holds an ACTIVE membership in requires
    // ticket.createOwnDepartment there (ADMIN/DIRECTOR exempt). Evaluated
    // against the RESOLVED destination and fresh membership/permission
    // data — never the client's filtered list or the active workspace. See
    // lib/services/own-department-ticket-rule.ts.
    if (!(await isOwnDepartmentTicketCreationAllowed(session.user.id, session.user.role, session.user.customRoleId, deptResolution.departmentId))) {
      return NextResponse.json({ error: OWN_DEPARTMENT_DENIAL_MESSAGE, code: OWN_DEPARTMENT_DENIAL_CODE }, { status: 403 });
    }

    if (data.projectId || data.activityId) {
      // Linking a ticket to a Project/Activity at creation time is the same
      // independently-grantable permission as the PATCH route (see
      // app/api/tickets/[id]/route.ts) — DEPARTMENT-SCOPED to the ticket's
      // actual resolved destination department (hasEffectiveEntityPermission:
      // the union of a global grant and an active DepartmentMembership/
      // custom Department role grant FOR deptResolution.departmentId
      // specifically), never a raw role===ADMIN comparison. Checked here,
      // AFTER deptResolution above — not earlier — because the destination
      // department (never a client-supplied departmentId taken at face
      // value; resolveTicketDestinationDepartment already validated it,
      // inheriting the linked project's own department when relevant) is
      // the only authoritative department this permission can be evaluated
      // against.
      const canLinkProjectActivity = await hasEffectiveEntityPermission(
        session.user.id,
        session.user.role,
        session.user.customRoleId,
        deptResolution.departmentId,
        "ticket.linkProjectActivity"
      );
      if (!canLinkProjectActivity) {
        return NextResponse.json(
          { error: "You don't have permission to link tickets to projects or activities.", code: "missing_permission" },
          { status: 403 }
        );
      }

      const linkValidation = await validateTicketProjectActivityLink(
        deptResolution.departmentId,
        data.projectId ?? null,
        data.activityId ?? null
      );
      if (!linkValidation.ok) {
        return NextResponse.json({ error: linkValidation.message, code: linkValidation.code }, { status: linkValidation.code === "project_not_found" || linkValidation.code === "activity_not_found" ? 404 : 400 });
      }
      // Department matching never bypasses record visibility.
      if (!(await canViewTicketLinkTargets({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, data.projectId ?? null, data.activityId ?? null))) {
        return NextResponse.json({ error: "You can't link this ticket to a project or activity you don't have access to.", code: "forbidden_link_target" }, { status: 403 });
      }
    }

    if (data.subDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(data.subDepartmentId, deptResolution.departmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to this ticket's department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    // Department-specific default status wins if the target department has
    // one configured; otherwise the global default — see
    // resolveDefaultStatusId in department-scope-service.ts.
    const defaultStatusId = await resolveDefaultStatusId(deptResolution.departmentId);

    if (!defaultStatusId) {
      return NextResponse.json(
        { error: "No default status configured" },
        { status: 500 }
      );
    }

    // categoryId/priorityId ARE accepted directly from the client (statusId
    // above never is — it's always server-resolved) — never trust that a
    // submitted id actually belongs to this department without checking:
    // TicketCategory/TicketPriority are department-owned config tables, and
    // accepting a foreign department's row here is exactly how a real
    // cross-department data-integrity bug was previously introduced (see
    // scripts/repair-ticket-config-department-mismatch.ts).
    if (data.categoryId || data.priorityId) {
      const ownership = await validateTicketConfigOwnership(deptResolution.departmentId, {
        categoryId: data.categoryId,
        priorityId: data.priorityId,
      });
      if (!ownership.ok) {
        return NextResponse.json({ error: ownership.message, code: `${ownership.field}_department_mismatch` }, { status: 400 });
      }
    }

    // "Share with my department" → the requester's own Department, resolved
    // here (never the destination department, never trusted blindly from
    // the client — an explicit pick must be one of their memberships).
    let sharedWithDepartmentId: string | null = null;
    if (data.shareWithDepartment) {
      const share = await resolveShareDepartment(session.user.id, data.shareDepartmentId);
      if (!share.ok) return NextResponse.json({ error: share.error, code: share.code, options: share.options }, { status: share.status });
      sharedWithDepartmentId = share.departmentId;
    }

    const ticket = await createTicketAtomic(
      {
        title: data.title,
        description: data.description,
        source: "WEB",
        requesterId: session.user.id,
        statusId: defaultStatusId,
        categoryId: data.categoryId,
        priorityId: data.priorityId,
        departmentId: deptResolution.departmentId,
        subDepartmentId: data.subDepartmentId,
        projectId: data.projectId,
        activityId: data.activityId,
        // The requester is always the creator, so both share flags are
        // accepted unconditionally (owner bypass) — still defensively
        // coerced server-side per "shareWithSubDepartment requires a
        // subDepartmentId", not just relying on the UI disabling the checkbox.
        shareWithDepartment: data.shareWithDepartment,
        sharedWithDepartmentId,
        shareWithSubDepartment: data.subDepartmentId ? data.shareWithSubDepartment : false,
      },
      { changedById: session.user.id, description: "Ticket created" }
    );

    // TEMPORARY development-only diagnostic tracing — see the matching
    // notifyDiag() calls in lib/ticket-notification-service.ts.
    if (process.env.NODE_ENV !== "production") {
      console.log("[notify-diag] POST /api/tickets:ticket-created", JSON.stringify({ ticketId: ticket.id, ticketNumber: ticket.ticketNumber }));
    }

    // Deferred, not blocking the response: the ticket itself is already
    // fully committed above, so a slow/failed Graph call must never delay
    // or fail this request. after() (Next.js 15) keeps this work alive
    // until it completes even though the response has already been sent —
    // unlike a bare fire-and-forget call, nothing here can be silently
    // dropped if the platform would otherwise consider the request
    // "finished" the moment the response streams out.
    if (process.env.NODE_ENV !== "production") {
      console.log("[notify-diag] POST /api/tickets:before-after-schedule", JSON.stringify({ ticketId: ticket.id }));
    }
    after(() => {
      if (process.env.NODE_ENV !== "production") {
        console.log("[notify-diag] POST /api/tickets:after-callback-start", JSON.stringify({ ticketId: ticket.id }));
      }
      return Promise.all([
        notifyRequesterCreated({ ticketId: ticket.id }),
        notifyDepartmentOfNewTicket({ ticketId: ticket.id }),
      ]);
    });

    return NextResponse.json(ticket, { status: 201 });
  } catch (error: any) {
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
