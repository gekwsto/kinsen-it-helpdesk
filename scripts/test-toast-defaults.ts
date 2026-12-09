/**
 * Global toast default durations (lib/toast-defaults.ts) against the REAL
 * sonner `toast` singleton: per-type defaults, explicit overrides win,
 * loading / untyped toasts untouched, idempotent application.
 *
 * Usage: npx tsx scripts/test-toast-defaults.ts
 */
import { toast } from "sonner";
import { applyToastDefaults, TOAST_DURATIONS } from "@/lib/toast-defaults";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); }
}
const durationOf = (id: string | number) => (toast.getHistory().find((t) => "id" in t && t.id === id) as { duration?: number; type?: string } | undefined);

// Module load already applied the defaults; re-applying (Fast Refresh /
// repeated import) must be a no-op — the same wrappers, never re-wrapped.
const wrappersBefore = [toast.success, toast.info, toast.warning, toast.error, toast.loading];
applyToastDefaults();
applyToastDefaults();
check("Re-initialization is a no-op (wrappers not re-wrapped, loading untouched)", [toast.success, toast.info, toast.warning, toast.error, toast.loading].every((fn, i) => fn === wrappersBefore[i]));
check("Defaults are exactly success 2000 / info 3000 / warning 4000 / error 5000", JSON.stringify(TOAST_DURATIONS) === JSON.stringify({ success: 2000, info: 3000, warning: 4000, error: 5000 }));
check("toast.success → 2000 ms", durationOf(toast.success("ok"))?.duration === 2000);
check("toast.info → 3000 ms", durationOf(toast.info("fyi"))?.duration === 3000);
check("toast.warning → 4000 ms", durationOf(toast.warning("careful"))?.duration === 4000);
check("toast.error → 5000 ms", durationOf(toast.error("failed"))?.duration === 5000);
check("Explicit override wins (error with duration 10000)", durationOf(toast.error("long", { duration: 10000 }))?.duration === 10000);
check("Explicit Infinity override kept (sticky)", durationOf(toast.success("sticky", { duration: Infinity }))?.duration === Infinity);
const withOptions = durationOf(toast.success("described", { description: "more", id: "fixed-id" }));
check("Other options pass through unchanged (description, id) with the default duration", withOptions?.duration === 2000 && (withOptions as any)?.description === "more" && (withOptions as any)?.type === "success");
const loading = durationOf(toast.loading("saving…"));
check("toast.loading: no duration set (Sonner never auto-dismisses loading toasts)", loading?.type === "loading" && loading?.duration === undefined);
check("Untyped toast(): no duration set (Sonner default)", durationOf(toast("plain"))?.duration === undefined);
const sameId = toast.loading("working…");
toast.success("done", { id: sameId });
check("Loading → success on the same id (operation completed) takes the success default", durationOf(sameId)?.duration === 2000 && durationOf(sameId)?.type === "success");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
