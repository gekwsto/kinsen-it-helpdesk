"use client";

import Link from "next/link";
import { FileText, BookOpen, HelpCircle, ThumbsUp } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn, formatDate } from "@/lib/utils";

export type KbType = "DOCUMENT" | "ARTICLE" | "FAQ";

export const KB_TYPE_LABEL: Record<KbType, string> = { DOCUMENT: "Document", ARTICLE: "Article", FAQ: "FAQ" };

export function KbTypeIcon({ type, className }: { type: KbType; className?: string }) {
  const Icon = type === "DOCUMENT" ? FileText : type === "FAQ" ? HelpCircle : BookOpen;
  return <Icon className={cn("h-4 w-4 shrink-0", className)} aria-hidden />;
}

export function KbTypeBadge({ type }: { type: KbType }) {
  return (
    <Badge variant="secondary" className="gap-1 font-medium">
      <KbTypeIcon type={type} className="h-3 w-3" />
      {KB_TYPE_LABEL[type]}
    </Badge>
  );
}

const STATUS_STYLE: Record<string, string> = {
  DRAFT: "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300",
  IN_REVIEW: "bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300",
  PUBLISHED: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300",
  ARCHIVED: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-400",
  SUPERSEDED: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400",
  DISCARDED: "bg-zinc-100 text-zinc-500 dark:bg-zinc-900 dark:text-zinc-500",
};
const STATUS_LABEL: Record<string, string> = { DRAFT: "Draft", IN_REVIEW: "In Review", PUBLISHED: "Published", ARCHIVED: "Archived", SUPERSEDED: "Superseded", DISCARDED: "Discarded" };

export function KbStatusBadge({ status }: { status: string }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", STATUS_STYLE[status] ?? STATUS_STYLE.DRAFT)}>{STATUS_LABEL[status] ?? status}</span>;
}

export type KbSnippet = { text: string; highlights: Array<[number, number]> };

/** Renders a server snippet; highlights are character ranges (React-escaped text, never HTML). */
export function KbSnippetText({ snippet, className }: { snippet: KbSnippet | null; className?: string }) {
  if (!snippet) return null;
  const parts: React.ReactNode[] = [];
  let at = 0;
  snippet.highlights.forEach(([s, e], i) => {
    if (s > at) parts.push(snippet.text.slice(at, s));
    parts.push(<mark key={i} className="rounded bg-yellow-200/70 px-0.5 text-inherit dark:bg-yellow-500/30">{snippet.text.slice(s, e)}</mark>);
    at = e;
  });
  if (at < snippet.text.length) parts.push(snippet.text.slice(at));
  return <p className={cn("text-sm text-muted-foreground break-words", className)}>{parts}</p>;
}

export type KbResult = {
  id: string;
  type: KbType;
  title: string;
  summary: string | null;
  categoryPath: string[];
  pageCount: number | null;
  updatedAt: string | null;
  tags: string[];
  helpful: { up: number; down: number } | null;
  snippet: KbSnippet | null;
  pageHits: Array<{ pageNumber: number; snippet: KbSnippet | null }>;
  url: string;
};

export function KbHelpful({ helpful }: { helpful: { up: number; down: number } | null }) {
  if (!helpful) return null;
  const pct = Math.round((helpful.up / (helpful.up + helpful.down)) * 100);
  return (
    <span className="inline-flex items-center gap-1" title={`${helpful.up} helpful · ${helpful.down} not helpful`}>
      <ThumbsUp className="h-3 w-3" aria-hidden /> {pct}% helpful
    </span>
  );
}

export function KbResultCard({ r, onOpen, newTab }: { r: KbResult; onOpen?: (r: KbResult) => void; newTab?: boolean }) {
  const linkProps = newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};
  return (
    <div className="rounded-lg border bg-card p-4 transition-shadow hover:shadow-sm" data-testid="kb-result">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <KbTypeBadge type={r.type} />
        {r.categoryPath.length > 0 && <span className="truncate">{r.categoryPath.join(" › ")}</span>}
      </div>
      <Link href={r.url} {...linkProps} onClick={() => onOpen?.(r)} className="mt-1.5 block font-medium leading-snug hover:underline break-words">
        {r.title}
      </Link>
      {r.snippet ? <KbSnippetText snippet={r.snippet} className="mt-1 line-clamp-3" /> : r.summary ? <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{r.summary}</p> : null}
      {r.pageHits.length > 0 && (
        <ul className="mt-2 space-y-1">
          {r.pageHits.map((h) => (
            <li key={h.pageNumber} className="text-sm">
              <Link href={`${r.url}?page=${h.pageNumber}`} {...linkProps} onClick={() => onOpen?.(r)} className="font-medium text-primary hover:underline">
                Page {h.pageNumber}
              </Link>
              {h.snippet && <KbSnippetText snippet={h.snippet} className="inline ml-2" />}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {r.pageCount ? <span>{r.pageCount} page{r.pageCount === 1 ? "" : "s"}</span> : null}
        {r.updatedAt && <span>Updated {formatDate(r.updatedAt)}</span>}
        <KbHelpful helpful={r.helpful} />
      </div>
    </div>
  );
}

export async function kbFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...(init?.body && !(init.body instanceof FormData) && typeof init.body === "string" ? { "Content-Type": "application/json" } : {}), ...(init?.headers ?? {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { message?: string; error?: string }).message ?? (data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}
