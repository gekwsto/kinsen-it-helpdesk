"use client";

import { Toaster as Sonner } from "sonner";
import { useThemePreference } from "@/components/theme/use-theme-preference";
// Per-type default durations (success 2s / info 3s / warning 4s / error 5s) — applied once, globally.
import "@/lib/toast-defaults";

// 16px below the app header on every screen size (header height: the
// --app-header-height layout variable, app/globals.css). Only `top` is set —
// Sonner keeps its own right (desktop) / left-right (mobile) insets.
const BELOW_HEADER = { top: "calc(var(--app-header-height) + 16px)" };

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  const { resolvedTheme } = useThemePreference();
  return (
    <Sonner
      theme={resolvedTheme}
      className="toaster group"
      offset={BELOW_HEADER}
      mobileOffset={BELOW_HEADER}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton:
            "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
