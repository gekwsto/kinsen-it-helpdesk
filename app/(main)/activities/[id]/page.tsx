import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { activityAccess } from "@/lib/services/workspace-authorization-service";
import { getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { ActivityDetailClient } from "./activity-detail-client";

export default async function ActivityDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user) redirect("/login");

  // GLOBAL-only permission (no departmentId on a dependency — see
  // ActivityDependency in prisma/schema.prisma) — delegable to a custom
  // role now, not hardcoded to Role.ADMIN; see app/api/dependencies/route.ts.
  // Scoped to THIS Activity (its Department / Workspaces, or organization-wide
  // Activity scope) — the same rule POST/DELETE /api/dependencies enforce.
  const activity = await prisma.projectActivity.findUnique({ where: { id }, select: { id: true, departmentId: true } });
  const canManageDependencies = activity
    ? await activityAccess({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, activity, "activity.dependency.manage")
    : false;
  const { canViewTickets } = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  return <ActivityDetailClient id={id} canManageDependencies={canManageDependencies} canViewTickets={canViewTickets} />;
}
