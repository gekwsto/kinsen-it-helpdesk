import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { apiError, unauthorizedResponse, zodErrorResponse } from "@/lib/api-errors";
import { createOutOfOfficeSchema } from "@/lib/validations-out-of-office";
import { createOutOfOfficeEntry, listOutOfOfficeEntries, OutOfOfficeError } from "@/lib/services/out-of-office-service";

const outOfOfficeErrorResponse = (error: unknown) => {
  if (error instanceof OutOfOfficeError) return NextResponse.json(apiError(error.code, error.message, error.field ? { field: error.field } : undefined), { status: error.status });
  throw error;
};

/**
 * GET — the caller's own Out of Office entries. Administrators may add
 * `?scope=all` (every user's) or `?userId=` (one user's); anyone else asking
 * for another user gets 403.
 */
export async function GET(req: NextRequest) {
  let session;
  try { session = await requireAuth(); } catch { return unauthorizedResponse(); }
  const sp = req.nextUrl.searchParams;
  try {
    const entries = await listOutOfOfficeEntries({ userId: session.user.id, role: session.user.role }, { all: sp.get("scope") === "all", userId: sp.get("userId") });
    return NextResponse.json(entries, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return outOfOfficeErrorResponse(error);
  }
}

/** POST { startDate, endDate, notes?, userId? } — `userId` other than the caller's own is allowed only for Administrators. */
export async function POST(req: NextRequest) {
  let session;
  try { session = await requireAuth(); } catch { return unauthorizedResponse(); }
  const parsed = createOutOfOfficeSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return zodErrorResponse(parsed.error);
  try {
    const entry = await createOutOfOfficeEntry({ userId: session.user.id, role: session.user.role }, parsed.data);
    return NextResponse.json(entry, { status: 201 });
  } catch (error) {
    return outOfOfficeErrorResponse(error);
  }
}
