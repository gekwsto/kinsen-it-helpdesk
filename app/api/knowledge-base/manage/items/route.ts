import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json, readUploadedFile } from "@/lib/knowledge-base/api";
import { createItem, MAX_DOCUMENT_BYTES, KbError } from "@/lib/knowledge-base/item-service";
import { listManageableItems } from "@/lib/knowledge-base/manage-list";
import { assertTicketDraftAllowed } from "@/lib/knowledge-base/ticket-integration-service";
import { addItemMappings } from "@/lib/knowledge-base/category-service";
import { getKbCapabilities } from "@/lib/knowledge-base/authz";

const listSchema = z.object({
  q: z.string().max(200).optional(),
  status: z.enum(["DRAFT", "IN_REVIEW", "PUBLISHED", "ARCHIVED"]).optional(),
  type: z.enum(["DOCUMENT", "ARTICLE", "FAQ"]).optional(),
  categoryId: z.string().max(40).optional(),
  mine: z.enum(["1", "0"]).optional(),
  reviewDue: z.enum(["1", "0"]).optional(),
  page: z.coerce.number().int().min(1).max(10000).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
});

export async function GET(req: NextRequest) {
  return withKb(async (actor) => {
    const caps = await getKbCapabilities(actor);
    if (!caps.canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    const p = listSchema.parse(Object.fromEntries(req.nextUrl.searchParams));
    return json(await listManageableItems(actor, { ...p, mine: p.mine === "1", reviewDue: p.reviewDue === "1" }));
  });
}

const createSchema = z.object({
  type: z.enum(["DOCUMENT", "ARTICLE", "FAQ"]),
  categoryId: z.string().min(1).max(40),
  owningDepartmentId: z.string().max(40).nullable().optional(),
  responsibleUserId: z.string().max(40).nullable().optional(),
  nextReviewAt: z.coerce.date().nullable().optional(),
  title: z.string().min(1).max(300),
  summary: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().max(60)).max(30).optional(),
  keywords: z.array(z.string().max(60)).max(50).optional(),
  bodyHtml: z.string().max(500_000).nullable().optional(),
  articleKind: z.enum(["HOW_TO", "TROUBLESHOOTING", "KNOWN_ISSUE", "WORKAROUND", "PROCEDURE", "GENERAL"]).nullable().optional(),
  changeSummary: z.string().max(2000).nullable().optional(),
  sourceTicketId: z.string().max(40).nullable().optional(),
  ticketCategoryIds: z.array(z.string().max(40)).max(50).optional(),
});

/** Create a Document (multipart: "file" + "data" JSON) or an Article/FAQ (JSON). Always starts as Draft. */
export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    const isMultipart = (req.headers.get("content-type") ?? "").includes("multipart/form-data");
    let raw: unknown;
    let pdf: { buffer: Buffer; filename: string } | null = null;
    if (isMultipart) {
      const up = await readUploadedFile(req, "file", MAX_DOCUMENT_BYTES);
      raw = JSON.parse(String(up.form.get("data") ?? "{}"));
      pdf = { buffer: up.buffer, filename: up.filename };
    } else raw = await req.json();
    const data = createSchema.parse(raw);
    if (data.sourceTicketId) await assertTicketDraftAllowed(actor, data.sourceTicketId);
    const res = await createItem(actor, { ...data, pdf });
    // Optional initial Ticket Category mappings — separately authorized (manageMappings).
    // The draft already exists at this point, so a refused mapping is reported, not thrown.
    let mappingWarning: string | null = null;
    if (data.ticketCategoryIds?.length) {
      try {
        await addItemMappings(actor, [res.itemId], data.ticketCategoryIds);
      } catch (err) {
        if (!(err instanceof KbError)) throw err;
        mappingWarning = err.message;
      }
    }
    return json({ ...res, mappingWarning }, 201);
  });
}
