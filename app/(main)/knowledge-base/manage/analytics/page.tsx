import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbAnalytics } from "@/components/knowledge-base/kb-analytics";

export default async function KbAnalyticsPage() {
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  if (!caps?.viewAnalytics) return <p className="text-muted-foreground">You do not have permission to view Knowledge Base analytics.</p>;
  return <KbAnalytics />;
}
