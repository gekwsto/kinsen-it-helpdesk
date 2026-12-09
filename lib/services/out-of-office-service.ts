/**
 * Out of Office — a user's full-day absences (inclusive UTC date-only
 * ranges). Integrated EXCLUSIVELY with Resource Planning:
 *  - shown there in both timeline modes (identical dates — an absence has no
 *    Expected/Actual variant);
 *  - Resource Planning drag-and-drop may not introduce or worsen a conflict
 *    with one (findIntroducedOutOfOfficeConflicts, called by PATCH
 *    /api/activities/[id] only when the board sends `resourcePlanningMode`).
 *
 * Auditability: createdById / updatedById are set here from the session
 * actor (never from the request body); an update changes only updatedById,
 * so the original creator is preserved. An Administrator acting for another
 * user is recorded as the actor while `userId` stays the absent user.
 * Never an Activity/Ticket; never read by Gantt, durations, costs, financial
 * snapshots or exports. No approval workflow.
 *
 * Authorization (server-side, every route): an active user manages only their
 * OWN entries; an Administrator (Role.ADMIN) manages everyone's. Notes are
 * private to the entry's user and Administrators — every other reader gets
 * `notes: null`.
 *
 * Overlap rule: one user's entries never overlap (inclusive ranges, so a
 * shared day is an overlap). Checked and written inside one transaction that
 * first takes a per-user transaction advisory lock, so two concurrent
 * submissions for the same user serialize and the second sees the first.
 */
import { Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { toDateOnlyIso } from "@/lib/date-only";
import { formatDateOnly } from "@/lib/utils";

type Db = Prisma.TransactionClient | typeof prisma;

export interface OutOfOfficeViewer {
  userId: string;
  role: Role;
}

export interface OutOfOfficeEntryDto {
  id: string;
  userId: string;
  userName: string | null;
  userEmail: string;
  /** "YYYY-MM-DD", inclusive. */
  startDate: string;
  /** "YYYY-MM-DD", inclusive. */
  endDate: string;
  /** null when the viewer is neither the entry's user nor an Administrator. */
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  /** Whether the viewer may edit/delete this entry. */
  canManage: boolean;
  /** Audit actors — only for viewers who may manage the entry (owner / Administrator); null otherwise, or when unknown. */
  createdById: string | null;
  createdByName: string | null;
  updatedById: string | null;
  updatedByName: string | null;
}

export class OutOfOfficeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly field?: string
  ) {
    super(message);
    this.name = "OutOfOfficeError";
  }
}

export const isOutOfOfficeAdmin = (viewer: OutOfOfficeViewer) => viewer.role === Role.ADMIN;
export const canManageOutOfOfficeFor = (viewer: OutOfOfficeViewer, ownerId: string) => isOutOfOfficeAdmin(viewer) || viewer.userId === ownerId;

/** "YYYY-MM-DD" of a date-only value (its UTC calendar date). */
const ymd = (v: string | Date) => toDateOnlyIso(v).slice(0, 10);
/** The UTC-midnight Date of a date-only value. */
const dateOnly = (v: string | Date) => new Date(toDateOnlyIso(v));
export const formatOutOfOfficeRange = (start: string | Date, end: string | Date) =>
  ymd(start) === ymd(end) ? formatDateOnly(dateOnly(start)) : `${formatDateOnly(dateOnly(start))} – ${formatDateOnly(dateOnly(end))}`;

const entrySelect = {
  id: true,
  userId: true,
  startDate: true,
  endDate: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { name: true, email: true } },
  createdById: true,
  updatedById: true,
  createdBy: { select: { name: true, email: true } },
  updatedBy: { select: { name: true, email: true } },
} satisfies Prisma.OutOfOfficeEntrySelect;
type EntryRow = Prisma.OutOfOfficeEntryGetPayload<{ select: typeof entrySelect }>;

export function toOutOfOfficeDto(row: EntryRow, viewer: OutOfOfficeViewer): OutOfOfficeEntryDto {
  const canManage = canManageOutOfOfficeFor(viewer, row.userId);
  return {
    id: row.id,
    userId: row.userId,
    userName: row.user.name,
    userEmail: row.user.email,
    startDate: ymd(row.startDate),
    endDate: ymd(row.endDate),
    notes: canManage ? row.notes : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    canManage,
    createdById: canManage ? row.createdById : null,
    createdByName: canManage && row.createdBy ? (row.createdBy.name ?? row.createdBy.email) : null,
    updatedById: canManage ? row.updatedById : null,
    updatedByName: canManage && row.updatedBy ? (row.updatedBy.name ?? row.updatedBy.email) : null,
  };
}

