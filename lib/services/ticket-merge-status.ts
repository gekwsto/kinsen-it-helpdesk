import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * The system-managed "Merged" ticket status (TicketStatus.systemKey). Ticket
 * statuses are department-scoped, so every department owns exactly one row
 * with this key (unique (departmentId, systemKey)) — provisioned by
 * migration 20261222090000_ticket_merge for existing departments and by
 * ensureStarterStatusesForDepartment for new ones.
 *
 * It is identified ONLY by its systemKey, never by its display name (an
 * admin may rename it; an unrelated custom status may already be called
 * "Merged"). It is applied exclusively by the merge operation
 * (lib/services/ticket-merge-service.ts) and is never offered in an ordinary
 * status dropdown — see ORDINARY_STATUS_WHERE.
 */
export const MERGED_STATUS_SYSTEM_KEY = "MERGED";

export const MERGED_STATUS_DEFAULTS = {
  name: "Merged",
  /** Used instead when the department already has a custom status named "Merged" — that row is never repurposed. */
  fallbackName: "Merged (System)",
  color: "#8B5CF6",
  isDefault: false,
  isClosed: true,
  isActive: true,
  // Sorted after every ordinary status, so no "first closed status by order"
  // lookup (e.g. the cancel route) could ever pick it — those lookups also
  // filter on ORDINARY_STATUS_WHERE explicitly.
  order: 1000,
} as const;

/** Prisma filter for statuses a user may pick manually (every status except system-managed ones). */
export const ORDINARY_STATUS_WHERE = { systemKey: null } as const;

export function isSystemManagedStatus(status: { systemKey?: string | null } | null | undefined): boolean {
  return !!status?.systemKey;
}

export function isMergedStatus(status: { systemKey?: string | null } | null | undefined): boolean {
  return status?.systemKey === MERGED_STATUS_SYSTEM_KEY;
}

type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Idempotent and concurrency-safe: finds the department's Merged status by
 * its systemKey, creating it if missing (never by renaming/repurposing an
 * existing custom status).
 *
 * Creation is an INSERT … ON CONFLICT DO NOTHING against the existing
 * unique indexes: when several merges in the
 * same department recreate a deleted (unused) system status at the same
 * time, exactly one row is inserted and every other caller waits for it and
 * then re-reads it — none fails with a unique violation (which would abort
 * its whole merge transaction). The unique index alone already made a
 * duplicate impossible; this makes the losers succeed instead of erroring.
 */
export async function ensureMergedStatusForDepartment(db: Db, departmentId: string) {
  const existing = await db.ticketStatus.findFirst({ where: { departmentId, systemKey: MERGED_STATUS_SYSTEM_KEY } });
  if (existing) return existing;
  const d = MERGED_STATUS_DEFAULTS;
  // TicketStatus has TWO unique indexes a concurrent recreation can hit:
  // (departmentId, systemKey) and (departmentId, name). The racing inserts
  // carry the same name, so the loser may conflict on the NAME index first —
  // an ON CONFLICT naming only (departmentId, systemKey) would then raise a
  // unique violation and abort its merge. ON CONFLICT DO NOTHING without a
  // target absorbs a conflict on either index; the system row is then
  // re-read by its systemKey. Only if it is still absent was the name taken
  // by a CUSTOM status (never renamed or repurposed) — then the fallback
  // name is used, exactly as before.
  const nameTaken = await db.ticketStatus.findFirst({ where: { departmentId, name: d.name }, select: { id: true } });
  for (const name of nameTaken ? [d.fallbackName] : [d.name, d.fallbackName]) {
    await db.$executeRaw`
      INSERT INTO "TicketStatus" ("id", "name", "color", "isDefault", "isClosed", "isActive", "order", "systemKey", "departmentId", "createdAt", "updatedAt")
      VALUES (gen_random_uuid()::text, ${name}, ${d.color}, ${d.isDefault}, ${d.isClosed}, ${d.isActive}, ${d.order}, ${MERGED_STATUS_SYSTEM_KEY}, ${departmentId}, now(), now())
      ON CONFLICT DO NOTHING`;
    const created = await db.ticketStatus.findFirst({ where: { departmentId, systemKey: MERGED_STATUS_SYSTEM_KEY } });
    if (created) return created;
  }
  return db.ticketStatus.findFirstOrThrow({ where: { departmentId, systemKey: MERGED_STATUS_SYSTEM_KEY } });
}
