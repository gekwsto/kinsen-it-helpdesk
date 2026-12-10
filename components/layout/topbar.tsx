"use client";

import { signOut } from "next-auth/react";
import { LogOut, User, ChevronDown, Menu, Search, CalendarOff } from "lucide-react";
import { useMobileSidebar } from "@/components/layout/mobile-sidebar-provider";
import { useCommandPalette } from "@/components/command-palette/command-palette-provider";
import { getInitials } from "@/lib/utils";
import { Role } from "@prisma/client";
import { getSessionSyncChannel, broadcastLogout } from "@/lib/client-session-broadcast";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import { NotificationDropdown } from "@/components/notifications/notification-dropdown";
import { WorkspaceSelector } from "@/components/workspace/workspace-selector";
import { ThemeToggle } from "@/components/theme/theme-toggle";

const ROLE_LABELS: Record<Role, string> = {
  ADMIN: "Administrator",
  IT_AGENT: "IT Agent",
  DEPARTMENT_MANAGER: "Dept. Manager",
  DIRECTOR: "Director",
  USER: "User",
};

const ROLE_BADGE_VARIANTS: Record<Role, string> = {
  ADMIN: "bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400 border-red-200 dark:border-red-800",
  IT_AGENT: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-800",
  DEPARTMENT_MANAGER: "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-400 border-purple-200 dark:border-purple-800",
  DIRECTOR: "bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800",
  USER: "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300 border-gray-200 dark:border-gray-700",
};

interface TopbarProps {
  user: {
    name?: string | null;
    email?: string | null;
    image?: string | null;
    role: Role;
    /** Persisted CustomRole.name — preferred over ROLE_LABELS below when present (renamed built-in role or a genuinely custom role). */
    roleName?: string | null;
  };
}

export function Topbar({ user }: TopbarProps) {
  const { toggle: toggleMobileSidebar, triggerRef } = useMobileSidebar();
  const { setOpen: setCommandPaletteOpen } = useCommandPalette();

  return (
    <header className="h-[var(--app-header-height)] border-b bg-background flex items-center justify-between gap-2 sm:gap-4 px-3 sm:px-6 sticky top-0 z-30">
      {/* Left group takes the remaining width and may shrink (the department
          chip truncates); the right-hand controls never shrink, so the two
          groups can no longer overlap on narrow screens. */}
      <div className="flex flex-1 items-center gap-2 min-w-0">
        {/* Hamburger — mobile/tablet only (hidden at `md` and up, where the
            persistent desktop Sidebar is visible instead). Not a
            SheetTrigger: the drawer it opens lives in a sibling component
            (components/layout/sidebar.tsx), not nested under this button,
            so the two communicate through MobileSidebarProvider's shared
            state instead of Radix's own Trigger/Content pairing. */}
        <button
          ref={triggerRef}
          type="button"
          onClick={toggleMobileSidebar}
          aria-label="Open navigation menu"
          className="md:hidden -ml-1 rounded-lg p-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors flex-shrink-0"
        >
          <Menu className="h-5 w-5" />
        </button>
        <WorkspaceSelector />
      </div>

      <div className="flex flex-shrink-0 items-center gap-1 sm:gap-3">
        {/* Opens the global ⌘K/Ctrl+K palette — same instance the keyboard
            shortcut opens (components/command-palette/command-palette.tsx),
            coordinated through CommandPaletteProvider. */}
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label="Search tickets and projects"
          className="flex items-center gap-2 h-9 px-2.5 sm:px-3 rounded-lg border text-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors"
        >
          <Search className="h-4 w-4" />
          <span className="hidden lg:inline">Search…</span>
          <kbd className="hidden lg:inline rounded border bg-muted px-1 py-0.5 text-[10px] font-mono">⌘K</kbd>
        </button>

        <ThemeToggle />

        {/* Notifications */}
        <NotificationDropdown />

        {/* User menu */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              className="flex items-center gap-2 px-1 sm:pl-2 sm:pr-3 h-9"
            >
              <Avatar className="h-7 w-7">
                <AvatarImage src={user.image ?? undefined} alt={user.name ?? "User"} />
                <AvatarFallback className="text-xs bg-primary text-primary-foreground">
                  {getInitials(user.name)}
                </AvatarFallback>
              </Avatar>
              <div className="hidden lg:block text-left">
                <p className="text-sm font-medium leading-none">{user.name}</p>
                <p className="text-xs text-muted-foreground leading-none mt-0.5">
                  {user.email}
                </p>
              </div>
              <ChevronDown className="hidden sm:block h-3.5 w-3.5 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel className="font-normal">
              <div className="flex flex-col gap-1">
                <p className="text-sm font-medium">{user.name}</p>
                <p className="text-xs text-muted-foreground">{user.email}</p>
                <span
                  className={`mt-1 inline-flex items-center rounded border px-2 py-0.5 text-xs font-medium w-fit ${ROLE_BADGE_VARIANTS[user.role]}`}
                >
                  {user.roleName ?? ROLE_LABELS[user.role]}
                </span>
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild>
              <Link href="/settings">
                <User className="mr-2 h-4 w-4" />
                Profile & Settings
              </Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <Link href="/out-of-office">
                <CalendarOff className="mr-2 h-4 w-4" />
                Out of Office
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => {
                // Same cross-tab channel components/auth/session-expiry-controller.tsx
                // listens on — a manual sign-out here must also end every
                // other open tab's session, not just this one.
                broadcastLogout(getSessionSyncChannel());
                signOut({ callbackUrl: "/login" });
              }}
              className="text-destructive focus:text-destructive"
            >
              <LogOut className="mr-2 h-4 w-4" />
              Sign Out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
