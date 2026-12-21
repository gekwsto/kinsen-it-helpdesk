import { withKb, json } from "@/lib/knowledge-base/api";
import { listTicketCategoryOptions } from "@/lib/knowledge-base/category-service";
import { getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

/** Active Ticket Categories as "Category · Department · Company" (management selectors only). */
export async function GET() {
  return withKb(async (actor) => {
    if (!(await getKbCapabilities(actor)).canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    return json({ ticketCategories: await listTicketCategoryOptions() });
  });
}
