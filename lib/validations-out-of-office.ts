import { z } from "zod";

/** "YYYY-MM-DD" that is a real calendar date (UTC date-only). */
const dateOnly = (label: string) =>
  z
    .string({ required_error: `${label} is required.` })
    .trim()
    .min(1, `${label} is required.`)
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must be YYYY-MM-DD.`)
    .refine((v) => {
      const d = new Date(`${v}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
    }, `${label} is not a valid calendar date.`);

const notes = z
  .string()
  .trim()
  .max(1000, "Notes must be at most 1000 characters.")
  .nullish()
  .transform((v) => (v ? v : null));

/** Inclusive range: End Date may equal Start Date (a single day), never precede it. */
const rangeRule = (v: { startDate: string; endDate: string }) => v.endDate >= v.startDate;
const rangeMessage = { message: "End Date cannot be before Start Date.", path: ["endDate"] };

/** POST — `userId` is honored only for Administrators (the route enforces it); everyone else always creates for themselves. */
export const createOutOfOfficeSchema = z
  .object({ startDate: dateOnly("Start Date"), endDate: dateOnly("End Date"), notes, userId: z.string().trim().min(1).optional() })
  .refine(rangeRule, rangeMessage);

/** PATCH — the full editable state (dates + notes); the owner never changes. */
export const updateOutOfOfficeSchema = z
  .object({ startDate: dateOnly("Start Date"), endDate: dateOnly("End Date"), notes })
  .refine(rangeRule, rangeMessage);
