"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { buildWorkingCalendar, type WorkingCalendar } from "@/lib/date-only";

/**
 * The Working Days Calendar in the browser, for duration PREVIEWS — the
 * same active holidays the server uses (GET /api/working-calendar), turned
 * into the same isomorphic WorkingCalendar (lib/date-only.ts), so a preview
 * always equals the value the server persists.
 *
 * Fetched FRESH on every mount of a form that previews durations (only a
 * request already in flight is shared between components mounting together),
 * so an administrator's holiday change is reflected by the next form the
 * user opens — including client-side navigation, which keeps this module
 * alive for the whole session.
 *
 * Fails closed: null while loading AND when loading fails — callers then
 * show no calculated value, never a weekends-only guess. A failure is shown
 * to the user (toast); the server still calculates (or rejects) the
 * persisted value with its own calendar.
 */
let inFlight: Promise<WorkingCalendar | null> | null = null;

function fetchCalendar(): Promise<WorkingCalendar | null> {
  if (!inFlight) {
    inFlight = fetch("/api/working-calendar", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body: { holidays?: unknown }) => {
        if (!Array.isArray(body.holidays)) throw new Error("malformed response");
        return buildWorkingCalendar(body.holidays as string[]);
      })
      .catch(() => {
        toast.error("The Working Days Calendar could not be loaded — calculated durations are not previewed. Saved values are still calculated by the server.", { id: "working-calendar-unavailable" });
        return null;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

export function useWorkingCalendar(): WorkingCalendar | null {
  const [calendar, setCalendar] = useState<WorkingCalendar | null>(null);
  useEffect(() => {
    let alive = true;
    fetchCalendar().then((c) => {
      if (alive) setCalendar(c);
    });
    return () => {
      alive = false;
    };
  }, []);
  return calendar;
}
