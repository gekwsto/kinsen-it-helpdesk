import { auth } from "@/lib/auth";
import type { MembershipActor } from "@/lib/services/membership/membership-service";

/** The signed-in admin as a membership-audit actor (actor id + a request correlation id). */
export async function currentAdminActor(correlationPrefix: string): Promise<MembershipActor> {
  const session = await auth();
  return { type: "ADMIN", userId: session?.user?.id ?? null, correlationId: `${correlationPrefix}:${Date.now()}` };
}
