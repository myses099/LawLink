import Link from "next/link";
import { CircleAlert } from "lucide-react";
import { formatCrmDateTime } from "@/lib/crm/display";
import type {
  CrmTeamExceptionReason,
  CrmTeamExceptions,
} from "@/server/crm/team";

const REASON_LABELS: Record<CrmTeamExceptionReason, string> = {
  ASSIGNEE_INACTIVE: "接收人账号已停用",
  MISSING_CRM_READ_WRITE: "接收人缺少 CRM 读写权限",
  OWNER_MISMATCH: "接收人与机会负责人不一致",
};

export function TeamExceptions({
  exceptions,
}: {
  exceptions: CrmTeamExceptions;
}) {
  return (
    <section
      id="crm-team-exceptions"
      aria-labelledby="crm-team-exceptions-heading"
      className="scroll-mt-24 space-y-3"
    >
      <div className="flex items-center gap-2">
        <CircleAlert
          aria-hidden="true"
          className="text-[var(--red)]"
          size={17}
        />
        <div>
          <h2
            id="crm-team-exceptions-heading"
            className="text-sm font-semibold text-foreground"
          >
            异常跟进
          </h2>
          <p className="mt-0.5 text-xs text-[var(--t-muted)]">
            这些待办无法可靠通知或由当前接收人完成，请及时重新指派。
          </p>
        </div>
      </div>

      {exceptions.truncated ? (
        <p
          role="status"
          className="rounded-[12px] border border-[var(--red)]/20 bg-red-50 px-4 py-2 text-xs text-[var(--red)]"
        >
          {exceptions.total === 0
            ? "异常扫描达到上限，当前未发现异常；仍有待办尚未扫描。"
            : `异常扫描结果已截断；当前显示 ${exceptions.returned} 条，总数至少 ${exceptions.total}。`}
        </p>
      ) : null}

      {exceptions.items.length === 0 ? (
        <div className="rounded-[14px] border border-dashed border-[var(--bd-default)] bg-card px-4 py-8 text-center text-sm text-[var(--t-muted)]">
          当前没有无法接收提醒的异常任务
        </div>
      ) : (
        <div className="overflow-hidden rounded-[14px] border border-[var(--bd-default)] bg-card">
          <div className="divide-y divide-[var(--bd-hair)]">
            {exceptions.items.map((item) => (
              <article
                key={`${item.reason}:${item.leadId}:${item.dueAt}`}
                className="p-4"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    {item.clientName ? (
                      <Link
                        href={`/crm/leads/${item.leadId}`}
                        className="font-medium text-foreground underline-offset-4 hover:text-[var(--teal)]"
                      >
                        {item.clientName}
                      </Link>
                    ) : (
                      <span className="font-medium text-foreground">
                        客户名不可见
                      </span>
                    )}
                    <p className="mt-1 text-xs text-[var(--t-secondary)]">
                      接收人 {item.assigneeName}
                      <span aria-hidden="true"> · </span>
                      负责人 {item.ownerName ?? "公海未分配"}
                    </p>
                  </div>
                  <div className="text-xs text-[var(--t-muted)] sm:text-right">
                    <p>{REASON_LABELS[item.reason]}</p>
                    <p className="mt-1">
                      截止 {formatCrmDateTime(item.dueAt)}
                    </p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
