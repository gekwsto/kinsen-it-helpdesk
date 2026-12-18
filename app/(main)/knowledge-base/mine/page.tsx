import { Suspense } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbManageList } from "@/components/knowledge-base/kb-manage-list";

export const dynamic = "force-dynamic";

/** Items the user created, authored a version of, or is responsible for. */
export default async function KbMyArticlesPage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const caps = await getKbCapabilities(actorFromSession(session.user));
  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div>
        <p className="text-sm text-muted-foreground"><Link href="/knowledge-base" className="hover:underline">Knowledge Base</Link> › My Articles</p>
        <h1 className="text-2xl font-bold">My Articles</h1>
      </div>
      {caps.canManageAny ? <Suspense><KbManageList mine canCreate={!scopeIsEmpty(caps.create)} /></Suspense> : <p className="text-muted-foreground">You do not have permission to author Knowledge Base content.</p>}
    </div>
  );
}
