import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Download, Paperclip } from "lucide-react";
import { auth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { getPublishedItem } from "@/lib/knowledge-base/read-service";
import { actorFromSession, canViewKbItemManagement } from "@/lib/knowledge-base/authz";
import { prisma } from "@/lib/prisma";
import { KbTypeBadge, KbTypeIcon } from "@/components/knowledge-base/kb-shared";
import { KbPdfViewer } from "@/components/knowledge-base/kb-pdf-viewer";
import { KbCopyLink, KbFeedback, KbViewTracker } from "@/components/knowledge-base/kb-item-actions";

export const dynamic = "force-dynamic";

function fmtDate(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : null;
}
function fmtSize(b: number) {
  return b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** Canonical, stable URL for a Knowledge Base item. Shows its current published version to every signed-in user. */
export default async function KnowledgeBaseItemPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const { id } = await params;
  const { page } = await searchParams;
  const item = await getPublishedItem(id, session.user.id);

  if (!item) {
    // Not published (draft / in review / archived): only people with management sight may see it, in the management view.
    const raw = await prisma.knowledgeBaseItem.findUnique({ where: { id }, select: { owningDepartmentId: true, createdById: true, status: true } });
    if (raw && (await canViewKbItemManagement(actorFromSession(session.user), raw))) redirect(`/knowledge-base/manage/items/${id}`);
    if (raw?.status === "ARCHIVED") {
      return (
        <div className="mx-auto max-w-2xl rounded-lg border p-8 text-center" data-testid="kb-unavailable">
          <h1 className="text-xl font-semibold">This Knowledge Base item is no longer available</h1>
          <p className="mt-2 text-muted-foreground">It has been archived. Search the Knowledge Base for current guidance.</p>
          <Button asChild className="mt-4"><Link href="/knowledge-base">Go to Knowledge Base</Link></Button>
        </div>
      );
    }
    notFound();
  }

  const fileUrl = item.file ? `/api/knowledge-base/files/${item.file.id}` : null;
  const initialPage = Math.max(1, Math.min(item.pageCount ?? 1, Number(page) || 1));

  return (
    <div className="mx-auto max-w-6xl space-y-5">
      <KbViewTracker itemId={item.id} />
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">
          <Link href="/knowledge-base" className="hover:underline">Knowledge Base</Link>
          {item.categoryPath.length > 0 && <> › <Link href={`/knowledge-base/browse?categoryId=${item.categoryId}`} className="hover:underline">{item.categoryPath.join(" › ")}</Link></>}
        </p>
        <div className="flex items-start gap-3">
          <KbTypeIcon type={item.type} className="mt-1 h-6 w-6 shrink-0 text-primary" />
          <h1 className="text-2xl font-bold leading-tight break-words" data-testid="kb-item-title">{item.title}</h1>
        </div>
        {item.summary && item.type !== "FAQ" && <p className="text-muted-foreground">{item.summary}</p>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-muted-foreground">
          <KbTypeBadge type={item.type} />
          {item.pageCount ? <span>{item.pageCount} pages</span> : null}
          {item.publishedAt && <span>Updated {fmtDate(item.publishedAt)}</span>}
          <span>Version {item.versionNumber}</span>
          {item.owningDepartment && <span>Maintained by {item.owningDepartment}</span>}
        </div>
        {item.tags.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {item.tags.map((t) => <Link key={t} href={`/knowledge-base/browse?tag=${encodeURIComponent(t)}`} className="rounded-full border px-2 py-0.5 text-xs hover:bg-muted">{t}</Link>)}
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <KbCopyLink path={`/knowledge-base/items/${item.id}`} />
          {fileUrl && <Button asChild variant="outline" size="sm"><a href={`${fileUrl}?download=1`} data-testid="kb-download"><Download className="mr-2 h-4 w-4" />Download PDF{item.file ? ` (${fmtSize(item.file.sizeBytes)})` : ""}</a></Button>}
        </div>
      </div>

      {item.type === "DOCUMENT" && fileUrl ? (
        <KbPdfViewer itemId={item.id} fileUrl={fileUrl} initialPage={initialPage} pageCount={item.pageCount} />
      ) : (
        <article className="rounded-lg border bg-card p-5 sm:p-7">
          {item.type === "FAQ" && item.summary && <p className="mb-4 text-lg font-medium">{item.summary}</p>}
          {/* bodyHtml is sanitized server-side on every save (lib/knowledge-base/sanitize.ts). */}
          <div className="kb-prose" data-testid="kb-article-body" dangerouslySetInnerHTML={{ __html: item.bodyHtml ?? "" }} />
        </article>
      )}

      {item.attachments.length > 0 && (
        <section className="rounded-lg border p-4">
          <h2 className="mb-2 text-sm font-semibold">Attachments</h2>
          <ul className="space-y-1 text-sm">
            {item.attachments.map((a) => (
              <li key={a.id}><a className="inline-flex items-center gap-2 text-primary hover:underline" href={`/api/knowledge-base/files/${a.id}?download=1`}><Paperclip className="h-4 w-4" />{a.originalFilename} <span className="text-muted-foreground">({fmtSize(a.sizeBytes)})</span></a></li>
            ))}
          </ul>
        </section>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        <KbFeedback itemId={item.id} initial={item.myFeedback} />
        <section className="rounded-lg border p-4">
          <h2 className="text-sm font-medium">Related articles</h2>
          {item.related.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">No related items.</p> : (
            <ul className="mt-2 space-y-1.5 text-sm">
              {item.related.map((r) => (
                <li key={r.id} className="flex items-center gap-2"><KbTypeIcon type={r.type} className="h-4 w-4 shrink-0 text-muted-foreground" /><Link href={`/knowledge-base/items/${r.id}`} className="hover:underline">{r.title}</Link></li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
