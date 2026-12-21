# "Share with my department": the requester's Department

## Rule (owner decision)

The "Share with my department" checkbox shares a ticket with the **requester's own Department**, not with the Department the ticket is addressed to.

- **When it is resolved:** server-side, at the moment sharing is turned on (ticket creation or `PATCH /api/tickets/[id]`).
- **Where it is stored:** `Ticket.sharedWithDepartmentId`.
- **How it is chosen** (`lib/services/ticket-share-department-service.ts`), from the requester's active memberships in active Departments:
  1. one membership: that Department;
  2. several, with exactly one active primary: the primary Department;
  3. several, with no unique primary: the user must pick one explicitly. The API returns `422 share_department_required` with the choices, and the form shows a required picker. Nothing is guessed.
  4. An explicit pick that is not one of the requester's memberships is rejected (`422 share_department_invalid`).
  5. A requester with no active Department cannot share (`422 share_department_unavailable`).
- **When someone else turns it on:** a non-requester with `ticket.share.department` shares to the **requester's** Department, not their own.
- **What never changes it:** a ticket transfer (`PATCH /api/tickets/[id]/department`), a later change of the requester's memberships, or re-sending `shareWithDepartment: true` with other edits.
- **Turning it off** sets `shareWithDepartment = false` and `sharedWithDepartmentId = NULL`. That removes exactly the access this share granted.
- **Turning it on again** resolves the requester's Department as it is at that moment.

## Who sees a shared ticket

The rule lives in `lib/services/department-scope-service.ts` and applies everywhere: `canViewTicket` (Ticket Details and every `/api/tickets/[id]/…` route, notifications, mentions, merge, Knowledge Base ticket panel), `buildTicketListWhere` (All Tickets, Open/Closed, dashboard, command palette, project ticket list) and `buildSharedTicketsWhere` (Shared Tickets).

- **Who can see it:** a user with an **active membership in the active `sharedWithDepartmentId` Department** whose effective role grants `ticket.view`.
- **What they can do:** read only. Editing, status, assignment, sharing and merging still use the existing checks against the ticket's destination Department.
- **Unchanged access:** the requester, the assignee, Admin/Director and full-view members of the destination Department keep their access.
- **Where it appears:**
  - **Shared Tickets** lists it for members of the sharing Department. That page's Department filter narrows by the sharing Department.
  - **All Tickets** lists it in the all-departments view. When All Tickets is narrowed to one Department (the header workspace or `?departmentId=`), that is still the ticket's **destination** Department, as before. A ticket addressed to IT and shared with Commercial Finance therefore does not appear under the Commercial Finance workspace filter. It appears in Shared Tickets and in the unfiltered All Tickets view.

## Historical shares: not reinterpreted

Tickets shared before this change have `shareWithDepartment = true` and `sharedWithDepartmentId = NULL`. They keep the original rule exactly: visible to members of the ticket's destination Department who have `ticket.view` (the requester tier). Nothing is backfilled, and no historical visibility is widened or moved.

Editing such a ticket, including re-sending "shared", leaves it a historical share. Turning sharing off and on again converts it to the new rule (the requester's Department). That is an explicit user action.

## Owner decisions (2026-12-21)

- **Historical shared tickets are preserved** with their original destination-Department visibility. There is no automatic reinterpretation and no data migration.
- **The All Tickets Department filter** (header workspace or `?departmentId=`) stays based on the ticket's **destination** Department.
- **The Shared Tickets Department filter** stays based on the **stored sharing** Department.
- **Shared visibility is read-only** unless the user independently holds the required management permissions on the ticket's destination Department.

## Reviewing historical shared tickets

The read-only production queries are in [`docs/sql/review-historical-shared-tickets.sql`](sql/review-historical-shared-tickets.sql). They run inside a `READ ONLY` transaction that is rolled back. They report:
- totals;
- a breakdown by destination Department and the requester's primary Department;
- a ticket-level list (it contains requester e-mails, so keep it internal);
- an upper bound of the historical audience per Department.

Any future conversion of historical shares would be a separate owner decision and a separately reviewed data migration. None is planned.
