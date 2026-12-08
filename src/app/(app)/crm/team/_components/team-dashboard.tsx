import Link from "next/link";
import { UsersRound } from "lucide-react";
import { MetricCard } from "@/components/patterns/moan";
import type { CrmOwnerOption } from "@/server/crm/owners";
import type {
  CrmTeamMemberMetrics,
  CrmTeamSummary,
  CrmTeamWarningFilter,
} from "@/server/crm/team";
import { CRM_TEAM_WARNING_FILTERS } from "@/server/crm/team";

const WARNING_LABELS: Record<CrmTeamWarningFilter, string> = {
  ALL: "全部预警",
  OVERDUE: "仅逾期",
  TODAY: "仅今日",
  UPCOMING: "仅接下来",
};

export function TeamDashboard({
  summary,
  members,
  owners,
  selectedOwnerId,
  selectedWarning,
}: {
  summary: CrmTeamSummary;
  members: CrmTeamMemberMetrics[];
  owners: CrmOwnerOption[];
  selectedOwnerId: string | null;
  selectedWarning: CrmTeamWarningFilter;
}) {
  const cards = [
    { label: "团队成员", value: summary.memberCount },
    { label: "在跟客户", value: summary.activeLeadCount },
    {
      label: "三日未跟进",
      value: summary.staleLeadCount,
      hot: summary.staleLeadCount > 0,
    },
    {
      label: "即将入公海",
      value: summary.poolWarningLeadCount,
      hot: summary.poolWarningLeadCount > 0,
    },
    { label: "今日到期", value: summary.dueTodayCount },
    { label: "已逾期", value: summary.overdueCount, hot: summary.overdueCount > 0 },
    { label: "本期沟通", value: summary.communicationCount },
    { label: "本期预约到所", value: summary.visitBookedCount },
  ];

  return (
    <>
      <section
        aria-label="团队汇总"
        className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-8"
      >
        {cards.map((card) => (
          <MetricCard
            key={card.label}
            label={card.label}
            value={card.value}
            hot={card.hot}
          />
        ))}
      </section>

      <form
        aria-label="团队筛选"
        className="grid gap-3 rounded-[14px] border border-[var(--bd-default)] bg-card p-3 sm:grid-cols-[1fr_1fr_auto]"
      >
        <label className="text-xs text-[var(--t-muted)]">
          员工
          <select
            name="ownerId"
            defaultValue={selectedOwnerId ?? ""}
            className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
          >
            <option value="">全部员工</option>
            {owners.map((owner) => (
              <option key={owner.id} value={owner.id}>
                {owner.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-[var(--t-muted)]">
          预警
          <select
            name="warning"
            defaultValue={selectedWarning}
            className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
          >
            {CRM_TEAM_WARNING_FILTERS.map((value) => (
              <option key={value} value={value}>
                {WARNING_LABELS[value]}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="min-h-11 self-end rounded-[9px] bg-[var(--navy)] px-5 text-sm font-medium text-white"
        >
          筛选
        </button>
      </form>

      <section className="overflow-hidden rounded-[14px] border border-[var(--bd-default)] bg-card">
        <div className="flex items-center gap-2 border-b border-[var(--bd-hair)] px-4 py-3">
          <UsersRound
            aria-hidden="true"
            className="text-[var(--teal)]"
            size={17}
          />
          <h2 className="text-sm font-semibold text-foreground">员工数据</h2>
        </div>
        <div className="overflow-x-auto">
          <table
            aria-label="员工客户与跟进数据"
            className="w-full min-w-[1120px] text-left text-sm"
          >
            <thead className="bg-[var(--bg-sunken)] text-xs text-[var(--t-muted)]">
              <tr>
                <th className="px-4 py-3 font-medium">员工</th>
                <th className="px-3 py-3 text-right font-medium">在跟</th>
                <th className="px-3 py-3 text-right font-medium">
                  三日未跟进
                </th>
                <th className="px-3 py-3 text-right font-medium">
                  即将入公海
                </th>
                <th className="px-3 py-3 text-right font-medium">A</th>
                <th className="px-3 py-3 text-right font-medium">B</th>
                <th className="px-3 py-3 text-right font-medium">C</th>
                <th className="px-3 py-3 text-right font-medium">D</th>
                <th className="px-3 py-3 text-right font-medium">今日</th>
                <th className="px-3 py-3 text-right font-medium">逾期</th>
                <th className="px-3 py-3 text-right font-medium">沟通</th>
                <th className="px-4 py-3 text-right font-medium">
                  预约到所
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--bd-hair)]">
              {members.length === 0 ? (
                <tr>
                  <td
                    colSpan={12}
                    className="px-4 py-8 text-center text-sm text-[var(--t-muted)]"
                  >
                    当前筛选下没有员工数据
                  </td>
                </tr>
              ) : (
                members.map((member) => (
                  <tr key={member.ownerId}>
                    <th scope="row" className="px-4 py-3 font-medium">
                      <Link
                        href={`/crm/leads?scope=all&ownerId=${member.ownerId}`}
                        className="text-foreground underline-offset-4 hover:text-[var(--teal)]"
                      >
                        {member.ownerName}
                      </Link>
                    </th>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.activeLeadCount}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--amber)]">
                      {member.staleLeadCount}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--amber)]">
                      {member.poolWarningLeadCount}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.intentCounts.A}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.intentCounts.B}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.intentCounts.C}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.intentCounts.D}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.dueTodayCount}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--red)]">
                      {member.overdueCount}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.communicationCount}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-[var(--t-secondary)]">
                      {member.visitBookedCount}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
