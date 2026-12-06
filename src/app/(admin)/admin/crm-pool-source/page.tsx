import { redirect } from "next/navigation";
import { AdminPageHeader } from "@/components/layout/admin-page-header";
import { getSession } from "@/lib/auth/session";
import { isSystemAdmin } from "@/lib/auth/system-role";
import { EnterprisePoolBridgeView } from "./_components/enterprise-pool-bridge-view";

export default async function CrmPoolSourcePage() {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  if (!isSystemAdmin(session.user)) redirect("/admin");

  return (
    <div className="space-y-5">
      <AdminPageHeader
        title="企业档案转公海"
        sub="把尚未建档的爱企查企业按筛选和数量分批转入公海；已有客户和永久禁呼企业自动跳过。"
      />
      <EnterprisePoolBridgeView />
    </div>
  );
}
