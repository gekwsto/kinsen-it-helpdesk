import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import { format, formatDistanceToNow } from "date-fns";
import { dateOnlyAsLocalDate } from "@/lib/date-only";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatTicketNumber(num: number): string {
  return `KIN-${num}`;
}

/**
 * CANONICAL user-facing date formats (one place for the whole app):
 *   date       dd/MM/yyyy        e.g. 02/12/2026
 *   date+time  dd/MM/yyyy HH:mm  e.g. 02/12/2026 13:30   (24-hour)
 * Presentation only — storage, ISO serialization, time zones, sorting and
 * every calculation keep using the real Date values. null / undefined /
 * invalid input renders as EMPTY_DATE ("—") consistently.
 */
export const DATE_FORMAT = "dd/MM/yyyy";
export const DATE_TIME_FORMAT = "dd/MM/yyyy HH:mm";
export const TIME_FORMAT = "HH:mm";
export const EMPTY_DATE = "—";

type DateValue = Date | string | number | null | undefined;

function toValidDate(date: DateValue): Date | null {
  if (date === null || date === undefined || date === "") return null;
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A timestamp's calendar date, dd/MM/yyyy (local time zone). */
export function formatDate(date: DateValue): string {
  const d = toValidDate(date);
  return d ? format(d, DATE_FORMAT) : EMPTY_DATE;
}

/**
 * Same dd/MM/yyyy output as formatDate, for DATE-ONLY values (start/due/
 * expected/finish dates): renders the stored UTC calendar date
 * (lib/date-only.ts), identical in every browser/server time zone. Genuine
 * timestamps keep using formatDate/formatDateTime.
 */
export function formatDateOnly(date: DateValue): string {
  const d = toValidDate(date);
  return d ? format(dateOnlyAsLocalDate(d), DATE_FORMAT) : EMPTY_DATE;
}

/** A timestamp, dd/MM/yyyy HH:mm (24-hour, local time zone). */
export function formatDateTime(date: DateValue): string {
  const d = toValidDate(date);
  return d ? format(d, DATE_TIME_FORMAT) : EMPTY_DATE;
}

/** A timestamp's time of day, HH:mm (24-hour). */
export function formatTime(date: DateValue): string {
  const d = toValidDate(date);
  return d ? format(d, TIME_FORMAT) : EMPTY_DATE;
}

export function formatRelative(date: Date | string): string {
  return formatDistanceToNow(new Date(date), { addSuffix: true });
}

/**
 * Single-line, whitespace-collapsed snippet of an already-plain-text
 * string — used for list-row previews (e.g. Pending Tickets). NOT an HTML
 * stripper: `PendingTicket.body` (and every other email-derived body field)
 * is canonical plain text by the time it reaches the client — see
 * `htmlToReadableText`/`normalizeStoredEmailBody` in
 * lib/email-ticket-parser.ts, the single place HTML-to-text conversion
 * happens, applied server-side before this value is ever passed down. This
 * just flattens real newlines into spaces for a one-line list preview.
 */
export function toSingleLineSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export function generateTicketEmailSubject(
  ticketNumber: number,
  title: string
): string {
  return `[${formatTicketNumber(ticketNumber)}] ${title}`;
}

export function extractTicketNumberFromSubject(subject: string): number | null {
  const match = subject.match(/\[KIN-(\d+)\]/i);
  return match ? parseInt(match[1], 10) : null;
}

export function truncate(str: string, length: number): string {
  if (str.length <= length) return str;
  return str.slice(0, length) + "...";
}

export function getInitials(name?: string | null): string {
  if (!name) return "?";
  return name
    .split(" ")
    .map((n) => n[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

export function slugify(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}
