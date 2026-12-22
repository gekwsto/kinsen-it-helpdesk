/**
 * "Actual Date Status" / "Expected Date Status" list filters (All Projects,
 * All Activities, Projects Excel export).
 *
 * Evaluated on the two STORED boundary fields of one date group only — never
 * substituting the other group (actual ↔ expected) for a missing value:
 *   none     — both fields null
 *   partial  — exactly one of the two is null
 *   complete — both fields set
 * Omitted / unsupported value = "Any dates" (no restriction). The result is
 * always AND-ed with every other filter, so a contradictory combination (e.g.
 * "No dates" plus a Start range on the same group) can only narrow.
 */
export const DATE_STATUS_VALUES = ["none", "partial", "complete"] as const;
export type DateStatus = (typeof DATE_STATUS_VALUES)[number];

export const DATE_STATUS_OPTIONS: { value: DateStatus; label: string }[] = [
  { value: "none", label: "No dates" },
  { value: "partial", label: "Incomplete dates" },
  { value: "complete", label: "Complete dates" },
];

export function parseDateStatus(raw: string | null | undefined): DateStatus | undefined {
  return (DATE_STATUS_VALUES as readonly string[]).includes(raw ?? "") ? (raw as DateStatus) : undefined;
}

/** Prisma where for one date group (`startField` / `endField`), or null for "Any dates". */
export function dateStatusWhere(startField: string, endField: string, status: DateStatus | undefined): Record<string, unknown> | null {
  if (status === "none") return { [startField]: null, [endField]: null };
  if (status === "complete") return { [startField]: { not: null }, [endField]: { not: null } };
  if (status === "partial") {
    return { OR: [{ [startField]: null, [endField]: { not: null } }, { [startField]: { not: null }, [endField]: null }] };
  }
  return null;
}
