import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { Library, ArrowRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { KbSearchBox } from "@/components/knowledge-base/kb-search-box";
import { KbResultCard } from "@/components/knowledge-base/kb-shared";
import { getKnowledgeBaseHome } from "@/lib/knowledge-base/home-service";

export const dynamic = "force-dynamic";

/** Knowledge Base home — every active signed-in user; no Department/header-workspace filter. */
export default async function KnowledgeBaseHomePage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const data = await getKnowledgeBaseHome();

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      <section className="rounded-xl border bg-card px-5 py-8 sm:px-8">
        <div className="flex items-center gap-3">
          <Library className="h-7 w-7 text-primary" aria-hidden />
          <h1 className="text-2xl font-bold">Knowledge Base</h1>
        </div>
        <p className="mt-2 text-muted-foreground">Guides, procedures and answers for every employee. Search before you open a ticket.</p>
        <div className="mt-5">
          <KbSearchBox large autoFocus />
        </div>
        <p className="mt-3 text-sm text-muted-foreground">
          {data.totalPublished} published item{data.totalPublished === 1 ? "" : "s"} ·{" "}
          <Link href="/knowledge-base/browse" className="font-medium text-primary hover:underline">Browse everything</Link> ·{" "}
          <Link href="/knowledge-base/faq" className="font-medium text-primary hover:underline">Frequently Asked Questions</Link>
        </p>
      </section>

      <section aria-labelledby="kb-categories">
        <h2 id="kb-categories" className="mb-3 text-lg font-semibold">Browse by category</h2>
        {data.categories.length === 0 ? (
          <p className="rounded-lg border border-dashed p-8 text-center text-muted-foreground">No categories yet.</p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.categories.map((c) => {
              const total = c.counts.DOCUMENT + c.counts.ARTICLE + c.counts.FAQ;
              return (
                <Link key={c.id} href={`/knowledge-base/browse?categoryId=${c.id}`} className="group" data-testid="kb-category-card">
                  <Card className="h-full transition-shadow group-hover:shadow-sm">
                    <CardContent className="p-4">
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-medium break-words">{c.name}</p>
                        <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden />
                      </div>
                      {c.description && <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">{c.description}</p>}
                      <p className="mt-2 text-xs text-muted-foreground">
                        {total === 0 ? "No published items" : [c.counts.DOCUMENT && `${c.counts.DOCUMENT} document${c.counts.DOCUMENT === 1 ? "" : "s"}`, c.counts.ARTICLE && `${c.counts.ARTICLE} article${c.counts.ARTICLE === 1 ? "" : "s"}`, c.counts.FAQ && `${c.counts.FAQ} FAQ${c.counts.FAQ === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
                      </p>
                      {c.subcategories.length > 0 && <p className="mt-1 truncate text-xs text-muted-foreground">{c.subcategories.map((s) => s.name).join(" · ")}</p>}
                    </CardContent>
                  </Card>
                </Link>
              );
            })}
          </div>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        {data.popular.length > 0 && (
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">Popular</CardTitle></CardHeader>
            <CardContent className="space-y-3">{data.popular.map((r) => <KbResultCard key={r.id} r={r} />)}</CardContent>
          </Card>
        )}
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Recently published or updated</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {data.recent.length === 0 ? <p className="text-sm text-muted-foreground">Nothing has been published yet.</p> : data.recent.map((r) => <KbResultCard key={r.id} r={r} />)}
          </CardContent>
        </Card>
        {data.faqs.length > 0 && (
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardTitle className="text-base">Frequently Asked Questions</CardTitle>
              <Link href="/knowledge-base/faq" className="text-sm font-medium text-primary hover:underline">All FAQs</Link>
            </CardHeader>
            <CardContent className="space-y-3">{data.faqs.map((r) => <KbResultCard key={r.id} r={r} />)}</CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
