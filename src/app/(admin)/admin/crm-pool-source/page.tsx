import { redirect } from "next/navigation";
import { AdminPageHeader } from "@/components/layout/admin-page-header";
import { getSession } from "@/lib/auth/session";
import { isSystemAdmin } from "@/lib/auth/system-role";
import {
  enterprisePoolAutoSyncEnabled,
  resolveEnterprisePoolAutoSyncBatchLimit,
} from "@/server/crm/enterprise-pool-auto-sync";
import { EnterprisePoolBridgeView } from "./_components/enterprise-pool-bridge-view";

export default async function CrmPoolSourcePage() {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  if (!isSystemAdmin(session.user)) redirect("/admin");

  const autoSyncEnabled = enterprisePoolAutoSyncEnabled();
  const autoSyncMaxPerRun =
    resolveEnterprisePoolAutoSyncBatchLimit(undefined) * 100;

  return (
    <div className="space-y-5">
      <AdminPageHeader
        title="企业档案自动同步"
        sub="系统自动把尚未建档的爱企查企业分批同步到公海；已有客户和永久禁呼企业自动跳过。"
      />
      <EnterprisePoolBridgeView
        autoSyncEnabled={autoSyncEnabled}
        autoSyncMaxPerRun={autoSyncMaxPerRun}
      />
    </div>
  );
}
