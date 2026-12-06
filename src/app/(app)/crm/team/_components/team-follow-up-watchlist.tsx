import Link from "next/link";
import { BellRing } from "lucide-react";
import {
  FOLLOW_UP_TYPE_LABELS,
  formatCrmDateTime,
} from "@/lib/crm/display";
import {
  CRM_TEAM_WARNING_PER_OWNER_STAGE_LIMIT,
  type CrmTeamWarning,
  type CrmTeamWarningGroups,
  type CrmTeamWarningKind,
} from "@/server/crm/team";

const GROUPS: {
  kind: CrmTeamWarningKind;
  title: string;
  description: string;
}[] = [
  {
    kind: "OVERDUE",
    title: "逾期",
    description: "需要优先处理的已逾期跟进",
  },
  {
    kind: "TODAY",
    title: "今日",
    description: "今天到期、尚未完成的跟进",
  },
  {
    kind: "UPCOMING",
    title: "接下来",
    description: "未来两天即将到期的跟进",
  },
];

export function TeamFollowUpWatchlist({
  warnings,
  warningGroups,
}: {
  warnings: CrmTeamWarning[];
  warningGroups: CrmTeamWarningGroups;
}) {
  const totalWarnings = Object.values(warningGroups).reduce(
    (total, group) => total + group.total,
    0,
  );
  return (
    <section aria-labelledby="team-follow-up-heading" className="space-y-3">
      <div className="flex items-center gap-2">
        <BellRing
          aria-hidden="true"
          className="text-[var(--amber)]"
          size={17}
        />
        <div>
          <h2
            id="team-follow-up-heading"
            className="text-sm font-semibold text-foreground"
          >
            跟进预警
          </h2>
          <p className="mt-0.5 text-xs text-[var(--t-muted)]">
            按逾期、今日、接下来依次排列。
          </p>
        </div>
      </div>

      {totalWarnings === 0 ? (
        <div className="rounded-[14px] border border-dashed border-[var(--bd-default)] bg-card px-4 py-10 text-center text-sm text-[var(--t-muted)]">
          当前筛选下没有待处理预警
        </div>
      ) : (
        GROUPS.map((group) => {
          const stats = warningGroups[group.kind];
          const items = warnings.filter((item) => item.kind === group.kind);
          if (stats.total === 0) return null;
          return (
            <section
              key={group.kind}
              aria-label={`${group.title}预警`}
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
              {stats.truncated ? (
                <p
                  role="status"
                  className="border-b border-[var(--bd-hair)] bg-[var(--amber-bg)] px-4 py-2 text-xs text-[var(--amber)]"
                >
                  每位员工最多显示前{" "}
                  {CRM_TEAM_WARNING_PER_OWNER_STAGE_LIMIT} 条；当前已显示{" "}
                  {stats.returned} 条。
                </p>
              ) : null}
              <div className="divide-y divide-[var(--bd-hair)]">
                {items.map((item) => (
                  <article key={item.id} className="p-4">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <Link
                          href={`/crm/leads/${item.leadId}`}
                          className="font-medium text-foreground underline-offset-4 hover:text-[var(--teal)]"
                        >
                          {item.clientName}
                        </Link>
                        <p className="mt-1 text-xs text-[var(--t-secondary)]">
                          <span>{item.ownerName}</span>
                          <span aria-hidden="true"> · </span>
                          <span>
                            {item.intentLevel
                              ? `${item.intentLevel} 级意向`
                              : "未评级"}
                          </span>
                          <span aria-hidden="true"> · </span>
                          <span>
                            {FOLLOW_UP_TYPE_LABELS[item.followUpType] ??
                              item.followUpType}
                          </span>
                        </p>
                        <p className="mt-1 text-xs text-[var(--t-muted)]">
                          {item.followUpTitle}
                          <span aria-hidden="true"> · </span>
                          截止 {formatCrmDateTime(item.dueAt)}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled
                        title="催办功能将在后续任务接入"
                        className="min-h-11 shrink-0 rounded-[9px] border border-[var(--bd-default)] px-3 text-xs font-medium text-[var(--t-faint)]"
                      >
                        催办
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          );
        })
      )}
    </section>
  );
}
