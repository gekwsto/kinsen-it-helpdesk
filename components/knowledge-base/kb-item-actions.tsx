"use client";

import { useEffect, useState } from "react";
import { Check, Copy, ThumbsDown, ThumbsUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { kbFetch } from "@/components/knowledge-base/kb-shared";

/** Records one "view" per page load (the server de-duplicates per user per day). */
export function KbViewTracker({ itemId }: { itemId: string }) {
  useEffect(() => {
    kbFetch("/api/knowledge-base/usage", { method: "POST", body: JSON.stringify({ kind: "view", itemId }) }).catch(() => undefined);
  }, [itemId]);
  return null;
}

export function KbCopyLink({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={async () => {
        const url = `${window.location.origin}${path}`;
        try {
          await navigator.clipboard.writeText(url);
        } catch {
          const t = document.createElement("textarea");
          t.value = url;
          document.body.appendChild(t);
          t.select();
          document.execCommand("copy");
          t.remove();
        }
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
      {copied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}
      {copied ? "Link copied" : "Copy link"}
    </Button>
  );
}

export function KbFeedback({ itemId, initial }: { itemId: string; initial: "helpful" | "not_helpful" | null }) {
  const [value, setValue] = useState(initial);
  const [comment, setComment] = useState("");
  const [showComment, setShowComment] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const send = async (helpful: boolean, withComment?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await kbFetch(`/api/knowledge-base/items/${itemId}/feedback`, { method: "POST", body: JSON.stringify({ helpful, comment: withComment ?? null }) });
      setValue(helpful ? "helpful" : "not_helpful");
      if (!helpful && withComment === undefined) setShowComment(true);
      else { setShowComment(false); setMsg("Thank you for your feedback."); }
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border p-4" data-testid="kb-feedback">
      <p className="text-sm font-medium">Was this helpful?</p>
      <div className="mt-2 flex gap-2">
        <Button size="sm" variant={value === "helpful" ? "default" : "outline"} disabled={busy} aria-pressed={value === "helpful"} onClick={() => send(true)}>
          <ThumbsUp className="mr-2 h-4 w-4" />Helpful
        </Button>
        <Button size="sm" variant={value === "not_helpful" ? "default" : "outline"} disabled={busy} aria-pressed={value === "not_helpful"} onClick={() => send(false)}>
          <ThumbsDown className="mr-2 h-4 w-4" />Not helpful
        </Button>
      </div>
      {showComment && (
        <form className="mt-3 space-y-2" onSubmit={(e) => { e.preventDefault(); send(false, comment.trim() || undefined); }}>
          <label htmlFor="kb-fb-comment" className="text-sm text-muted-foreground">What was missing or wrong? (optional — do not include passwords or personal data)</label>
          <Textarea id="kb-fb-comment" value={comment} onChange={(e) => setComment(e.target.value)} maxLength={2000} rows={3} />
          <Button size="sm" type="submit" disabled={busy}>Send</Button>
        </form>
      )}
      {msg && <p className="mt-2 text-sm text-muted-foreground" role="status">{msg}</p>}
    </div>
  );
}
