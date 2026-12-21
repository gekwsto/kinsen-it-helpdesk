/**
 * TEMPORARY UI-only switch for the "Share with my sub-department" checkbox.
 *
 * `false` hides the checkbox, its label, its loading spinner and its helper
 * text ("Select a subdepartment before sharing with it.") everywhere they are
 * rendered: Ticket Details (components/tickets/ticket-share-toggles.tsx +
 * components/tickets/ticket-detail-client.tsx) and Create Ticket
 * (components/tickets/ticket-form.tsx).
 *
 * It changes NOTHING else: Ticket.shareWithSubDepartment, its stored values,
 * the PATCH/POST API support and validation, the ticket.share.subdepartment
 * permission, sub-department sharing authorization (buildTicketListWhere /
 * canViewTicket) and the rules that clear the flag all keep working exactly
 * as before. Hidden UI never writes the flag.
 *
 * To re-enable the checkbox: set this to `true` (no other change needed).
 */
export const SHOW_SUBDEPARTMENT_SHARE_CHECKBOX = false;
