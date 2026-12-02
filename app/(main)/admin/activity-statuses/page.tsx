import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { canManageGlobalLifecycleConfig, getGlobalActivityStatusRows } from "@/lib/services/global-lifecycle-config";
import { ActivityStatusConfigForm } from "@/components/admin/activity-status-config-form";

/**
 * GLOBAL Activity status configuration (Projects & Activities share one
 * lifecycle across every Department/Workspace — see
 * lib/services/global-lifecycle-config.ts). Requires a GLOBAL
 * activityProgress.* grant (or ADMIN); a Department-scoped grant does not
 * qualify. Every status always has one row (edit/disable, never add/delete).
 */
export default async function ActivityStatusesAdminPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const [canView, canEdit] = await Promise.all([
    Promise.all((["activityProgress.create", "activityProgress.edit", "activityProgress.delete"] as const).map((k) => canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, k))).then((r) => r.some(Boolean)),
    canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, "activityProgress.edit"),
  ]);
  if (!canView) redirect("/dashboard");
  const rows = (await getGlobalActivityStatusRows()).map(({ progressPercent: _p, ...r }) => r);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Activity Statuses</h1>
        <p className="text-muted-foreground mt-1">
          Organization-wide label, colour, order, enabled state and terminal state of each Activity status — one lifecycle for every
          Department and Workspace. Ticket statuses are configured separately per Department.
        </p>
      </div>
      <ActivityStatusConfigForm departmentId="global" initialRows={rows} canCreate={false} canEdit={canEdit} canDelete={false} />
    </div>
  );
}
