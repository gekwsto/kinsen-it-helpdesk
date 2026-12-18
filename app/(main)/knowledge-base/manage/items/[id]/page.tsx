import { auth } from "@/lib/auth";
import { KbItemManage } from "@/components/knowledge-base/kb-item-manage";

export default async function KbManageItemPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  return <KbItemManage itemId={id} currentUserId={session?.user?.id ?? ""} />;
}
