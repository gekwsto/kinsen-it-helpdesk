import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { recommend } from "@/lib/knowledge-base/search-service";

/**
 * Suggestions for the Create Ticket form. The unsaved title/description are
 * used in memory for this one query only — never logged, stored or sent to
 * any external service. Returns only PUBLISHED items.
 */
const schema = z.object({
  departmentId: z.string().max(40).nullable().optional(),
  ticketCategoryId: z.string().max(40).nullable().optional(),
  title: z.string().max(500).nullable().optional(),
  description: z.string().max(5000).nullable().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

export async function POST(req: NextRequest) {
  return withKb(async () => {
    const body = schema.parse(await req.json());
    return json(await recommend(body));
  });
}
