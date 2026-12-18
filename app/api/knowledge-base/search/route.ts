import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { searchPublished } from "@/lib/knowledge-base/search-service";
import { recordSearch, purgeExpiredAnalytics } from "@/lib/knowledge-base/analytics-service";
import { normalizeNameKey } from "@/lib/knowledge-base/text-normalize";

const schema = z.object({
  q: z.string().max(500).optional(),
  categoryId: z.string().max(40).optional(),
  type: z.enum(["DOCUMENT", "ARTICLE", "FAQ"]).optional(),
  tag: z.string().max(100).optional(),
  owningDepartmentId: z.string().max(40).optional(),
  ticketCategoryId: z.string().max(40).optional(),
  sort: z.enum(["relevance", "popular", "updated", "title"]).optional(),
  page: z.coerce.number().int().min(1).max(500).optional(),
  pageSize: z.coerce.number().int().min(1).max(50).optional(),
  // "kb" = the standalone Knowledge Base search box (the only source recorded in search analytics).
  source: z.enum(["kb", "picker"]).optional(),
});

/** Published-only search. Every active signed-in user; no Department/role filter by design. */
export async function GET(req: NextRequest) {
  return withKb(async () => {
    const p = schema.parse(Object.fromEntries(req.nextUrl.searchParams));
    const res = await searchPublished({ ...p, q: p.q?.trim() || null });
    if (p.source === "kb" && p.q?.trim() && (p.page ?? 1) === 1) {
      // Awaited (cheap upsert) so the aggregate is consistent; failures never affect the search itself.
      await recordSearch(normalizeNameKey(p.q), res.total === 0).catch(() => undefined);
      purgeExpiredAnalytics().catch(() => undefined);
    }
    return json(res);
  });
}
