/**
 * Shared wrapper for every Knowledge Base API route: authentication (an
 * active, signed-in user — requireAuth), the actor, and uniform error
 * responses (lib/api-errors.ts shape). Authorization itself lives in the
 * services (lib/knowledge-base/*), never in individual routes.
 */
import "server-only";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { prisma } from "@/lib/prisma";
import { requireAuth, SessionExpiredError } from "@/lib/permissions";
import { apiError, zodErrorResponse, unauthorizedResponse, sessionExpiredResponse, internalErrorResponse } from "@/lib/api-errors";
import { actorFromSession, type KbActor } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";
import { KbStorageError } from "@/lib/knowledge-base/storage";

export async function withKb(handler: (actor: KbActor) => Promise<Response>): Promise<Response> {
  let actor: KbActor;
  try {
    const session = await requireAuth();
    actor = actorFromSession(session.user as { id: string; role: KbActor["role"]; customRoleId?: string | null });
    // Defence in depth: the session layer already drops deactivated users;
    // re-check the persisted flag so a stale session can never read content.
    const current = await prisma.user.findUnique({ where: { id: actor.id }, select: { isActive: true } });
    if (!current?.isActive) return unauthorizedResponse();
  } catch (err) {
    if (err instanceof SessionExpiredError) return sessionExpiredResponse();
    return unauthorizedResponse();
  }
  try {
    return await handler(actor);
  } catch (err) {
    return kbErrorResponse(err);
  }
}

export function kbErrorResponse(err: unknown): Response {
  if (err instanceof KbError) return NextResponse.json(apiError(err.code, err.message), { status: err.status });
  if (err instanceof KbStorageError) return NextResponse.json(apiError("storage_error", err.message), { status: err.statusCode });
  if (err instanceof ZodError) return zodErrorResponse(err);
  if (err instanceof SyntaxError) return NextResponse.json(apiError("invalid_json", "Malformed request body."), { status: 400 });
  console.error("[knowledge-base] unexpected error", err);
  return internalErrorResponse();
}

export function json(data: unknown, status = 200): Response {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
}

/** Reads a multipart upload's single file into memory with a hard cap (checked before reading). */
export async function readUploadedFile(req: Request, field: string, maxBytes: number): Promise<{ buffer: Buffer; filename: string; form: FormData }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared && declared > maxBytes + 1024 * 1024) throw new KbError("too_large", `The upload is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, 413);
  const form = await req.formData();
  const file = form.get(field);
  if (!file || typeof file === "string") throw new KbError("file_required", "A file is required.", 422);
  if (file.size > maxBytes) throw new KbError("too_large", `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, 413);
  return { buffer: Buffer.from(await file.arrayBuffer()), filename: file.name || "file", form };
}
