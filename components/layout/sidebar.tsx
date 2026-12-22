"use client";

import { APP_NAME } from "@/lib/branding";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { Role } from "@prisma/client";
import {
  LayoutDashboard,
  Ticket,
  FolderKanban,
  CheckSquare,
  Users,
  Building2,
  Network,
  Tag,
  AlertTriangle,
  Settings,
  ChevronDown,
  Headset,
  Target,
  PanelLeftClose,
  PanelLeftOpen,
  BookOpen,
  FileText,
  Library,
} from "lucide-react";
import { useState, useEffect } from "react";
import type { NavVisibilityFlags } from "@/lib/services/department-scope-service";
import { useHelpGuide } from "@/components/help/help-guide-provider";
import { resolveActiveHref } from "@/lib/sidebar-active-route";
import { useMobileSidebar } from "@/components/layout/mobile-sidebar-provider";
import { Sheet, SheetContent } from "@/components/ui/sheet";

// `visible`, when defined, wins outright over `roles` — lets specific items
// be gated by a server-computed permission flag (e.g. subdepartment.view)
// instead of a hardcoded Role[] list, without touching any item that still
// only sets `roles`.
interface NavChild {
  label: string;
  href: string;
  roles?: Role[];
  visible?: boolean;
}

interface NavItem {
  label: string;
  href: string;
  icon: React.ElementType;
  roles?: Role[];
  visible?: boolean;
  children?: NavChild[];
}

interface SidebarProps {
  userRole: Role;
  navFlags: NavVisibilityFlags;
  /** Knowledge Base management links (lib/knowledge-base/authz.ts getKbNavFlags). Browsing is always visible. */
  kbFlags?: { canManageKnowledgeBase: boolean; canAuthorKnowledgeBase: boolean };
}

// Shared sizing for every nav/footer row — one place to tune "comfortable
// on tall screens, compact on short ones" instead of repeating the same
// responsive utility string at each of the 6 places an item renders
// (collapsed icon links, the expandable button, child links, leaf links,
// and the two footer buttons). maxh-800/maxh-700 are custom max-height
// screens (tailwind.config.ts) — width-based breakpoints (sm/md/lg) don't
// help here since the constraint is vertical (short laptop viewports), not
// sidebar width, which is already handled separately by collapsed mode.
const NAV_ITEM_SIZE = "min-h-[44px] py-2.5 maxh-800:min-h-[40px] maxh-800:py-2 maxh-700:min-h-[36px] maxh-700:py-1.5";
const NAV_CHILD_SIZE = "min-h-[40px] py-2 maxh-800:min-h-[38px] maxh-800:py-1.5 maxh-700:min-h-[34px] maxh-700:py-1";
const NAV_ICON_SIZE = "p-2.5 maxh-700:p-2";

