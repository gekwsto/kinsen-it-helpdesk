"use client";

import { useState } from "react";
import { toast } from "sonner";
import { CalendarDays, Loader2, Pencil, Plus } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DateInput } from "@/components/ui/date-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatIsoDateForInput } from "@/lib/date-input-format";

interface HolidayRow {
  id: string;
  date: string; // YYYY-MM-DD
  name: string;
  isActive: boolean;
  weekday: number; // 0 = Sunday … 6 = Saturday
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ALL = "all";

async function readError(res: Response, fallback: string): Promise<string> {
  const body = await res.json().catch(() => null);
  return body?.message ?? body?.error ?? fallback;
}

/**
 * Admin management of the application-wide Working Days Calendar: year
 * filter, add, edit, deactivate/reactivate (never delete). One entry per
 * date — the API answers 409 for a date that already exists (active or
 * not), and the message is shown next to the date field.
 */
export function WorkingCalendarManagement({ calendarName, initialYear, initialYears, initialHolidays }: { calendarName: string | null; initialYear: number; initialYears: number[]; initialHolidays: HolidayRow[] }) {
  const [year, setYear] = useState<string>(String(initialYear));
  const [years, setYears] = useState<number[]>(initialYears);
  const [holidays, setHolidays] = useState<HolidayRow[]>(initialHolidays);
  const [loading, setLoading] = useState(false);

  const [dialog, setDialog] = useState<{ mode: "create" } | { mode: "edit"; row: HolidayRow } | null>(null);
  const [formDate, setFormDate] = useState("");
  const [formName, setFormName] = useState("");
  const [dateError, setDateError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);

  const yearOptions = Array.from(new Set([...years, initialYear, Number(year) || initialYear])).filter((y) => Number.isFinite(y)).sort((a, b) => a - b);

  const load = async (nextYear: string) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/working-calendar/holidays${nextYear === ALL ? "" : `?year=${nextYear}`}`, { cache: "no-store" });
      if (!res.ok) throw new Error(await readError(res, "Failed to load holidays"));
      const body = (await res.json()) as { years: number[]; holidays: HolidayRow[] };
      setYears(body.years);
      setHolidays(body.holidays);
    } catch (error: any) {
      toast.error(error.message ?? "Failed to load holidays");
    } finally {
      setLoading(false);
    }
  };

  const changeYear = (next: string) => {
    setYear(next);
    void load(next);
  };

  const openCreate = () => {
    setFormDate(year !== ALL ? `${year}-01-01` : "");
    setFormName("");
    setDateError(null);
    setDialog({ mode: "create" });
  };
  const openEdit = (row: HolidayRow) => {
    setFormDate(row.date);
    setFormName(row.name);
    setDateError(null);
    setDialog({ mode: "edit", row });
  };

  const submit = async () => {
    if (!dialog || !formDate || !formName.trim()) return;
    setSaving(true);
    setDateError(null);
    try {
      const isCreate = dialog.mode === "create";
      const payload = isCreate
        ? { date: formDate, name: formName.trim() }
        : { ...(formDate !== dialog.row.date ? { date: formDate } : {}), ...(formName.trim() !== dialog.row.name ? { name: formName.trim() } : {}) };
      if (!isCreate && Object.keys(payload).length === 0) {
        setDialog(null);
        return;
      }
      const res = await fetch(isCreate ? "/api/admin/working-calendar/holidays" : `/api/admin/working-calendar/holidays/${dialog.row.id}`, {
        method: isCreate ? "POST" : "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (res.status === 409) {
        setDateError(await readError(res, "This date is already in the calendar."));
        return;
      }
      if (!res.ok) throw new Error(await readError(res, "Failed to save holiday"));
      toast.success(isCreate ? "Holiday added" : "Holiday updated");
      setDialog(null);
      await load(year);
    } catch (error: any) {
      toast.error(error.message ?? "Failed to save holiday");
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (row: HolidayRow) => {
    setToggling(row.id);
    try {
      const res = await fetch(`/api/admin/working-calendar/holidays/${row.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !row.isActive }),
      });
      if (!res.ok) throw new Error(await readError(res, "Failed to update holiday"));
      const updated = (await res.json()) as HolidayRow;
      setHolidays((prev) => prev.map((h) => (h.id === updated.id ? updated : h)));
      toast.success(updated.isActive ? "Holiday reactivated" : "Holiday deactivated");
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update holiday");
    } finally {
      setToggling(null);
    }
  };

  const isWeekend = (row: HolidayRow) => row.weekday === 0 || row.weekday === 6;
  const formWeekday = formDate ? new Date(`${formDate}T00:00:00.000Z`).getUTCDay() : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <Label htmlFor="working-calendar-year" className="text-sm">Year</Label>
          <Select value={year} onValueChange={changeYear}>
            <SelectTrigger id="working-calendar-year" className="w-36" aria-label="Year">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All years</SelectItem>
              {yearOptions.map((y) => (
                <SelectItem key={y} value={String(y)}>{y}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {calendarName && <span className="text-sm text-muted-foreground">Calendar: {calendarName}</span>}
        <span className="text-sm text-muted-foreground whitespace-nowrap" data-testid="holiday-count">
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : `${holidays.length} holidays`}
        </span>
        <Button onClick={openCreate} size="sm" className="ml-auto">
          <Plus className="h-4 w-4 mr-1.5" />
          Add Holiday
        </Button>
      </div>

      <div className="rounded-lg border overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead className="w-32">Date</TableHead>
              <TableHead className="w-28">Day</TableHead>
              <TableHead>Name</TableHead>
              <TableHead className="w-28">Status</TableHead>
              <TableHead className="w-40"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {holidays.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-sm text-muted-foreground py-10">
                  No holidays for {year === ALL ? "any year" : year}.
                </TableCell>
              </TableRow>
            )}
            {holidays.map((row) => (
              <TableRow key={row.id} data-holiday-date={row.date} className={row.isActive ? undefined : "opacity-50"}>
                <TableCell className="text-sm font-medium tabular-nums">{formatIsoDateForInput(row.date)}</TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {WEEKDAYS[row.weekday]}
                  {isWeekend(row) && (
                    <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground" title="Already a non-working day — does not change any duration">
                      Weekend
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <CalendarDays className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="text-sm">{row.name}</span>
                  </div>
                </TableCell>
                <TableCell>
                  <span className={`text-xs font-medium ${row.isActive ? "text-green-700" : "text-muted-foreground"}`}>{row.isActive ? "Active" : "Inactive"}</span>
                </TableCell>
                <TableCell>
                  <div className="flex items-center justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => openEdit(row)} aria-label={`Edit ${row.name} ${row.date}`}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => toggleActive(row)} disabled={toggling === row.id} aria-label={`${row.isActive ? "Deactivate" : "Reactivate"} ${row.name} ${row.date}`}>
                      {toggling === row.id && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}
                      {row.isActive ? "Deactivate" : "Reactivate"}
                    </Button>
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={!!dialog} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog?.mode === "edit" ? "Edit Holiday" : "Add Holiday"}</DialogTitle>
            <DialogDescription>One entry per date. Durations already stored are not recalculated.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="holiday-date">Date</Label>
              <DateInput id="holiday-date" value={formDate} onChange={(e) => { setFormDate(e.target.value); setDateError(null); }} calendarLabel="Pick holiday date" aria-invalid={!!dateError} />
              {formWeekday !== null && (formWeekday === 0 || formWeekday === 6) && (
                <p className="text-xs text-muted-foreground">This date is a {WEEKDAYS[formWeekday]} — already a non-working day, so it changes no duration and is not moved to another day.</p>
              )}
              {dateError && <p className="text-xs text-destructive" role="alert">{dateError}</p>}
            </div>
            <div className="space-y-2">
              <Label htmlFor="holiday-name">Name</Label>
              <Input id="holiday-name" maxLength={100} value={formName} onChange={(e) => setFormName(e.target.value)} placeholder="e.g. Labour Day" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)}>Cancel</Button>
            <Button onClick={submit} disabled={saving || !formDate || !formName.trim()}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              {dialog?.mode === "edit" ? "Save Changes" : "Add Holiday"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
