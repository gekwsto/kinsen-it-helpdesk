import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { canManageGlobalLifecycleConfig, getGlobalActivityStatusRows } from "@/lib/services/global-lifecycle-config";
import { ActivityProgressConfigForm } from "@/components/admin/activity-progress-config-form";

/**
 * GLOBAL status -> progress% mapping for Activities (see
 * lib/services/global-lifecycle-config.ts). Requires a GLOBAL
 * activityProgress.* grant (or ADMIN). Changing a percentage never
 * recalculates existing Activities — it applies from their next status change.
 */
export default async function ActivityProgressAdminPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const [canView, canEdit] = await Promise.all([
    Promise.all((["activityProgress.create", "activityProgress.edit", "activityProgress.delete"] as const).map((k) => canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, k))).then((r) => r.some(Boolean)),
    canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, "activityProgress.edit"),
  ]);
  if (!canView) redirect("/dashboard");
  const global = await getGlobalActivityStatusRows();
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Activity Progress</h1>
        <p className="text-muted-foreground mt-1">
          Organization-wide progress percentage for each Activity status. A change applies to an Activity from its next status change;
          existing Activities keep their stored progress (no historical recalculation).
        </p>
      </div>
      <ActivityProgressConfigForm
        departmentId="global"
        initialRows={global.map((r) => ({ status: r.status, progressPercent: r.progressPercent, isEnabled: r.isEnabled, sortOrder: r.sortOrder }))}
        statusDisplayRows={global.map((r) => ({ status: r.status, label: r.label, color: r.color }))}
        canCreate={false}
        canEdit={canEdit}
        canDelete={false}
      />
    </div>
  );
}
