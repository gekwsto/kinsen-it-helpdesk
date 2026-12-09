import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { apiError, unauthorizedResponse, zodErrorResponse } from "@/lib/api-errors";
import { updateOutOfOfficeSchema } from "@/lib/validations-out-of-office";
import { deleteOutOfOfficeEntry, OutOfOfficeError, updateOutOfOfficeEntry } from "@/lib/services/out-of-office-service";

const outOfOfficeErrorResponse = (error: unknown) => {
  if (error instanceof OutOfOfficeError) return NextResponse.json(apiError(error.code, error.message, error.field ? { field: error.field } : undefined), { status: error.status });
  throw error;
};

/** PATCH { startDate, endDate, notes? } — own entry, or any entry for an Administrator (another user's entry is 404 to everyone else). */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session;
  try { session = await requireAuth(); } catch { return unauthorizedResponse(); }
  const { id } = await params;
  const parsed = updateOutOfOfficeSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return zodErrorResponse(parsed.error);
  try {
    return NextResponse.json(await updateOutOfOfficeEntry({ userId: session.user.id, role: session.user.role }, id, parsed.data));
  } catch (error) {
    return outOfOfficeErrorResponse(error);
  }
}

/** DELETE — same authorization as PATCH. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session;
  try { session = await requireAuth(); } catch { return unauthorizedResponse(); }
  const { id } = await params;
  try {
    await deleteOutOfOfficeEntry({ userId: session.user.id, role: session.user.role }, id);
    return new NextResponse(null, { status: 204 });
  } catch (error) {
    return outOfOfficeErrorResponse(error);
  }
}
