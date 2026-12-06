import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { formatCrmDateTime } from "@/lib/crm/display";
import {
  CRM_TEAM_LEAD_RISK_LIMIT,
  type CrmTeamLeadRisk,
  type CrmTeamLeadRiskGroups,
  type CrmTeamLeadRiskKind,
} from "@/server/crm/team";

const RISK_GROUPS: {
  kind: CrmTeamLeadRiskKind;
  title: string;
  description: string;
}[] = [
  {
    kind: "STALE",
    title: "三日未跟进客户",
    description: "最近三日没有有效跟进，或承接后长期未跟进",
  },
  {
    kind: "POOL_WARNING",
    title: "即将进入公海客户",
    description: "已进入公海预警，请尽快重新推进",
  },
];

export function TeamLeadRiskList({
  leadRisks,
  leadRiskGroups,
}: {
  leadRisks: CrmTeamLeadRisk[];
  leadRiskGroups: CrmTeamLeadRiskGroups;
}) {
  const total = Object.values(leadRiskGroups).reduce(
    (sum, group) => sum + group.total,
    0,
  );
  const truncatedLabels = RISK_GROUPS.filter(
    (group) => leadRiskGroups[group.kind].truncated,
  ).map((group) => group.title);

  return (
    <section aria-labelledby="team-lead-risk-heading" className="space-y-3">
      <div className="flex items-center gap-2">
        <ShieldAlert
          aria-hidden="true"
          className="text-[var(--amber)]"
          size={17}
        />
        <div>
          <h2
            id="team-lead-risk-heading"
            className="text-sm font-semibold text-foreground"
          >
            客户风险
          </h2>
          <p className="mt-0.5 text-xs text-[var(--t-muted)]">
            优先处理长期未联系与即将进入公海的客户。
          </p>
        </div>
      </div>

      {total === 0 ? (
        <div className="rounded-[14px] border border-dashed border-[var(--bd-default)] bg-card px-4 py-8 text-center text-sm text-[var(--t-muted)]">
          当前筛选下没有客户风险
        </div>
      ) : (
        <>
          {truncatedLabels.length > 0 ? (
            <p
              role="status"
              className="rounded-[12px] border border-[var(--amber)]/30 bg-[var(--amber-bg)] px-4 py-2 text-xs text-[var(--amber)]"
            >
              {truncatedLabels.join("、")}较多，当前每类显示前{" "}
              {CRM_TEAM_LEAD_RISK_LIMIT} 条。
            </p>
          ) : null}
          {RISK_GROUPS.map((group) => {
            const stats = leadRiskGroups[group.kind];
            const items = leadRisks.filter(
              (item) => item.kind === group.kind,
            );
            if (stats.total === 0) return null;
            return (
              <section
                key={group.kind}
                aria-label={group.title}
                className="overflow-hidden rounded-[14px] border border-[var(--bd-default)] bg-card"
              >
                <header className="flex items-center justify-between border-b border-[var(--bd-hair)] px-4 py-3">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground">
                      {group.title}
                    </h3>
                    <p className="mt-0.5 text-xs text-[var(--t-muted)]">
                      {group.description}
                    </p>
                  </div>
                  <span className="rounded-full bg-[var(--bg-sunken)] px-2.5 py-1 text-xs tabular-nums text-[var(--t-secondary)]">
                    {stats.total}
                  </span>
                </header>
                <div className="divide-y divide-[var(--bd-hair)]">
                  {items.map((item) => (
                    <article key={item.leadId} className="p-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0">
                          <Link
                            href={`/crm/leads/${item.leadId}`}
                            className="font-medium text-foreground underline-offset-4 hover:text-[var(--teal)]"
                          >
                            {item.clientName}
                          </Link>
                          <p className="mt-1 text-xs text-[var(--t-secondary)]">
                            {item.ownerName}
                            <span aria-hidden="true"> · </span>
                            {item.intentLevel
                              ? `${item.intentLevel} 级意向`
                              : "未评级"}
                          </p>
                        </div>
                        <dl className="grid gap-1 text-xs text-[var(--t-muted)] sm:text-right">
                          <div>
                            最近有效跟进{" "}
                            {formatCrmDateTime(
                              item.lastEffectiveFollowUpAt,
                            )}
                          </div>
                          <div>
                            下次跟进{" "}
                            {formatCrmDateTime(item.nextFollowUpAt)}
                          </div>
                          <div>
                            承接时间{" "}
                            {formatCrmDateTime(item.ownerAssignedAt)}
                          </div>
                        </dl>
                      </div>
                    </article>
                  ))}
                </div>
              </section>
            );
          })}
        </>
      )}
    </section>
  );
}
