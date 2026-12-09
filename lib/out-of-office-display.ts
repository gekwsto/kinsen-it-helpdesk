/**
 * Resource Planning ONLY — how an Out of Office entry is painted. Kept apart
 * from lib/resource-planning-classification.ts on purpose: that module is
 * the Activity-bar classification (exactly three colors, unchanged); an
 * absence is not an Activity and never takes part in its precedence.
 *
 * `textColor` is dark slate: on #779801 it is ~5.3:1 (white would be ~3.3:1).
 */
export const OUT_OF_OFFICE_DISPLAY = {
  key: "OUT_OF_OFFICE",
  label: "Out of Office",
  color: "#779801",
  textColor: "#0f172a",
  /** Opacity of the shaded unavailable range behind a resource row's bars. */
  shadeOpacity: 0.18,
} as const;
