import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbManageNav } from "@/components/knowledge-base/kb-manage-nav";

export const dynamic = "force-dynamic";

/** UI gate only — every management API route re-authorizes server-side. */
export default async function KbManageLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const caps = await getKbCapabilities(actorFromSession(session.user));
  if (!caps.canManageAny) {
    return (
      <div className="mx-auto max-w-xl rounded-lg border p-8 text-center" data-testid="kb-manage-forbidden">
        <h1 className="text-xl font-semibold">Knowledge Base management</h1>
        <p className="mt-2 text-muted-foreground">You do not have permission to manage the Knowledge Base. Published content is available to everyone in the Knowledge Base.</p>
        <Link href="/knowledge-base" className="mt-4 inline-block text-primary hover:underline">Go to Knowledge Base</Link>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link href="/knowledge-base" className="hover:underline">Knowledge Base</Link> › Manage</p>
        <h1 className="text-2xl font-bold">Manage Knowledge Base</h1>
      </div>
      <KbManageNav flags={{ categories: caps.manageCategories, mappings: !scopeIsEmpty(caps.manageMappings), imports: caps.import, analytics: caps.viewAnalytics }} />
      {children}
    </div>
  );
}
