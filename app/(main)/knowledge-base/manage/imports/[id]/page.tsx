import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbImportDetail } from "@/components/knowledge-base/kb-imports-admin";

export default async function KbImportDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  if (!caps?.import) return <p className="text-muted-foreground">You do not have permission to import Knowledge Base content.</p>;
  return <KbImportDetail id={id} canPublish={caps.publish.global} />;
}
