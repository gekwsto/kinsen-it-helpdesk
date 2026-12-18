import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbNewItemForm } from "@/components/knowledge-base/kb-item-form";

const LABEL = { DOCUMENT: "New Document", ARTICLE: "New Article", FAQ: "New FAQ" } as const;

export default async function KbNewItemPage({ searchParams }: { searchParams: Promise<{ type?: string; fromTicket?: string }> }) {
  const sp = await searchParams;
  const type = sp.type === "DOCUMENT" || sp.type === "FAQ" ? sp.type : "ARTICLE";
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  if (!caps || scopeIsEmpty(caps.create)) return <p className="text-muted-foreground">You do not have permission to create Knowledge Base content.</p>;
  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">{LABEL[type]}{sp.fromTicket ? " from ticket" : ""}</h2>
      <KbNewItemForm type={type} fromTicket={sp.fromTicket?.slice(0, 40)} canMap={!scopeIsEmpty(caps.manageMappings)} />
    </div>
  );
}
