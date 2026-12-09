import { toast } from "sonner";

/**
 * App-wide default auto-dismiss time per toast type (ms). Sonner 1.x has a
 * single global `duration` only, so the per-type defaults are applied here,
 * once, to the shared `toast` singleton every `import { toast } from "sonner"`
 * uses — no individual call changes. An explicit `duration` passed by a call
 * always wins. Loading toasts (`toast.loading`, a `toast.promise` while
 * pending) are untouched: Sonner never auto-dismisses them, so they stay
 * until the operation completes / the toast is updated or dismissed.
 * Untyped `toast()` / `toast.message()` keep Sonner's default (4000 ms).
 */
export const TOAST_DURATIONS = {
  success: 2000,
  info: 3000,
  warning: 4000,
  error: 5000,
} as const;

type TypedToast = keyof typeof TOAST_DURATIONS;
type ToastFn = (message: Parameters<typeof toast.success>[0], data?: Parameters<typeof toast.success>[1]) => string | number;

const APPLIED = Symbol.for("app.toastDefaultsApplied");

/** Idempotent (safe across Fast Refresh / repeated imports). */
export function applyToastDefaults(): void {
  const target = toast as unknown as Record<TypedToast, ToastFn> & { [APPLIED]?: boolean };
  if (target[APPLIED]) return;
  for (const type of Object.keys(TOAST_DURATIONS) as TypedToast[]) {
    const original = target[type];
    target[type] = (message, data) => original(message, { ...data, duration: data?.duration ?? TOAST_DURATIONS[type] });
  }
  target[APPLIED] = true;
}

applyToastDefaults();
