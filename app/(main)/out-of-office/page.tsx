import { redirect } from "next/navigation";
import { CalendarOff } from "lucide-react";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { isOutOfOfficeAdmin, listOutOfOfficeEntries } from "@/lib/services/out-of-office-service";
import { OutOfOfficeManager } from "@/components/out-of-office/out-of-office-manager";

/**
 * Out of Office management — every active user manages their own full-day
 * absences; an Administrator can also manage everyone's. Shown only on
 * Resource Planning (see lib/services/out-of-office-service.ts).
 */
export default async function OutOfOfficePage() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const viewer = { userId: session.user.id, role: session.user.role };
  const isAdmin = isOutOfOfficeAdmin(viewer);
  const [entries, users] = await Promise.all([
    listOutOfOfficeEntries(viewer),
    isAdmin
      ? prisma.user.findMany({ where: { isActive: true }, select: { id: true, name: true, email: true }, orderBy: [{ name: "asc" }, { email: "asc" }] })
      : Promise.resolve([]),
  ]);

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg bg-primary/10">
          <CalendarOff className="h-5 w-5 text-primary" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Out of Office</h1>
          <p className="text-muted-foreground mt-0.5">
            Full-day absences, shown on Resource Planning. Start and End dates are both included.
          </p>
        </div>
      </div>
      <OutOfOfficeManager initialEntries={entries} currentUserId={session.user.id} isAdmin={isAdmin} users={users} />
    </div>
  );
}
