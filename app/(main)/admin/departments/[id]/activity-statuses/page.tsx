import { redirect } from "next/navigation";

// Project/Activity lifecycle configuration is organization-wide now
// (lib/services/global-lifecycle-config.ts); the former per-Department rows
// are kept only as read-only historical reference in the database.
export default function DepartmentScopedActivityStatusesRedirect() {
  redirect("/admin/activity-statuses");
}