export function Sidebar({ userRole, navFlags, kbFlags }: SidebarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [expandedItems, setExpandedItems] = useState<string[]>(["Tickets"]);
  // Help Guide is available to every user regardless of role/permissions —
  // no canAccess() gate applies to it, unlike every other item above.
  const { toggle: toggleHelpGuide } = useHelpGuide();
  // Mobile off-canvas drawer — a SEPARATE concern from `collapsed` above
  // (which is desktop-only, persisted, icon-only-vs-full-width). The
  // drawer is always rendered in its full (non-collapsed) form when open;
  // there is no "collapsed drawer" state.
  const { isOpen: mobileOpen, close: closeMobile, triggerRef: mobileTriggerRef } = useMobileSidebar();

  useEffect(() => {
    const stored = localStorage.getItem("sidebar-collapsed");
    if (stored === "true") setCollapsed(true);
  }, []);

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    localStorage.setItem("sidebar-collapsed", String(next));
  };

  const ticketChildren = [
    { label: "All Tickets", href: "/tickets", visible: navFlags.canViewAllTickets },
    { label: "Assigned to Me", href: "/tickets/assigned-to-me" },
    { label: "Created by Me", href: "/tickets/created-by-me" },
    // Tickets explicitly shared (shareWithDepartment) with the user's eligible departments. Gated by the
    // effective ticket.view grant (global role OR any active membership) — the same check the page itself
    // enforces — so a create-only user never sees it; no extra permission.
    { label: "Shared Tickets", href: "/tickets/shared", visible: navFlags.canViewTickets },
    { label: "Create Ticket", href: "/tickets/new", visible: navFlags.canCreateTickets },
    { label: "Pending Tickets", href: "/tickets/pending", visible: navFlags.canViewPendingTickets },
    // Same review capability as Pending Tickets — a rejected email request
    // is still an inbound-review record, just further along the same
    // PendingTicket lifecycle (PENDING -> REJECTED, recoverable into
    // ACCEPTED), not a separate permission concept.
    { label: "Rejected Tickets", href: "/tickets/rejected", visible: navFlags.canViewPendingTickets },
    // Same gate as "All Tickets" itself (canViewAllTickets) — Open is only
    // ever a filtered SLICE of what that page's own default view already
    // shows, never a new category of information, so it never needs the
    // separate (elevated) canViewClosedTickets Closed Tickets requires.
    { label: "Open Tickets", href: "/tickets/open", visible: navFlags.canViewAllTickets },
    { label: "Closed Tickets", href: "/tickets/closed", visible: navFlags.canViewClosedTickets },
  ];

  const navItems: NavItem[] = [
    {
      label: "Dashboard",
      href: "/dashboard",
      icon: LayoutDashboard,
    },
    {
      label: "Tickets",
      href: "/tickets",
      icon: Ticket,
      // At least one child (a *.view read link or the *.create "Create
      // Ticket" link) must be reachable for the section to be worth
      // showing — mirrors the Projects/Activities sections below. Clicking
      // this parent itself never navigates (it only toggles expand/collapse
      // — see the `hasChildren` branch further down), so this can never
      // route a create-only, view-less user into a *.view-gated list page.
      visible: navFlags.canViewTickets || navFlags.canCreateTickets,
      children: ticketChildren,
    },
    {
      label: "Projects",
      href: "/projects",
      icon: FolderKanban,
      // Same "at least one visible child" rule as Tickets above
      // (Resource Planning is its own module permission, so a user holding
      // only resourcePlanning.view still reaches it through this section).
      // Project Parent (projectParent.manage) lives here too, so a user
      // holding only that permission still reaches its page.
      visible: navFlags.canViewProjectLists || navFlags.canCreateProjects || navFlags.canViewResourcePlanning || navFlags.canManageProjectParents,
      children: [
        { label: "All Projects", href: "/projects", visible: navFlags.canViewProjectLists },
        { label: "My Projects", href: "/my-projects", visible: navFlags.canViewProjectLists },
        { label: "New Project", href: "/projects/new", visible: navFlags.canCreateProjects },
        { label: "Project Gantt", href: "/projects/gantt", visible: navFlags.canViewProjectGantt },
        { label: "Resource Planning", href: "/projects/resource-planning", visible: navFlags.canViewResourcePlanning },
        // Moved here from Administration; still gated only by projectParent.manage (the page and every API re-check it).
        { label: "Project Parent", href: "/projects/project-parents", visible: navFlags.canManageProjectParents },
      ],
    },
    {
      label: "Activities",
      href: "/activities",
      icon: CheckSquare,
      // Same "at least one visible child" rule as Tickets above.
      visible: navFlags.canViewActivityLists || navFlags.canCreateActivities,
      children: [
        { label: "All Activities", href: "/activities", visible: navFlags.canViewActivityLists },
        { label: "My Activities", href: "/my-activities", visible: navFlags.canViewActivityLists },
        { label: "Activity Gantt", href: "/activities/gantt", visible: navFlags.canViewActivityGantt },
        { label: "New Activity", href: "/activities/new", visible: navFlags.canCreateActivities },
      ],
    },
    {
      // Knowledge Base: browsing/search is available to EVERY signed-in user
      // (no permission, Department or role condition — owner rule). Only the
      // authoring/management links are permission-gated (server-computed
      // kbFlags); every management page and API re-checks server-side.
      label: "Knowledge Base",
      href: "/knowledge-base",
      icon: Library,
      children: [
        { label: "Knowledge Base Home", href: "/knowledge-base" },
        { label: "Browse Articles", href: "/knowledge-base/browse" },
        { label: "Frequently Asked Questions", href: "/knowledge-base/faq" },
        { label: "My Articles", href: "/knowledge-base/mine", visible: kbFlags?.canAuthorKnowledgeBase ?? false },
        { label: "Manage Knowledge Base", href: "/knowledge-base/manage", visible: kbFlags?.canManageKnowledgeBase ?? false },
      ],
    },
    {
      // Every authenticated user with at least one active department
      // membership may submit a Project Request — no permission flag gates
      // this section (matching "users from all departments can submit"),
      // the same as Dashboard. Server-side department/manager resolution
      // (never this link's own visibility) is the real authorization
      // boundary — see lib/services/project-request-service.ts.
      label: "Project Requests",
      href: "/project-requests",
      icon: FileText,
      children: [
        { label: "All Requests", href: "/project-requests" },
        { label: "New Request", href: "/project-requests/new" },
      ],
    },
    {
      label: "Goals",
      href: "/goals",
      icon: Target,
      visible: navFlags.canViewGoals,
    },
    {
      // Full company tree + reporting-lines chart (department tree / people
      // tree, search, sync) — promoted here from Administration -> Organization
      // Chart, canonical route now /organization (/admin/organization
      // permanently redirects). Distinct from "My Department" below, which is
      // each user's own department/subdepartment membership view, not the
      // company-wide chart.
      label: "Organization",
      href: "/organization",
      icon: Building2,
      visible: navFlags.canViewOrganizationChart,
    },
    {
      label: "My Department",
      href: "/my-departments",
      icon: Network,
      visible: navFlags.canViewMyDepartments || navFlags.canViewMySubDepartments,
      children: [
        { label: "My Departments", href: "/my-departments", visible: navFlags.canViewMyDepartments },
        { label: "My SubDepartments", href: "/my-subdepartments", visible: navFlags.canViewMySubDepartments },
      ],
    },
    {
      label: "Administration",
      href: "/admin",
      icon: Settings,
      // Pre-existing gap this task's own permission-driven entries would
      // otherwise fall into: a child's own `visible` only matters if this
      // PARENT is also visible (see canAccess/children filtering below) — a
      // non-ADMIN custom role holding e.g. ONLY projectRequestType.manage
      // would have that child correctly computed as visible yet never see
      // it, because this parent gate never considered anything but ADMIN/
      // canViewAdminSubDepartments. Extended to every independently-
      // grantable Administration permission this parent gates a child for,
      // same fix shape projectFeedback.view already needed.
      visible:
        userRole === "ADMIN" ||
        navFlags.canViewAdminSubDepartments ||
        navFlags.canViewProjectFeedback ||
        navFlags.canManageProjectRequestTypes ||
        navFlags.canManageProjectExpenseTypes ||
        navFlags.canManageTaskTypes ||
        navFlags.canManageProjectStatuses,
      children: [
        { label: "Users", href: "/admin/users", roles: ["ADMIN"] as Role[] },
        { label: "Role Permissions", href: "/admin/roles", roles: ["ADMIN"] as Role[] },
        { label: "Companies", href: "/admin/companies", roles: ["ADMIN"] as Role[] },
        { label: "Business Units", href: "/admin/business-units", roles: ["ADMIN"] as Role[] },
        { label: "Departments", href: "/admin/departments", roles: ["ADMIN"] as Role[] },
        { label: "Sub Departments", href: "/admin/sub-departments", visible: navFlags.canViewAdminSubDepartments },
        { label: "Microsoft Mappings", href: "/admin/microsoft-mappings", roles: ["ADMIN"] as Role[] },
        // Permission-gated (each resource's own `.manage` key), NOT a
        // hardcoded roles:["ADMIN"] — see navFlags.canManageProjectRequestTypes/
        // canManageProjectExpenseTypes/canManageTaskTypes's own doc comment
        // (lib/services/department-scope-service.ts). The flag NAMES are
        // deliberately unchanged by the Task Type/Task Sub Type rename
        // (they mirror the underlying, intentionally-unchanged permission
        // KEYS) — only the labels/hrefs below reflect the new names.
        { label: "Task Types", href: "/admin/task-types", visible: navFlags.canManageProjectRequestTypes },
        { label: "Project Expense Types", href: "/admin/project-expense-types", visible: navFlags.canManageProjectExpenseTypes },
        { label: "Task Sub Types", href: "/admin/task-sub-types", visible: navFlags.canManageTaskTypes },
        // Permission-gated (projectFeedback.view), NOT a hardcoded
        // roles:["ADMIN"] — see navFlags.canViewProjectFeedback's own doc
        // comment (lib/services/department-scope-service.ts) for why this
        // one deliberately differs from its siblings above.
        { label: "Project Feedback", href: "/admin/project-feedback", visible: navFlags.canViewProjectFeedback },
        { label: "Categories", href: "/admin/categories", roles: ["ADMIN"] as Role[] },
        { label: "Priorities", href: "/admin/priorities", roles: ["ADMIN"] as Role[] },
        { label: "Statuses", href: "/admin/statuses", roles: ["ADMIN"] as Role[] },
        // Permission-gated (projectStatus.manage, GLOBAL-only), same pattern as Task Types / Project Expense Types above.
        { label: "Project Statuses", href: "/admin/project-statuses", visible: navFlags.canManageProjectStatuses },
        // "Project Parent" moved to the Projects section (/projects/project-parents).
        { label: "Cancel Reasons", href: "/admin/cancel-reasons", roles: ["ADMIN"] as Role[] },
        { label: "SLA", href: "/admin/sla", roles: ["ADMIN"] as Role[] },
        { label: "Working Days Calendar", href: "/admin/working-calendar", roles: ["ADMIN"] as Role[] },
        { label: "Activity Progress", href: "/admin/activity-progress", roles: ["ADMIN"] as Role[] },
        { label: "Activity Statuses", href: "/admin/activity-statuses", roles: ["ADMIN"] as Role[] },
        { label: "Email Settings", href: "/admin/email", roles: ["ADMIN"] as Role[] },
        { label: "Integrations", href: "/admin/integrations", roles: ["ADMIN"] as Role[] },
      ],
    },
  ];

  const pathname = usePathname();

  // Any navigation (a nav Link click, the back/forward buttons, a
  // programmatic redirect) closes the mobile drawer — covers every case a
  // single onClick handler on each Link wouldn't (and is the one existing
  // `pathname` dependency already tracked here). A no-op when the drawer
  // is already closed or on desktop, where it's never open.
  useEffect(() => {
    closeMobile();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  const toggleExpand = (label: string) => {
    setExpandedItems((prev) =>
      prev.includes(label) ? prev.filter((i) => i !== label) : [...prev, label]
    );
  };

  const canAccess = (entry: { roles?: Role[]; visible?: boolean }) => {
    if (entry.visible !== undefined) return entry.visible;
    if (!entry.roles || entry.roles.length === 0) return true;
    return entry.roles.includes(userRole);
  };

  const isActive = (href: string) => {
    if (pathname === href) return true;
    return pathname.startsWith(href + "/");
  };

  // Header/Nav/Footer extracted into local render functions — parameterized
  // by `isCollapsed` — so the desktop <aside> and the mobile drawer
  // (always rendered in full, non-collapsed form) can share the exact same
  // markup/logic instead of duplicating it. `showCollapseToggle` is the one
  // real difference: the mobile drawer already has its own Close (X) button
  // (see SheetContent) and has no "collapsed" concept at all, so it never
  // renders the desktop-only collapse/expand toggle.
  const renderHeader = (isCollapsed: boolean, showCollapseToggle: boolean) =>
    isCollapsed ? (
      <div className="h-16 flex flex-col items-center justify-center gap-1 border-b border-sidebar-border">
        <button
          onClick={toggleCollapsed}
          aria-label="Expand sidebar"
          aria-expanded={false}
          className="rounded-lg p-1.5 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors"
        >
          <PanelLeftOpen className="h-5 w-5" />
        </button>
      </div>
    ) : (
      <div className="h-16 flex items-center gap-3 px-4 border-b border-sidebar-border">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sidebar-primary flex-shrink-0">
          <Headset className="h-4 w-4 text-sidebar-primary-foreground" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-white truncate">{APP_NAME}</p>
        </div>
        {showCollapseToggle && (
          <button
            onClick={toggleCollapsed}
            aria-label="Collapse sidebar"
            aria-expanded={true}
            className="rounded-lg p-1.5 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors flex-shrink-0"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        )}
      </div>
    );

  const renderNav = (isCollapsed: boolean) => (
    // sidebar-scroll gives this its own thin/dark scrollbar (globals.css)
    // instead of the app-wide light one; py/space-y shrink slightly on
    // shorter viewports (maxh-800/maxh-700, tailwind.config.ts) so the menu
    // needs less scrolling on laptop-height screens.
    <nav className="flex-1 min-h-0 overflow-y-auto py-4 px-2 space-y-1 maxh-800:py-3 maxh-700:py-2 maxh-700:space-y-0.5 sidebar-scroll">
      {navItems.map((item) => {
        if (!canAccess(item)) return null;

        const hasChildren = item.children && item.children.length > 0;
        const isExpanded = expandedItems.includes(item.label);
        const active = isActive(item.href);

        // Collapsed mode: all items are direct icon links. A section with
        // children links to its own href only when that is one of its visible
        // child pages; otherwise to its first visible child ("Administration"
        // has no /admin index page, so linking there showed a 404). A section
        // whose children are all hidden is not shown (same as expanded mode).
        if (isCollapsed) {
          let collapsedHref = item.href;
          if (hasChildren) {
            const visibleChildren = item.children!.filter((c) => canAccess(c));
            if (visibleChildren.length === 0) return null;
            if (!visibleChildren.some((c) => c.href === item.href)) collapsedHref = visibleChildren[0].href;
          }
          return (
            <Link
              key={item.href}
              href={collapsedHref}
              title={item.label}
              className={cn(
                "flex items-center justify-center rounded-lg transition-colors",
                NAV_ICON_SIZE,
                active
                  ? "bg-sidebar-primary text-sidebar-primary-foreground"
                  : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              )}
            >
              <item.icon className="h-5 w-5" />
            </Link>
          );
        }

        if (hasChildren) {
          const visibleChildren = item.children!.filter((c) => canAccess(c));
          if (visibleChildren.length === 0) return null;
          // Computed once per section, from ALL visible siblings at once —
          // never per-child in isolation — so exactly one child (the most
          // specific href match, or none) is active. See resolveActiveHref's
          // own doc comment above.
          const activeChildHref = resolveActiveHref(pathname, visibleChildren.map((c) => c.href));

          return (
            <div key={item.label}>
              <button
                onClick={() => toggleExpand(item.label)}
                className={cn(
                  "w-full flex items-center justify-between gap-3 px-3 rounded-lg text-sm font-medium transition-colors",
                  NAV_ITEM_SIZE,
                  "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                  pathname.startsWith(item.href)
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-sidebar-foreground/80"
                )}
              >
                <span className="flex items-center gap-3">
                  <item.icon className="h-4 w-4 flex-shrink-0" />
                  {item.label}
                </span>
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 transition-transform",
                    isExpanded && "rotate-180"
                  )}
                />
              </button>
              {isExpanded && (
                <div className="mt-1 ml-4 pl-3 border-l border-sidebar-border space-y-1 maxh-700:space-y-0.5">
                  {visibleChildren.map((child) => (
                    <Link
                      key={child.href}
                      href={child.href}
                      className={cn(
                        "flex items-center gap-2 px-3 rounded-lg text-sm transition-colors",
                        NAV_CHILD_SIZE,
                        child.href === activeChildHref
                          ? "bg-sidebar-primary text-sidebar-primary-foreground font-medium"
                          : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                      )}
                    >
                      {child.label}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          );
        }

        return (
          <Link
            key={item.href}
            href={item.href}
            className={cn(
              "flex items-center gap-3 px-3 rounded-lg text-sm font-medium transition-colors",
              NAV_ITEM_SIZE,
              active
                ? "bg-sidebar-primary text-sidebar-primary-foreground"
                : "text-sidebar-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            )}
          >
            <item.icon className="h-4 w-4 flex-shrink-0" />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );

  const renderFooter = (isCollapsed: boolean) => (
    <div className="p-2 border-t border-sidebar-border space-y-1 maxh-700:space-y-0.5">
      {isCollapsed ? (
        <>
          <Link
            href="/settings"
            title="Settings"
            className={cn("flex items-center justify-center rounded-lg text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors", NAV_ICON_SIZE)}
          >
            <Settings className="h-5 w-5" />
          </Link>
          <button
            type="button"
            onClick={toggleHelpGuide}
            title="Help Guide"
            aria-label="Help Guide"
            className={cn("w-full flex items-center justify-center rounded-lg text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors", NAV_ICON_SIZE)}
          >
            <BookOpen className="h-5 w-5" />
          </button>
        </>
      ) : (
        <>
          <Link
            href="/settings"
            className={cn("flex items-center gap-3 px-3 rounded-lg text-sm text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors", NAV_ITEM_SIZE)}
          >
            <Settings className="h-4 w-4" />
            Settings
          </Link>
          <button
            type="button"
            onClick={toggleHelpGuide}
            aria-label="Help Guide"
            className={cn("w-full flex items-center gap-3 px-3 rounded-lg text-sm text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground transition-colors", NAV_ITEM_SIZE)}
          >
            <BookOpen className="h-4 w-4" />
            Help Guide
          </button>
        </>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop — unchanged behavior/styling (expanded/collapsed state +
          persistence, the collapse toggle button, icon-only mode): just
          hidden below `md` now, where the mobile drawer below takes over. */}
      <aside
        className={cn(
          "hidden md:flex h-screen flex-col bg-sidebar text-sidebar-foreground border-r border-sidebar-border transition-all duration-200 flex-shrink-0",
          collapsed ? "w-16" : "w-64"
        )}
      >
        {renderHeader(collapsed, true)}
        {renderNav(collapsed)}
        {renderFooter(collapsed)}
      </aside>

      {/* Mobile — off-canvas drawer, hidden entirely at `md` and up (the
          desktop <aside> above takes over there). Always renders the full
          (non-collapsed) nav — "collapsed" is a desktop space-saving
          concept that doesn't apply to an on-demand overlay. Everything
          else (focus trap, Escape, backdrop click, scroll lock, the X
          close button) comes from Radix's Dialog primitive via
          components/ui/sheet.tsx — not reimplemented here. Closing is
          driven by MobileSidebarProvider's shared state (opened from the
          Topbar's hamburger button, a sibling component), and also closes
          automatically on navigation (see the pathname effect above). */}
      <Sheet open={mobileOpen} onOpenChange={(open) => !open && closeMobile()}>
        <SheetContent
          title="Navigation menu"
          className="md:hidden"
          onCloseAutoFocus={(e) => {
            // Restore focus to the REAL hamburger button in the Topbar —
            // see MobileSidebarProvider's triggerRef doc comment for why
            // Radix can't do this automatically on its own here.
            e.preventDefault();
            mobileTriggerRef.current?.focus();
          }}
        >
          {renderHeader(false, false)}
          {renderNav(false)}
          {renderFooter(false)}
        </SheetContent>
      </Sheet>
    </>
  );
}
