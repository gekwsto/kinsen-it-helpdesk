/**
 * Resource Planning ONLY — Activity bar background by classification.
 *
 * The single resolver every Resource Planning bar (Actual AND Expected
 * timeline mode) and the board's legend read. Exactly three colors, never a
 * fourth (no status / priority / overdue / project coloring, no gradient):
 *
 *   1. Day-to-Day Task    (isDayToDayTask = true)              #79248a
 *   2. Extra Requirement  (isExtraRequirement = true)          #0b55bc
 *   3. Originally Planned (both flags false)                   #94a3b8
 *
 * Precedence is the order above: when BOTH flags are true the bar is a
 * Day-to-Day Task. The flags themselves stay independent — this only
 * decides how a bar is painted.
 *
 * `textColor` keeps the bar title readable on its fixed background in light
 * and dark mode alike (white on the two dark colors; dark slate on the light
 * grey, where white would be ~2.6:1).
 *
 * Not used by Project Gantt, Activity Gantt, Activity cards or the
 * classification badges — they keep their own styling.
 */

export type ResourcePlanningClassificationKey = "DAY_TO_DAY_TASK" | "EXTRA_REQUIREMENT" | "ORIGINALLY_PLANNED";

export interface ResourcePlanningClassification {
  key: ResourcePlanningClassificationKey;
  label: string;
  /** Bar background (#RRGGBB). */
  color: string;
  /** Bar title color on that background (#RRGGBB). */
  textColor: string;
}

/** In precedence order — also the legend's order. */
export const RESOURCE_PLANNING_CLASSIFICATIONS: readonly ResourcePlanningClassification[] = [
  { key: "DAY_TO_DAY_TASK", label: "Day-to-Day Task", color: "#79248a", textColor: "#ffffff" },
  { key: "EXTRA_REQUIREMENT", label: "Extra Requirement", color: "#0b55bc", textColor: "#ffffff" },
  { key: "ORIGINALLY_PLANNED", label: "Originally Planned", color: "#94a3b8", textColor: "#0f172a" },
] as const;

const [DAY_TO_DAY_TASK, EXTRA_REQUIREMENT, ORIGINALLY_PLANNED] = RESOURCE_PLANNING_CLASSIFICATIONS;

export function resolveResourcePlanningClassification(flags: {
  isDayToDayTask?: boolean | null;
  isExtraRequirement?: boolean | null;
}): ResourcePlanningClassification {
  if (flags.isDayToDayTask === true) return DAY_TO_DAY_TASK;
  if (flags.isExtraRequirement === true) return EXTRA_REQUIREMENT;
  return ORIGINALLY_PLANNED;
}
