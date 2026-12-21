import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { getAnalyticsReport } from "@/lib/knowledge-base/analytics-service";
import { hasKbGlobal, KB_PERMISSION } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

export async function GET(req: NextRequest) {
  return withKb(async (actor) => {
    if (!(await hasKbGlobal(actor, KB_PERMISSION.viewAnalytics))) throw new KbError("forbidden", "You do not have permission to view Knowledge Base analytics.", 403);
    const days = Math.min(Math.max(Number(req.nextUrl.searchParams.get("days") ?? 90) || 90, 1), 365);
    return json(await getAnalyticsReport(days));
  });
}
