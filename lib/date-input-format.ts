/**
 * Pure helpers behind components/ui/date-input.tsx — the date picker's text
 * representation. The VALUE is always an ISO calendar date "yyyy-MM-dd"
 * (exactly what a native <input type="date"> produces), the DISPLAY is the
 * canonical dd/MM/yyyy. Pure string arithmetic on calendar dates: no Date
 * object, no time zone, no UTC shift can ever move the day.
 */
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DISPLAY_RE = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4})$/;

function isRealDate(y: number, m: number, d: number): boolean {
  if (y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return d <= daysInMonth;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "yyyy-MM-dd" → "dd/MM/yyyy"; "" (or an unparseable value) → "". */
export function formatIsoDateForInput(iso: string | null | undefined): string {
  const m = ISO_RE.exec((iso ?? "").trim());
  if (!m) return "";
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/**
 * Parses what a user typed/pasted into a date field: dd/MM/yyyy (also
 * d/M/yyyy and "." or "-" separators) or an ISO yyyy-MM-dd. Returns the ISO
 * date-only string, or null when it isn't a complete, real calendar date
 * (e.g. 31/02/2026).
 */
export function parseDateInput(raw: string): string | null {
  const text = raw.trim();
  let y: number, m: number, d: number;
  const iso = ISO_RE.exec(text);
  const disp = DISPLAY_RE.exec(text);
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (disp) [d, m, y] = [Number(disp[1]), Number(disp[2]), Number(disp[3])];
  else return null;
  if (!isRealDate(y, m, d)) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}
