"use client";

import type { ShareDepartmentChoices } from "@/lib/services/ticket-share-department-service";

const label = (o: { name: string; companyName: string | null }) => (o.companyName ? `${o.name} · ${o.companyName}` : o.name);

/**
 * Which of the requester's own Departments "Share with my department" uses.
 * One Department or a unique primary one → shown, not asked. Several and no
 * unique primary → an explicit, required choice (never guessed). The server
 * (ticket-share-department-service.ts) re-resolves and validates it anyway.
 */
export function ShareDepartmentPicker({
  choices,
  active,
  value,
  onChange,
  error,
  disabled,
}: {
  choices: ShareDepartmentChoices;
  /** Whether sharing is (being) turned on — the picker only appears then. */
  active: boolean;
  value: string | null;
  onChange: (id: string) => void;
  error?: string | null;
  disabled?: boolean;
}) {
  if (choices.options.length === 0) {
    return <p className="pl-6 text-xs text-muted-foreground" data-testid="share-department-none">You have no active Department to share with.</p>;
  }
  if (!active) return null;
  const fixed = choices.defaultId ? choices.options.find((o) => o.id === choices.defaultId) : null;
  if (fixed) {
    return (
      <p className="pl-6 text-xs text-muted-foreground" data-testid="share-department-fixed">
        Visible to members of <span className="font-medium text-foreground">{label(fixed)}</span>
        {choices.options.length > 1 ? " (your primary Department)" : ""}.
      </p>
    );
  }
  return (
    <div className="space-y-1 pl-6">
      <label htmlFor="share-department-select" className="text-xs text-muted-foreground">Share with which of your Departments? (required)</label>
      <select
        id="share-department-select"
        data-testid="share-department-select"
        className="block w-full max-w-sm rounded-md border bg-background px-2 py-1.5 text-sm"
        value={value ?? ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="" disabled>Select a Department</option>
        {choices.options.map((o) => <option key={o.id} value={o.id}>{label(o)}</option>)}
      </select>
      {error && <p role="alert" className="text-xs text-destructive" data-testid="share-department-error">{error}</p>}
    </div>
  );
}
