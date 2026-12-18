import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbImportsList } from "@/components/knowledge-base/kb-imports-admin";

export default async function KbImportsPage() {
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  if (!caps?.import) return <p className="text-muted-foreground">You do not have permission to import Knowledge Base content.</p>;
  return <KbImportsList />;
}
