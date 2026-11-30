/**
 * Effective department membership resolution — PURE (no I/O), the single
 * rule every effective DepartmentMembership row is derived from.
 *
 * Inputs for one (user, department): the source-owned grants in that
 * department, the user's placement (organizational primary), and whether an
 * admin has blocked (suppressed) the department.
 *
 * Rules (approved architecture):
 *  - Active  <=> at least one justification (a grant, or the placement being
 *    in this department) AND no suppression. Suppression wins over
 *    everything, including the placement: a suppressed department is never
 *    active and never the effective primary.
 *  - Role / custom role come from ONE winning justification — never a union
 *    of permissions. Final precedence (the first present wins):
 *      MANUAL -> LEGACY_UNVERIFIED -> PLACEMENT -> MICROSOFT_MAPPING -> SQLGENERAL_HR
 *    LEGACY_UNVERIFIED is pre-migration access nobody has reviewed yet; it
 *    sits directly below MANUAL so an automatic grant arriving later can
 *    never silently change (or lower) that preserved role. Only an explicit
 *    admin decision (MANUAL) outranks it; an admin converts or removes the
 *    legacy grant to let the automatic order apply.
 *  - isPrimary <=> the placement is in this department AND the department is
 *    effectively active. The lock mirror follows isPrimary.
 */
import type { AccessGrantSource, DepartmentRole, MembershipSource, PlacementSource } from "@prisma/client";

export type JustificationKind = AccessGrantSource | "PLACEMENT";

export const JUSTIFICATION_PRECEDENCE: readonly JustificationKind[] = [
  "MANUAL",
  "LEGACY_UNVERIFIED",
  "PLACEMENT",
  "MICROSOFT_MAPPING",
  "SQLGENERAL_HR",
] as const;

const AUTOMATIC: ReadonlySet<JustificationKind> = new Set<JustificationKind>(["PLACEMENT", "MICROSOFT_MAPPING", "SQLGENERAL_HR"]);

export interface GrantInput {
  source: AccessGrantSource;
  role: DepartmentRole;
  customRoleId: string | null;
  sourceDetail: MembershipSource | null;
}

export interface PlacementInput {
  departmentId: string;
  source: PlacementSource;
  sourceDetail: MembershipSource | null;
  role: DepartmentRole;
  customRoleId: string | null;
  lockedById: string | null;
  lockedAt: Date | null;
}

export interface EffectiveMembership {
  isActive: boolean;
  isPrimary: boolean;
  role: DepartmentRole | null;
  customRoleId: string | null;
  /** The DepartmentMembership.source value reported for compatibility (the winner's provenance). */
  source: MembershipSource | null;
  primaryLockedById: string | null;
  primaryLockedAt: Date | null;
  /** Which justification determined the role (null when inactive). */
  winner: JustificationKind | null;
  /** Every justification present, in precedence order. */
  justifications: JustificationKind[];
  suppressed: boolean;
  /** True when the LEGACY_UNVERIFIED grant won over at least one automatic justification (UI hint: "role kept from legacy access"). */
  legacyPinned: boolean;
}

/** DepartmentMembership.source reported for a placement-derived effective row. */
export function placementMembershipSource(p: Pick<PlacementInput, "source" | "sourceDetail">): MembershipSource {
  switch (p.source) {
    case "MANUAL":
      return "MANUAL";
    case "SQLGENERAL":
      return "SQLGENERAL_DEPARTMENT";
    case "MICROSOFT":
      return "MICROSOFT_DEPARTMENT";
    default:
      return p.sourceDetail ?? "MANUAL";
  }
}

/** DepartmentMembership.source reported for a grant-derived effective row. */
export function grantMembershipSource(g: Pick<GrantInput, "source" | "sourceDetail">): MembershipSource {
  switch (g.source) {
    case "MANUAL":
      return "MANUAL";
    case "SQLGENERAL_HR":
      return "SQLGENERAL_DEPARTMENT";
    case "MICROSOFT_MAPPING":
      return g.sourceDetail ?? "MICROSOFT_GROUP";
    default:
      return g.sourceDetail ?? "MANUAL";
  }
}

export function resolveEffectiveMembership(
  departmentId: string,
  grants: GrantInput[],
  placement: PlacementInput | null,
  suppressed: boolean
): EffectiveMembership {
  const placementHere = placement && placement.departmentId === departmentId ? placement : null;
  const bySource = new Map<AccessGrantSource, GrantInput>();
  for (const g of grants) if (!bySource.has(g.source)) bySource.set(g.source, g);

  const justifications = JUSTIFICATION_PRECEDENCE.filter((k) => (k === "PLACEMENT" ? !!placementHere : bySource.has(k as AccessGrantSource)));
  const inactive: EffectiveMembership = {
    isActive: false,
    isPrimary: false,
    role: null,
    customRoleId: null,
    source: null,
    primaryLockedById: null,
    primaryLockedAt: null,
    winner: null,
    justifications,
    suppressed,
    legacyPinned: false,
  };
  if (suppressed || justifications.length === 0) return inactive;

  const winner: JustificationKind = justifications[0];
  const legacyPinned = winner === "LEGACY_UNVERIFIED" && justifications.some((j) => AUTOMATIC.has(j));

  let role: DepartmentRole;
  let customRoleId: string | null;
  let source: MembershipSource;
  if (winner === "PLACEMENT") {
    role = placementHere!.role;
    customRoleId = placementHere!.customRoleId;
    source = placementMembershipSource(placementHere!);
  } else {
    const g = bySource.get(winner as AccessGrantSource)!;
    role = g.role;
    customRoleId = g.customRoleId;
    source = grantMembershipSource(g);
  }

  return {
    isActive: true,
    isPrimary: !!placementHere,
    role,
    customRoleId,
    source,
    primaryLockedById: placementHere ? placementHere.lockedById : null,
    primaryLockedAt: placementHere ? placementHere.lockedAt : null,
    winner,
    justifications,
    suppressed: false,
    legacyPinned,
  };
}
