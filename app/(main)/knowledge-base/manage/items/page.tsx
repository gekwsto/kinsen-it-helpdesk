import { Suspense } from "react";
import { auth } from "@/lib/auth";
import { actorFromSession, getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbManageList } from "@/components/knowledge-base/kb-manage-list";

export default async function KbManageItemsPage() {
  const session = await auth();
  const caps = session?.user ? await getKbCapabilities(actorFromSession(session.user)) : null;
  return <Suspense><KbManageList canCreate={!!caps && !scopeIsEmpty(caps.create)} /></Suspense>;
}