/** Serializes every Out of Office write for one user (same pattern as integration-attachment-service). */
async function lockUserOutOfOffice(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('out-of-office'), hashtext(${userId}))`;
}

async function assertActiveUser(db: Db, userId: string, who: "actor" | "target") {
  const user = await db.user.findUnique({ where: { id: userId }, select: { isActive: true } });
  if (!user) throw new OutOfOfficeError("user_not_found", "User not found.", 404, who === "target" ? "userId" : undefined);
  if (!user.isActive) {
    throw who === "actor"
      ? new OutOfOfficeError("inactive_user", "Only active users can manage Out of Office entries.", 403)
      : new OutOfOfficeError("inactive_user", "Out of Office entries can only be created for active users.", 409, "userId");
  }
}

async function assertNoOverlap(tx: Prisma.TransactionClient, userId: string, start: Date, end: Date, excludeId?: string) {
  const clash = await tx.outOfOfficeEntry.findFirst({
    where: { userId, startDate: { lte: end }, endDate: { gte: start }, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { startDate: true, endDate: true },
    orderBy: { startDate: "asc" },
  });
  if (clash) {
    throw new OutOfOfficeError(
      "out_of_office_overlap",
      `This overlaps an existing Out of Office entry (${formatOutOfOfficeRange(clash.startDate, clash.endDate)}).`,
      409,
      "startDate"
    );
  }
}

/** Own entries; an Administrator may pass `userId` (one user) or `all`. Newest absence first. */
export async function listOutOfOfficeEntries(viewer: OutOfOfficeViewer, opts: { userId?: string | null; all?: boolean } = {}): Promise<OutOfOfficeEntryDto[]> {
  const admin = isOutOfOfficeAdmin(viewer);
  if (!admin && ((opts.userId && opts.userId !== viewer.userId) || opts.all)) {
    throw new OutOfOfficeError("missing_permission", "You can only view your own Out of Office entries here.", 403);
  }
  const where: Prisma.OutOfOfficeEntryWhereInput = admin && opts.all ? {} : { userId: opts.userId || viewer.userId };
  const rows = await prisma.outOfOfficeEntry.findMany({ where, select: entrySelect, orderBy: [{ startDate: "desc" }, { id: "asc" }] });
  return rows.map((r) => toOutOfOfficeDto(r, viewer));
}

export async function createOutOfOfficeEntry(
  viewer: OutOfOfficeViewer,
  input: { userId?: string; startDate: string; endDate: string; notes: string | null }
): Promise<OutOfOfficeEntryDto> {
  const targetUserId = input.userId || viewer.userId;
  if (!canManageOutOfOfficeFor(viewer, targetUserId)) {
    throw new OutOfOfficeError("missing_permission", "You can only create Out of Office entries for yourself.", 403);
  }
  const start = dateOnly(input.startDate);
  const end = dateOnly(input.endDate);
  const row = await prisma.$transaction(async (tx) => {
    await assertActiveUser(tx, viewer.userId, "actor");
    await lockUserOutOfOffice(tx, targetUserId);
    await assertActiveUser(tx, targetUserId, "target");
    await assertNoOverlap(tx, targetUserId, start, end);
    return tx.outOfOfficeEntry.create({ data: { userId: targetUserId, startDate: start, endDate: end, notes: input.notes, createdById: viewer.userId, updatedById: viewer.userId }, select: entrySelect });
  });
  return toOutOfOfficeDto(row, viewer);
}

export async function updateOutOfOfficeEntry(
  viewer: OutOfOfficeViewer,
  id: string,
  input: { startDate: string; endDate: string; notes: string | null }
): Promise<OutOfOfficeEntryDto> {
  const start = dateOnly(input.startDate);
  const end = dateOnly(input.endDate);
  const row = await prisma.$transaction(async (tx) => {
    await assertActiveUser(tx, viewer.userId, "actor");
    const existing = await tx.outOfOfficeEntry.findUnique({ where: { id }, select: { userId: true } });
    // Another user's entry is reported as not found to a non-admin (no existence probing).
    if (!existing || !canManageOutOfOfficeFor(viewer, existing.userId)) throw new OutOfOfficeError("not_found", "Out of Office entry not found.", 404);
    await lockUserOutOfOffice(tx, existing.userId);
    await assertNoOverlap(tx, existing.userId, start, end, id);
    return tx.outOfOfficeEntry.update({ where: { id }, data: { startDate: start, endDate: end, notes: input.notes, updatedById: viewer.userId }, select: entrySelect });
  });
  return toOutOfOfficeDto(row, viewer);
}

export async function deleteOutOfOfficeEntry(viewer: OutOfOfficeViewer, id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await assertActiveUser(tx, viewer.userId, "actor");
    const existing = await tx.outOfOfficeEntry.findUnique({ where: { id }, select: { userId: true } });
    if (!existing || !canManageOutOfOfficeFor(viewer, existing.userId)) throw new OutOfOfficeError("not_found", "Out of Office entry not found.", 404);
    await lockUserOutOfOffice(tx, existing.userId);
    await tx.outOfOfficeEntry.delete({ where: { id } });
  });
}

// ─── Resource Planning ──────────────────────────────────────────────────────

/** Entries of `userIds` overlapping the inclusive [rangeStart, rangeEnd] window, notes privacy applied. */
export async function getOutOfOfficeForUsers(viewer: OutOfOfficeViewer, userIds: string[], rangeStart: Date, rangeEnd: Date): Promise<OutOfOfficeEntryDto[]> {
  if (userIds.length === 0) return [];
  const rows = await prisma.outOfOfficeEntry.findMany({
    where: { userId: { in: userIds }, startDate: { lte: dateOnly(rangeEnd) }, endDate: { gte: dateOnly(rangeStart) } },
    select: entrySelect,
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
  });
  return rows.map((r) => toOutOfOfficeDto(r, viewer));
}

export interface OutOfOfficeConflict {
  userId: string;
  userName: string;
  startDate: string;
  endDate: string;
  /** Overlapping calendar days of this (employee, absence) pair before the move — 0 when it is a new conflict. */
  previousDays: number;
  /** Overlapping calendar days after the move. */
  newDays: number;
}

interface SchedulePlacement {
  userIds: string[];
  start: Date | null;
  end: Date | null;
}

async function conflictsFor(db: Db, p: SchedulePlacement) {
  if (!p.start || !p.end || p.userIds.length === 0) return [];
  return db.outOfOfficeEntry.findMany({
    where: { userId: { in: p.userIds }, startDate: { lte: dateOnly(p.end) }, endDate: { gte: dateOnly(p.start) } },
    select: { id: true, userId: true, startDate: true, endDate: true, user: { select: { name: true, email: true } } },
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
  });
}

const DAY_MS = 86_400_000;
/** Inclusive overlap, in calendar days, of a placement with an absence (both UTC date-only). */
function overlapDays(p: SchedulePlacement, a: { startDate: Date; endDate: Date }): number {
  if (!p.start || !p.end) return 0;
  const from = Math.max(dateOnly(p.start).getTime(), a.startDate.getTime());
  const to = Math.min(dateOnly(p.end).getTime(), a.endDate.getTime());
  return to < from ? 0 : Math.round((to - from) / DAY_MS) + 1;
}

/**
 * The Out of Office conflicts a Resource Planning move would INTRODUCE or
 * WORSEN, compared per (assigned employee, absence) pair before vs after the
 * move, in the board's own timeline mode (dates resolved by the caller):
 *  - a pair that did not overlap before (another absence, or another
 *    employee — reassignment) → new conflict → rejected;
 *  - a pair whose overlapping calendar days grow → increased → rejected;
 *  - a pair whose overlap stays equal or shrinks (incl. to zero, i.e. moving
 *    away), or disappears with a removed assignee → allowed.
 * Pure comparison: nothing is rescheduled.
 */
export async function findIntroducedOutOfOfficeConflicts(db: Db, before: SchedulePlacement, after: SchedulePlacement): Promise<OutOfOfficeConflict[]> {
  const [old, next] = await Promise.all([conflictsFor(db, before), conflictsFor(db, after)]);
  const previous = new Map(old.map((c) => [`${c.userId}:${c.id}`, overlapDays(before, c)]));
  const result: OutOfOfficeConflict[] = [];
  for (const c of next) {
    const previousDays = previous.get(`${c.userId}:${c.id}`) ?? 0;
    const newDays = overlapDays(after, c);
    if (newDays > previousDays) result.push({ userId: c.userId, userName: c.user.name ?? c.user.email, startDate: ymd(c.startDate), endDate: ymd(c.endDate), previousDays, newDays });
  }
  return result;
}

const dayCount = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
export function outOfOfficeConflictMessage(conflicts: OutOfOfficeConflict[]): string {
  const parts = conflicts.map(
    (c) =>
      `${c.userName} is Out of Office ${formatOutOfOfficeRange(c.startDate, c.endDate)}` +
      (c.previousDays > 0 ? ` (the overlap would grow from ${dayCount(c.previousDays)} to ${dayCount(c.newDays)})` : "")
  );
  return `${parts.join("; ")}. Choose other dates or another employee.`;
}
