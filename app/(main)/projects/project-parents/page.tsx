import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { hasPermission } from "@/lib/permissions";
import { listProjectParents } from "@/lib/services/project-parent-service";
import { ProjectParentManager } from "@/components/admin/project-parent-manager";

/**
 * Projects -> Project Parent — projectParent.manage (every API re-checks). Moved from
 * Administration; /admin/project-parents redirects here.
 * Global groupings of Projects across Workspaces; organizational only —
 * see lib/services/project-parent-service.ts.
 */
export default async function ProjectParentsAdminPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  if (!(await hasPermission(session.user.role, "projectParent.manage", session.user.customRoleId))) redirect("/dashboard");

  const parents = await listProjectParents();

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Project Parent</h1>
        <p className="text-muted-foreground mt-1">
          Group Projects from any Department under a common business initiative. A Parent is an organizational label only — it never changes a Project&apos;s Department, permissions, status or dates.
        </p>
      </div>
      <ProjectParentManager initialParents={parents.map(({ id, name, description, projectCount }) => ({ id, name, description, projectCount }))} />
    </div>
  );
}
