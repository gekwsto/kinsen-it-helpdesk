import { cache } from "react";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";

/**
 * Request-scoped memo of the default Working Days Calendar for server-rendered
 * pages (one query per render). Kept apart from working-calendar-service so
 * framework-independent consumers (e.g. the standalone historical import
 * package) never bundle React. Delegates to loadWorkingCalendar() — the one
 * authoritative implementation.
 */
export const getWorkingCalendarForRequest = cache(() => loadWorkingCalendar());
