import { buildAbsoluteAppUrl } from "@/lib/services/app-url-service";
import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { getPublishedItem } from "@/lib/knowledge-base/read-service";
import { KbError } from "@/lib/knowledge-base/item-service";

/** The published view of an item — 404 for drafts/archived/unknown (no existence oracle). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const item = await getPublishedItem(id, actor.id);
    if (!item) throw new KbError("not_found", "Knowledge Base item not found.", 404);
    // Canonical absolute URL from the existing app-URL configuration (used for links inserted into ticket replies/emails).
    let canonicalUrl = `/knowledge-base/items/${item.id}`;
    try { canonicalUrl = buildAbsoluteAppUrl(canonicalUrl); } catch { /* misconfigured app URL: keep the relative path */ }
    return json({ ...item, canonicalUrl });
  });
}
