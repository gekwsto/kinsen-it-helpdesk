/**
 * Gantt split-panel sizing (components/gantt/gantt-chart.tsx).
 *
 * The left Project/Activity panel has an EXPLICIT, bounded width — it is
 * never derived from its content (the old <table> auto layout sized the
 * column to the longest nowrap title, which is what let one long title
 * push the timeline out of view). The user can resize it with the divider;
 * this clamp keeps it within sensible bounds for the available width so
 * the timeline always keeps a real share of the chart.
 */
export const GANTT_LEFT_PANEL = {
  /** Initial width on desktop when the user hasn't resized yet. */
  default: 320,
  min: 200,
  /** Narrow containers (phones) — a smaller floor so the timeline isn't squeezed out. */
  minNarrow: 140,
  max: 640,
  /** Container width below which the narrow floor / larger timeline share apply. */
  narrowBreakpoint: 640,
  /** Share of the chart width always left to the timeline. */
  minTimelineFraction: 0.4,
  minTimelineFractionNarrow: 0.5,
  /** Keyboard resize steps (px). */
  step: 16,
  largeStep: 64,
} as const;

export const GANTT_LEFT_PANEL_STORAGE_KEY = "kinsen-gantt-left-panel-width";

/** Inclusive [min, max] the left panel may take inside a chart of `containerWidth` px (null = not measured yet). */
export function leftPanelBounds(containerWidth: number | null): { min: number; max: number } {
  const P = GANTT_LEFT_PANEL;
  if (!containerWidth || containerWidth <= 0) return { min: P.min, max: P.max };
  const narrow = containerWidth < P.narrowBreakpoint;
  const min = narrow ? P.minNarrow : P.min;
  const byContainer = Math.floor(containerWidth * (1 - (narrow ? P.minTimelineFractionNarrow : P.minTimelineFraction)));
  return { min, max: Math.max(min, Math.min(P.max, byContainer)) };
}

/** The width actually rendered for a preferred (dragged/stored) width. */
export function clampLeftPanelWidth(preferred: number, containerWidth: number | null): number {
  const { min, max } = leftPanelBounds(containerWidth);
  const value = Number.isFinite(preferred) ? preferred : GANTT_LEFT_PANEL.default;
  return Math.round(Math.min(Math.max(value, min), max));
}
