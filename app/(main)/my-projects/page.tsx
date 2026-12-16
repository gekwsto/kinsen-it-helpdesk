import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { formatDate, getInitials } from "@/lib/utils";
import { FolderKanban, Plus } from "lucide-react";
import { ProjectListLiveRefresh } from "@/components/projects/project-list-live-refresh";
import { ProjectStatusBadge } from "@/components/projects/project-status-badge";
import { getViewableActivityWhere } from "@/lib/services/project-activity-visibility-service";
import { buildPersonalProjectAccessWhere } from "@/lib/services/project-audience-service";

const PRIORITY_LABELS: Record<number, string> = {
  1: "Low",
  2: "Medium",
  3: "High",
};

export default async function MyProjectsPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");

  // Module/page visibility — the same GLOBAL-grant-OR-qualifying-active-
  // department-grant union sidebar.tsx's own "Projects" link already uses
  // (getNavVisibilityFlags). This page's own data query below is entirely
  // ownerId/members-based (never department-scoped), so a user with ONLY a
  // department-level project.view grant (no global one) legitimately CAN
  // own/be a member of a project and must not be redirected away from
  // seeing that list — a plain global-only hasPermission check here
  // previously did exactly that.
  const navFlags = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  // canViewProjectLists also admits a user whose only Project access is
  // personal record-level access (no Department membership needed).
  if (!navFlags.canViewProjectLists) redirect("/dashboard");
  // Without module-level Project read access, list only the Projects the user
  // personally holds and can open (Responsible Person / request-origin Owner);
  // with it, the existing owner/co-owner/member definition is unchanged.
  const personalAccessOnly = !navFlags.canViewProjects;

  const canCreate = navFlags.canCreateProjects;

  const userId = session.user.id;

  // Activity counts include only Activities this viewer may see (project-activity-visibility-service).
  const viewableActivityWhere = await getViewableActivityWhere(session.user.id, session.user.role);
  const projects = await prisma.project.findMany({
    where: personalAccessOnly
      ? buildPersonalProjectAccessWhere(userId)
      : {
          // Every Project this user owns — as primary owner OR co-owner (the
          // canonical Project.owners relation) — or is a member of.
          OR: [
            { ownerId: userId },
            { owners: { some: { id: userId } } },
            { members: { some: { id: userId } } },
          ],
        },
    orderBy: { createdAt: "desc" },
    include: {
      owner: { select: { id: true, name: true, image: true } },
      statusDefinition: { select: { id: true, label: true, color: true, isActive: true } },
      members: { select: { id: true, name: true, image: true } },
      _count: { select: { activities: { where: viewableActivityWhere } } },
    },
  });

  return (
    <div className="space-y-6">
      <ProjectListLiveRefresh />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">My Projects</h1>
          <p className="text-muted-foreground mt-1">
            {personalAccessOnly ? "Projects you are responsible for or own" : "Projects you own or are a member of"}
          </p>
        </div>
        {canCreate && (
          <Button asChild>
            <Link href="/projects/new">
              <Plus className="h-4 w-4 mr-2" />
              New Project
            </Link>
          </Button>
        )}
      </div>

      {projects.length === 0 ? (
        <div className="text-center py-20">
          <FolderKanban className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
          <p className="text-muted-foreground">No projects found.</p>
          {canCreate && (
            <Button asChild className="mt-4" variant="outline">
              <Link href="/projects/new">Create your first project</Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {projects.map((project) => (
            <Link key={project.id} href={`/projects/${project.id}`}>
              <Card className="hover:shadow-sm transition-shadow cursor-pointer">
                <CardContent className="py-4 px-5">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <ProjectStatusBadge status={project.statusDefinition} />
                        <span className="text-xs text-muted-foreground">
                          {PRIORITY_LABELS[project.priority] ?? "Medium"} priority
                        </span>
                      </div>
                      <p className="font-medium truncate">{project.title}</p>
                      <div className="flex items-center gap-4 mt-1 text-xs text-muted-foreground">
                        <span>{project._count.activities} activities</span>
                        {project.endDate && (
                          <span>Due: {formatDate(project.endDate)}</span>
                        )}
                      </div>
                      {project.progress > 0 && (
                        <div className="mt-2 flex items-center gap-2">
                          <div className="flex-1 h-1.5 bg-muted rounded-full">
                            <div
                              className="h-1.5 bg-primary rounded-full"
                              style={{ width: `${project.progress}%` }}
                            />
                          </div>
                          <span className="text-xs text-muted-foreground">{project.progress}%</span>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 flex-shrink-0">
                      {project.members.slice(0, 3).map((m) => (
                        <Avatar key={m.id} className="h-7 w-7 ring-2 ring-background -ml-1 first:ml-0">
                          <AvatarImage src={m.image ?? undefined} />
                          <AvatarFallback className="text-[9px]">
                            {getInitials(m.name)}
                          </AvatarFallback>
                        </Avatar>
                      ))}
                    </div>
                  </div>
                </CardContent>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
