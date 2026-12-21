import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbMappingsAdmin } from "@/components/knowledge-base/kb-mappings-admin";

export default async function KbMappingsPage() {
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  if (!caps || scopeIsEmpty(caps.manageMappings)) return <p className="text-muted-foreground">You do not have permission to manage Ticket Category associations.</p>;
  return <KbMappingsAdmin canMapGlobal={caps.manageMappings.global} />;
}
