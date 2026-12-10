import type { Prisma } from "@prisma/client";

/**
 * The single shared definition of each ticket "status group" — used
 * identically by the Tickets Dashboard's KPI counts (app/(main)/dashboard/page.tsx)
 * and the All Tickets list's `?status=` filter (app/(main)/tickets/page.tsx),
 * so a dashboard card's count and what clicking it actually shows can never
 * silently disagree. TicketStatus is a per-department, DB-configurable table
 * (no global enum/slug — see prisma/schema.prisma's TicketStatus model), so
 * "open"/"closed" are the isClosed boolean and "in progress" is a
 * name-contains match — the same fragile-but-only-available signal the
 * dashboard already relied on before this file existed; not invented here,
 * just centralized so it's defined in exactly one place.
 */
export type TicketStatusGroup = "all" | "open" | "in_progress" | "closed";

const VALID_GROUPS: readonly TicketStatusGroup[] = ["all", "open", "in_progress", "closed"];

/** Strict parse — any value other than the 4 canonical group names (including typos/garbage) is treated as absent, never guessed at. */
export function parseTicketStatusGroup(raw: string | string[] | undefined): TicketStatusGroup | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;
  return (VALID_GROUPS as readonly string[]).includes(value) ? (value as TicketStatusGroup) : null;
}

/**
 * `undefined` means "no extra condition" (the `all` group) — spread it into
 * a where object, never AND an empty/undefined clause in.
 *
 * Each group is EXACTLY the population of the list its Dashboard KPI card
 * opens (components/dashboard/kpi-cards.tsx), so a card's count and the
 * list behind it can never disagree:
 *  - open        → /tickets/open: never cancelled AND a non-closed status;
 *  - in_progress → /tickets?status=in_progress: the same base scope plus
 *                  the name-contains("Progress") narrowing (commit 6d075b7);
 *  - closed      → /tickets/closed: a closed status OR cancelled, EXCLUDING
 *                  merged children — a merged child is a consolidated issue,
 *                  never an independently closed/resolved one (Ticket Merge).
 *                  Merged children remain reachable via All Tickets → All
 *                  statuses (Merged status filter), My Tickets and their own
 *                  detail/history pages.
 * The cancelReasonId clause only matters for the rare ticket cancelled in a
 * department with no closed status configured (its status stays non-closed).
 */
export function buildTicketStatusGroupCondition(group: TicketStatusGroup): Record<string, unknown> | undefined {
  switch (group) {
    case "all":
      return undefined;
    case "open":
      return { cancelReasonId: null, status: { isClosed: false } };
    case "in_progress":
      return { cancelReasonId: null, status: { isClosed: false, name: { contains: "Progress", mode: "insensitive" } } };
    case "closed":
      return CLOSED_TICKETS_POPULATION as Record<string, unknown>;
  }
}

/** The /tickets/closed base population (and the Closed KPI count) — see buildTicketStatusGroupCondition. */
export const CLOSED_TICKETS_POPULATION: Prisma.TicketWhereInput = {
  OR: [{ status: { isClosed: true } }, { cancelReasonId: { not: null } }],
  mergedIntoId: null,
};
