"use client";

import { useEffect, useState } from "react";

/**
 * True once this component has hydrated (its effects run only in the
 * browser, after React attached event handlers). Exposed as a
 * `data-hydrated` marker on interactive views so automated checks can wait
 * for real interactivity instead of guessing with sleeps or `networkidle`
 * (which never settles with the app's persistent realtime connection).
 */
export function useHydrated(): boolean {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return hydrated;
}
