import { forbidden } from "next/navigation";
import { PageHeader } from "@/components/patterns/moan";
import { crmTeamMonthToDateRange } from "@/lib/crm/team-period";
import { requireCrmPageSession } from "@/lib/crm/page-session";
import { crmScopeFor } from "@/lib/roles/catalog";
import {
  getCrmTeamDashboard,
  normalizeCrmTeamWarning,
} from "@/server/crm/team";
import { crmOwnerIdSchema } from "@/server/crm/schemas";
import { TeamDashboard } from "./_components/team-dashboard";
import { TeamExceptions } from "./_components/team-exceptions";
import { TeamFollowUpWatchlist } from "./_components/team-follow-up-watchlist";
import { TeamLeadRiskList } from "./_components/team-lead-risk-list";

type Props = {
  searchParams: Promise<{
    ownerId?: string;
    warning?: string;
  }>;
};

export default async function CrmTeamPage({ searchParams }: Props) {
  const params = await searchParams;
  const { session, scope } = await requireCrmPageSession("crm.read", [
    "crm.analytics",
  ]);
  if (
    scope !== "ALL" ||
    crmScopeFor(session.user, "crm.analytics") !== "ALL"
  ) {
    forbidden();
  }

  const parsedOwnerId = crmOwnerIdSchema.safeParse(params.ownerId);
  const ownerId = parsedOwnerId.success ? parsedOwnerId.data : null;
  const warning = normalizeCrmTeamWarning(params.warning);
  const { from, to } = crmTeamMonthToDateRange();
  const data = await getCrmTeamDashboard({
    from,
    to,
    ownerId,
    warning,
  });

  return (
    <main className="mx-auto max-w-6xl space-y-5">
      <PageHeader
        title="团队管理"
        sub="查看员工在跟客户、意向分布、跟进预警和本期经营动作。"
        back={{ href: "/crm", label: "返回今日行动" }}
      />
      <TeamDashboard
        summary={data.summary}
        members={data.members}
        owners={data.filterOptions.owners}
        selectedOwnerId={data.filters.ownerId}
        selectedWarning={data.filters.warning}
      />
      <TeamLeadRiskList
        leadRisks={data.leadRisks}
        leadRiskGroups={data.leadRiskGroups}
      />
      <TeamExceptions exceptions={data.exceptions} />
      <TeamFollowUpWatchlist
        warnings={data.warnings}
        warningGroups={data.warningGroups}
      />
    </main>
  );
}
