import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireDepartmentPermission } from "@/lib/permissions";
import { getMembershipState, mutateMemberships, type MembershipCommand } from "@/lib/services/membership/membership-service";
import { currentAdminActor } from "@/lib/services/membership/admin-actor";

type RevokeMode = "remove_manual" | "remove_legacy" | "block";

/**
 * Revoke a member's access in this department (membership v2):
 *  - mode=remove_manual  removes the admin's MANUAL grant only; access that is
 *                        automatically justified (placement / Microsoft
 *                        mapping / SQLGeneral HR) remains.
 *  - mode=remove_legacy  removes migrated, unverified legacy access.
 *  - mode=block          persistent block: the department stays inaccessible
 *                        whatever automatic grants say, until an admin lifts it.
 *  - no mode             removes the MANUAL grant if there is one; otherwise
 *                        409 `revoke_mode_required` so the UI can ask.
 * The user's primary (placement) department can't be revoked from here.
 * Never deletes the row — history referencing the user is unaffected.
 */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; membershipId: string }> }) {
  try {
    const { id, membershipId } = await params;
    await requireDepartmentPermission(id, "department.user.unassign");

    const membership = await prisma.departmentMembership.findUnique({ where: { id: membershipId } });
    if (!membership || membership.departmentId !== id) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const requestedMode = req.nextUrl.searchParams.get("mode") as RevokeMode | null;
    const reason = (req.nextUrl.searchParams.get("reason") ?? "").trim() || undefined;
    const state = await getMembershipState(membership.userId);
    const dept = state.departments.find((d) => d.departmentId === id);

    if (dept?.isPlacement) {
      return NextResponse.json(
        {
          error: "This is the user's primary department and can't be removed from here. Change their Primary Department in Edit User first.",
          code: "cannot_remove_primary_membership",
        },
        { status: 409 }
      );
    }

    const hasManual = !!dept?.grants.some((g) => g.source === "MANUAL");
    const mode: RevokeMode | null = requestedMode ?? (hasManual ? "remove_manual" : null);
    if (!mode || !["remove_manual", "remove_legacy", "block"].includes(mode)) {
      return NextResponse.json(
        {
          error: "This access is not a manual grant. Choose whether to block the department for this user.",
          code: "revoke_mode_required",
          justifications: dept?.effective.justifications ?? [],
        },
        { status: 409 }
      );
    }

    const command: MembershipCommand =
      mode === "remove_manual"
        ? { kind: "removeManualGrant", departmentId: id, reason: reason ?? "admin_remove_manual" }
        : mode === "remove_legacy"
          ? { kind: "removeLegacyGrant", departmentId: id, reason: reason ?? "admin_remove_legacy" }
          : { kind: "suppress", departmentId: id, reason: reason ?? "admin_block" };
    const result = await mutateMemberships(membership.userId, await currentAdminActor(`department-members-revoke:${id}`), [command]);
    if (result.outcomes[0] === "rejected_suppress_primary") {
      return NextResponse.json({ error: "The primary department can't be blocked.", code: "cannot_remove_primary_membership" }, { status: 409 });
    }
    const after = result.state.departments.find((d) => d.departmentId === id);
    if (after?.effective.isActive) {
      return NextResponse.json({ stillActive: true, justifications: after.effective.justifications }, { status: 200 });
    }
    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    if (error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (error.message === "Forbidden") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
