"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export type KbManageNavFlags = { categories: boolean; mappings: boolean; imports: boolean; analytics: boolean };

export function KbManageNav({ flags }: { flags: KbManageNavFlags }) {
  const path = usePathname();
  const tabs = [
    { href: "/knowledge-base/manage", label: "Dashboard", exact: true, show: true },
    { href: "/knowledge-base/manage/items", label: "Content", show: true },
    { href: "/knowledge-base/manage/categories", label: "Categories", show: flags.categories },
    { href: "/knowledge-base/manage/mappings", label: "Ticket Category Mapping", show: flags.mappings },
    { href: "/knowledge-base/manage/imports", label: "Imports", show: flags.imports },
    { href: "/knowledge-base/manage/analytics", label: "Analytics", show: flags.analytics },
  ].filter((t) => t.show);
  return (
    <nav className="-mx-1 flex gap-1 overflow-x-auto border-b pb-px" aria-label="Knowledge Base management">
      {tabs.map((t) => {
        const active = t.exact ? path === t.href : path.startsWith(t.href);
        return (
          <Link key={t.href} href={t.href} aria-current={active ? "page" : undefined}
            className={`whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors ${active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
