import { z } from "zod";

/** "YYYY-MM-DD" that is a real calendar date. */
const holidayDate = z
  .string({ required_error: "Date is required." })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD.")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "Date is not a valid calendar date.");

const holidayName = z.string({ required_error: "Name is required." }).trim().min(1, "Name is required.").max(100, "Name must be at most 100 characters.");

export const createHolidaySchema = z.object({ date: holidayDate, name: holidayName });
export const updateHolidaySchema = z
  .object({ date: holidayDate.optional(), name: holidayName.optional(), isActive: z.boolean().optional() })
  .refine((v) => v.date !== undefined || v.name !== undefined || v.isActive !== undefined, "Nothing to update.");
