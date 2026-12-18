"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

export function KbSearchBox({ initial = "", large = false, autoFocus = false, action = "/knowledge-base/browse" }: { initial?: string; large?: boolean; autoFocus?: boolean; action?: string }) {
  const [q, setQ] = useState(initial);
  const router = useRouter();
  return (
    <form
      role="search"
      className="flex w-full gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        router.push(`${action}?q=${encodeURIComponent(q.trim())}`);
      }}
    >
      <div className="relative flex-1">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          aria-label="Search the Knowledge Base"
          value={q}
          autoFocus={autoFocus}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search guides, articles and FAQs (Greek or English)…"
          className={large ? "h-12 pl-9 text-base" : "pl-9"}
          maxLength={300}
        />
      </div>
      <Button type="submit" className={large ? "h-12 px-6" : undefined}>Search</Button>
    </form>
  );
}
