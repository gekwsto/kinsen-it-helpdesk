"use client";

import * as React from "react";
import { CalendarDays } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatIsoDateForInput, parseDateInput } from "@/lib/date-input-format";

/**
 * The ONE date picker for the app — a drop-in replacement for
 * `<Input type="date">` that DISPLAYS the canonical dd/MM/yyyy format
 * regardless of the browser locale, while keeping the exact same value
 * contract as a native date input:
 *   - `value` is an ISO date-only string "yyyy-MM-dd" (or "");
 *   - `onChange(e)` receives `e.target.value` as "yyyy-MM-dd", or "" when
 *     cleared — fired only for a complete, valid date (or a clear), never
 *     for a half-typed one.
 * Typing accepts dd/MM/yyyy (also d/M/yyyy, dd.MM.yyyy, dd-MM-yyyy) and a
 * pasted ISO yyyy-MM-dd; the calendar button opens the browser's native
 * picker (same underlying value). `onBlur` fires only when focus leaves the
 * whole control (text field + calendar), so inline editors don't close
 * while the calendar is in use. No time zone conversion ever happens — the
 * value is a plain calendar date.
 *
 * Invalid text never lets a stale value through: while the visible text is
 * a non-empty date that is not a real calendar date (or is outside
 * min/max), the field carries a native constraint-validation error
 * (setCustomValidity), so the browser blocks the form submit, and a submit
 * listener on the owning <form> cancels any submit that bypasses native
 * validation (noValidate / requestSubmit-less paths) before React's
 * onSubmit runs. Clearing the text emits "" (optional dates clear; a
 * required field's own validation still applies).
 */
export interface DateInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue" | "onChange"> {
  value?: string | null;
  onChange?: (e: { target: { value: string } }) => void;
  /** Accessible name of the calendar button. */
  calendarLabel?: string;
}

export const DateInput = React.forwardRef<HTMLInputElement, DateInputProps>(function DateInput(
  { value, onChange, onBlur, className, disabled, min, max, calendarLabel = "Open calendar", id, ...rest },
  ref
) {
  const iso = value ?? "";
  const [text, setText] = React.useState(() => formatIsoDateForInput(iso));
  const [invalid, setInvalid] = React.useState(false);
  const lastIso = React.useRef(iso);
  const nativeRef = React.useRef<HTMLInputElement>(null);
  const wrapperRef = React.useRef<HTMLDivElement>(null);
  const textRef = React.useRef<HTMLInputElement | null>(null);
  const setTextRef = React.useCallback(
    (el: HTMLInputElement | null) => {
      textRef.current = el;
      if (typeof ref === "function") ref(el);
      else if (ref) (ref as React.MutableRefObject<HTMLInputElement | null>).current = el;
    },
    [ref]
  );

  // Why the CURRENT text is not an acceptable value ("" = acceptable: empty or a real in-range date).
  const textError = React.useMemo(() => {
    if (text.trim() === "") return "";
    const parsed = parseDateInput(text);
    if (!parsed) return "Enter a valid date as dd/mm/yyyy.";
    if (min && parsed < String(min)) return `The date must be on or after ${formatIsoDateForInput(String(min))}.`;
    if (max && parsed > String(max)) return `The date must be on or before ${formatIsoDateForInput(String(max))}.`;
    return "";
  }, [text, min, max]);
  const textErrorRef = React.useRef(textError);
  textErrorRef.current = textError;

  React.useEffect(() => {
    textRef.current?.setCustomValidity(textError);
  }, [textError]);

  // Block a submit of the owning form while the visible text is invalid —
  // covers forms that skip native constraint validation.
  React.useEffect(() => {
    const form = textRef.current?.form;
    if (!form) return;
    const onSubmit = (e: Event) => {
      if (!textErrorRef.current) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setInvalid(true);
      textRef.current?.focus();
      textRef.current?.reportValidity();
    };
    form.addEventListener("submit", onSubmit, true);
    return () => form.removeEventListener("submit", onSubmit, true);
  }, []);

  // External value changes (reset, URL navigation, server data) re-sync the display.
  React.useEffect(() => {
    if (iso !== lastIso.current) {
      lastIso.current = iso;
      setText(formatIsoDateForInput(iso));
      setInvalid(false);
    }
  }, [iso]);

  const emit = (next: string) => {
    lastIso.current = next;
    onChange?.({ target: { value: next } });
  };

  const handleText = (raw: string) => {
    setText(raw);
    if (raw.trim() === "") {
      setInvalid(false);
      if (iso !== "") emit("");
      return;
    }
    const parsed = parseDateInput(raw);
    if (parsed && (!min || parsed >= String(min)) && (!max || parsed <= String(max))) {
      setInvalid(false);
      if (parsed !== iso) emit(parsed);
    }
  };

  const commitDisplay = () => {
    if (text.trim() === "") return;
    const parsed = parseDateInput(text);
    if (parsed && !textError) {
      setText(formatIsoDateForInput(parsed));
      setInvalid(false);
    } else {
      setInvalid(true);
    }
  };

  return (
    <div
      ref={wrapperRef}
      className={cn("relative flex w-full items-center", disabled && "opacity-50")}
      onBlur={(e) => {
        if (wrapperRef.current && e.relatedTarget instanceof Node && wrapperRef.current.contains(e.relatedTarget)) return;
        commitDisplay();
        onBlur?.(e as unknown as React.FocusEvent<HTMLInputElement>);
      }}
    >
      <input
        {...rest}
        id={id}
        ref={setTextRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={rest.placeholder ?? "dd/mm/yyyy"}
        value={text}
        disabled={disabled}
        aria-invalid={invalid || rest["aria-invalid"] || undefined}
        title={invalid && textError ? textError : rest.title}
        onChange={(e) => handleText(e.target.value)}
        className={cn(
          "flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 pr-9 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed",
          invalid && "border-destructive",
          className
        )}
      />
      <button
        type="button"
        tabIndex={-1}
        aria-label={calendarLabel}
        disabled={disabled}
        className="absolute right-2 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground disabled:pointer-events-none"
        onClick={() => {
          const el = nativeRef.current;
          if (!el) return;
          try {
            el.showPicker();
          } catch {
            el.focus();
          }
        }}
      >
        <CalendarDays className="h-4 w-4" aria-hidden />
      </button>
      {/* The native picker supplies the calendar UI; it is never shown as a field. */}
      <input
        ref={nativeRef}
        type="date"
        tabIndex={-1}
        aria-hidden
        className="pointer-events-none absolute bottom-0 right-0 h-0 w-0 opacity-0"
        value={iso}
        min={min}
        max={max}
        disabled={disabled}
        onChange={(e) => {
          setText(formatIsoDateForInput(e.target.value));
          setInvalid(false);
          if (e.target.value !== iso) emit(e.target.value);
        }}
      />
    </div>
  );
});
