"use client";

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Error boundary for /projects (Project list, Project Gantt, Resource
 * Planning). A failed server render — e.g. during a URL-driven filter
 * change — resolves into this message instead of an unresolved transition
 * or a blank page. "Try again" re-runs the server render for the SAME URL
 * (router.refresh inside the transition, then reset the boundary), so the
 * user's filters are kept.
 */
export default function ProjectsError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    console.error("[projects] render failed", error);
  }, [error]);

  return (
    <div className="flex flex-col items-center justify-center min-h-[50vh] text-center gap-4 px-4" role="alert" data-testid="projects-error">
      <AlertTriangle className="h-10 w-10 text-amber-600" />
      <div className="space-y-1">
        <h1 className="text-lg font-semibold">This view couldn&apos;t be loaded</h1>
        <p className="text-sm text-muted-foreground max-w-md">
          Something went wrong while loading the data for these filters. Your filters are kept — try again, or change them.
        </p>
        {error.digest && <p className="text-xs text-muted-foreground">Reference: {error.digest}</p>}
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={isPending}
        onClick={() =>
          startTransition(() => {
            router.refresh();
            reset();
          })
        }
      >
        <RotateCw className={isPending ? "h-4 w-4 mr-2 animate-spin" : "h-4 w-4 mr-2"} />
        Try again
      </Button>
    </div>
  );
}
