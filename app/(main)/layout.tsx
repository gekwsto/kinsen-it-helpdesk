import { getKbNavFlags } from "@/lib/knowledge-base/authz";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getHeaderWorkspaces } from "@/lib/services/workspace-service";
import { getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { ActiveWorkspaceProvider } from "@/components/workspace/active-workspace-provider";
import { AppRoutePrefetcher } from "@/components/navigation/app-route-prefetcher";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { MobileSidebarProvider } from "@/components/layout/mobile-sidebar-provider";
import { HelpGuideProvider } from "@/components/help/help-guide-provider";
import { HelpGuideWidget } from "@/components/help/help-guide-widget";
import { SessionExpiryController } from "@/components/auth/session-expiry-controller";
import { CommandPaletteProvider } from "@/components/command-palette/command-palette-provider";
import { CommandPalette } from "@/components/command-palette/command-palette";

export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();

  if (!session?.user) {
    redirect("/login");
  }

  // `image` is deliberately never carried in the session/JWT (base64 photo
  // data would bloat the cookie — see lib/auth.ts's jwt callback) — read
  // fresh here instead, same single-column-by-id pattern already used by
  // Settings/Users-admin/assigned-avatar rendering. Cheap: one indexed PK
  // lookup, one column, run alongside the other per-navigation queries below.
  // customRole.name is fetched the same way — session only carries
  // customRoleId (see lib/auth.ts), never the resolved persisted name, and
  // the Topbar's role badge must prefer that name over a static label (see
  // lib/services/global-role-options-service.ts's doc comment).
  const [headerWorkspaces, navFlags, avatarUser, kbFlags] = await Promise.all([
    // Header switcher: the membership workspace, plus (organization-wide
    // Project/Activity scope only) the every-Department module workspace —
    // the provider shows whichever the current page actually uses.
    getHeaderWorkspaces(session.user.id, session.user.role),
    getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId),
    prisma.user.findUnique({ where: { id: session.user.id }, select: { image: true, customRole: { select: { name: true } } } }),
    // Knowledge Base management/authoring links only (browsing is universal).
    getKbNavFlags({ id: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId ?? null }).catch(() => ({ canManageKnowledgeBase: false, canAuthorKnowledgeBase: false })),
  ]);

  return (
    <ActiveWorkspaceProvider membership={headerWorkspaces.membership} orgWide={headerWorkspaces.orgWide}>
      {/* CommandPaletteProvider wraps the WHOLE subtree below (not just
          MobileSidebarProvider's) because the Topbar's ⌘K trigger button
          (deep inside it) and the <CommandPalette /> dialog itself (a
          sibling further down, next to SessionExpiryController) live in
          different branches — both need this shared ancestor to coordinate
          open/close state through. */}
      <CommandPaletteProvider>
        {/* MobileSidebarProvider: shared open/close state for the mobile
            off-canvas drawer — the Topbar's hamburger button and the
            Sidebar's drawer are siblings below, not parent/child, so both
            need this common ancestor to coordinate through (same reason
            HelpGuideProvider wraps this same subtree). */}
        <MobileSidebarProvider>
          <HelpGuideProvider>
            <div className="flex h-screen overflow-hidden bg-background">
              <Sidebar userRole={session.user.role} navFlags={navFlags} kbFlags={kbFlags} />
              <div className="flex-1 flex flex-col overflow-hidden min-w-0">
                <Topbar user={{ ...session.user, image: avatarUser?.image ?? null, roleName: avatarUser?.customRole?.name ?? null }} />
                {/* position:relative makes main the containing block for absolutely-positioned
                    descendants (e.g. Radix Select's hidden native <select> for form bubbling).
                    Without it, such elements anchor to <body> using their current viewport-relative
                    top, which can land past main's own clipped bottom edge on a long scrolled page
                    and inflate document.scrollHeight — a second, phantom window-level scrollbar.
                    Padding shrinks slightly below `sm` (mobile) so page content gets more of the
                    narrow viewport's width instead of losing 48px total to desktop-sized gutters. */}
                <main className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-6">{children}</main>
              </div>
            </div>
            <HelpGuideWidget />
          </HelpGuideProvider>
        </MobileSidebarProvider>
        {/* Central, single mount point for absolute-8h session enforcement —
            never one per page. See components/auth/session-expiry-controller.tsx. */}
        <SessionExpiryController />
        {/* Central, single mount point for background route warming — never a
            per-page useEffect fetch. Must live inside ActiveWorkspaceProvider
            (it reads useActiveWorkspace() to re-warm on workspace switches).
            See components/navigation/app-route-prefetcher.tsx. */}
        <AppRoutePrefetcher userRole={session.user.role} navFlags={navFlags} />
        {/* Central, single mount point for the global ⌘K/Ctrl+K
            search-and-navigate overlay — never one per page. See
            components/command-palette/command-palette.tsx. */}
        <CommandPalette navFlags={navFlags} />
      </CommandPaletteProvider>
    </ActiveWorkspaceProvider>
  );
}
