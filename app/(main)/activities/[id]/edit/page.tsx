import { auth } from "@/lib/auth";
import { redirect } from "next/navigation";
import { ActivityEditClient } from "./activity-edit-client";
import { listProjectRequestDestinationDepartments } from "@/lib/services/project-request-service";

export default async function EditActivityPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user) redirect("/login");

  // "Department Belongs to" options — every active Department across all
  // Companies, same source as the Project forms. Listing grants nothing:
  // PATCH /api/activities/[id] authorizes the chosen department.
  return <ActivityEditClient id={id} belongsToDepartments={await listProjectRequestDestinationDepartments()} />;
}
