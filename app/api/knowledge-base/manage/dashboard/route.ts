import { withKb, json } from "@/lib/knowledge-base/api";
import { getDashboardStats } from "@/lib/knowledge-base/analytics-service";
import { getKbCapabilities, kbManageableItemWhere } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

export async function GET() {
  return withKb(async (actor) => {
    const caps = await getKbCapabilities(actor);
    if (!caps.canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    return json({ stats: await getDashboardStats((await kbManageableItemWhere(actor)) ?? {}), capabilities: caps });
  });
}
