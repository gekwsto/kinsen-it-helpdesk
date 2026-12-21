"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { SHOW_SUBDEPARTMENT_SHARE_CHECKBOX } from "@/lib/ticket-sharing-ui";
import type { ShareDepartmentChoices } from "@/lib/services/ticket-share-department-service";
import { ShareDepartmentPicker } from "@/components/tickets/share-department-picker";

interface TicketShareTogglesProps {
  ticketId: string;
  initialShareWithDepartment: boolean;
  /** Who the current department share reaches (server-computed), or null when not shared. */
  initialSharedWithLabel?: string | null;
  /** The REQUESTER's own active Departments — the only possible share targets. */
  shareDepartmentChoices?: ShareDepartmentChoices | null;
  initialShareWithSubDepartment: boolean;
  hasSubDepartment: boolean;
  canShareDepartment: boolean;
  canShareSubDepartment: boolean;
}

/** Visible only when the caller is the ticket owner or holds ticket.share.department/subdepartment — computed server-side in app/(main)/tickets/[id]/page.tsx. */
export function TicketShareToggles({
  ticketId,
  initialShareWithDepartment,
  initialSharedWithLabel = null,
  shareDepartmentChoices = null,
  initialShareWithSubDepartment,
  hasSubDepartment,
  canShareDepartment,
  canShareSubDepartment,
}: TicketShareTogglesProps) {
  const [shareWithDepartment, setShareWithDepartment] = useState(initialShareWithDepartment);
  const [shareWithSubDepartment, setShareWithSubDepartment] = useState(initialShareWithSubDepartment);
  const [saving, setSaving] = useState<string | null>(null);
  const [sharedWithLabel, setSharedWithLabel] = useState<string | null>(initialSharedWithLabel);
  // Turning sharing on when the requester has several Departments and no
  // primary one: the choice is made first, then saved (never guessed).
  const [picking, setPicking] = useState(false);
  const choices = shareDepartmentChoices ?? { options: [], defaultId: null };
  const labelFor = (id: string | null | undefined) => {
    const o = choices.options.find((x) => x.id === id);
    return o ? (o.companyName ? `${o.name} · ${o.companyName}` : o.name) : null;
  };

  const patch = async (field: "shareWithDepartment" | "shareWithSubDepartment", value: boolean, shareDepartmentId?: string) => {
    setSaving(field);
    try {
      const res = await fetch(`/api/tickets/${ticketId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(field === "shareWithDepartment" && value && shareDepartmentId ? { [field]: value, shareDepartmentId } : { [field]: value }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? "Failed to update sharing");
      }
      if (field === "shareWithDepartment") {
        setShareWithDepartment(value);
        setPicking(false);
        setSharedWithLabel(value ? labelFor(shareDepartmentId ?? choices.defaultId) : null);
      } else setShareWithSubDepartment(value);
      toast.success("Sharing updated");
    } catch (e: any) {
      toast.error(e.message ?? "Failed to update sharing");
      // revert optimistic UI isn't needed — state wasn't changed until success above
    } finally {
      setSaving(null);
    }
  };

  // Sub-department checkbox is temporarily hidden UI-side only — see lib/ticket-sharing-ui.ts.
  const showSubDepartmentShare = SHOW_SUBDEPARTMENT_SHARE_CHECKBOX && canShareSubDepartment;
  if (!canShareDepartment && !showSubDepartmentShare) return null;

  return (
    <div className="space-y-2">
      {canShareDepartment && (
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            className="h-4 w-4 rounded"
            checked={shareWithDepartment || picking}
            disabled={saving === "shareWithDepartment" || (!shareWithDepartment && choices.options.length === 0)}
            onChange={(e) => {
              if (!e.target.checked) { if (picking) setPicking(false); else patch("shareWithDepartment", false); return; }
              if (!choices.defaultId && choices.options.length > 1) setPicking(true);
              else patch("shareWithDepartment", true);
            }}
          />
          <span className="text-sm">Share with my department</span>
          {saving === "shareWithDepartment" && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
        </label>
      )}
      {canShareDepartment && shareWithDepartment && sharedWithLabel && (
        <p className="pl-6 text-xs text-muted-foreground" data-testid="share-department-current">Visible to members of <span className="font-medium text-foreground">{sharedWithLabel}</span>.</p>
      )}
      {canShareDepartment && !shareWithDepartment && (picking || choices.options.length === 0) && (
        <ShareDepartmentPicker choices={choices} active={picking} value={null} disabled={saving === "shareWithDepartment"} onChange={(id) => patch("shareWithDepartment", true, id)} />
      )}
      {showSubDepartmentShare && (
        <label className={`flex items-center gap-2 ${hasSubDepartment ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}>
          <input
            type="checkbox"
            className="h-4 w-4 rounded"
            checked={shareWithSubDepartment}
            disabled={!hasSubDepartment || saving === "shareWithSubDepartment"}
            onChange={(e) => patch("shareWithSubDepartment", e.target.checked)}
          />
          <span className="text-sm">Share with my sub-department</span>
          {saving === "shareWithSubDepartment" && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground" />}
        </label>
      )}
      {showSubDepartmentShare && !hasSubDepartment && (
        <p className="text-xs text-muted-foreground pl-6">Select a subdepartment before sharing with it.</p>
      )}
    </div>
  );
}
