import { PhoneCall } from "lucide-react";
import { redirect } from "next/navigation";
import { AdminPageHeader } from "@/components/layout/admin-page-header";
import { getSession } from "@/lib/auth/session";
import { isSystemAdmin } from "@/lib/auth/system-role";
import { readPublicAiOutboundSettings } from "@/lib/crm/ai-outbound/settings";
import { prisma } from "@/lib/prisma";
import { AiOutboundSettingsForm } from "./_components/ai-outbound-settings-form";

export default async function AiOutboundPage() {
  const session = await getSession();
  if (!session?.user) redirect("/login");
  if (!isSystemAdmin(session.user)) redirect("/admin");

  const [settings, statusGroups, lastSync, lastRecords] =
    await Promise.all([
      readPublicAiOutboundSettings(),
      prisma.aiOutboundLeadRecord.groupBy({
        by: ["status"],
        _count: { _all: true },
      }),
      prisma.auditLog.findFirst({
        where: {
          action: {
            in: [
              "CRM_AI_OUTBOUND_SYNC",
              "CRM_AI_OUTBOUND_SYNC_FAILED_CRON",
            ],
          },
        },
        orderBy: { createdAt: "desc" },
        select: {
          action: true,
          createdAt: true,
          detail: true,
        },
      }),
      prisma.aiOutboundLeadRecord.findMany({
        where: { status: "IMPORTED" },
        orderBy: { importedAt: "desc" },
        take: 10,
        select: {
          id: true,
          externalTaskName: true,
          phoneLast4: true,
          intentLevel: true,
          summary: true,
          importedAt: true,
          salesLeadId: true,
        },
      }),
    ]);

  const counts = Object.fromEntries(
    statusGroups.map((row) => [row.status, row._count._all]),
  ) as Partial<
    Record<"PENDING" | "IMPORTED" | "SKIPPED" | "FAILED", number>
  >;

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <AdminPageHeader
        title="AI 外呼接入"
        sub="按任务读取外呼平台的 A/B 级意向客户，幂等同步到客户公海；只读凭据加密保存。"
      />

      <section className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div className="rounded-[10px] border border-[var(--bd-default)] bg-card p-3">
          已导入
          <div className="mt-1 text-xl font-semibold text-[var(--green)]">
            {counts.IMPORTED ?? 0}
          </div>
        </div>
        <div className="rounded-[10px] border border-[var(--bd-default)] bg-card p-3">
          跳过
          <div className="mt-1 text-xl font-semibold text-[var(--amber)]">
            {counts.SKIPPED ?? 0}
          </div>
        </div>
        <div className="rounded-[10px] border border-[var(--bd-default)] bg-card p-3">
          失败
          <div className="mt-1 text-xl font-semibold text-[var(--red)]">
            {counts.FAILED ?? 0}
          </div>
        </div>
        <div className="rounded-[10px] border border-[var(--bd-default)] bg-card p-3">
          待处理
          <div className="mt-1 text-xl font-semibold">
            {counts.PENDING ?? 0}
          </div>
        </div>
      </section>

      <AiOutboundSettingsForm initial={settings} />

      <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
        <div className="flex items-center gap-2">
          <PhoneCall className="size-4 text-[var(--teal)]" />
          <h2 className="text-sm font-semibold">最近同步记录</h2>
        </div>
        <p className="mt-1 text-xs text-[var(--t-muted)]">
          {lastSync
            ? `最近任务：${lastSync.createdAt.toLocaleString("zh-CN", {
                hour12: false,
                timeZone: "Asia/Shanghai",
              })}${lastSync.action.includes("FAILED") ? "，执行失败" : "，执行成功"}`
            : "尚未执行自动或手工同步。"}
        </p>
        {lastRecords.length === 0 ? (
          <p className="mt-4 text-sm text-[var(--t-muted)]">
            还没有来自 AI 外呼的公海线索。
          </p>
        ) : (
          <div className="mt-3 divide-y divide-[var(--bd-subtle)]">
            {lastRecords.map((record) => (
              <div
                key={record.id}
                className="grid gap-1 py-2.5 text-xs sm:grid-cols-[180px_90px_60px_1fr]"
              >
                <span className="truncate">
                  {record.externalTaskName}
                </span>
                <span className="font-mono text-[var(--t-muted)]">
                  •••• {record.phoneLast4}
                </span>
                <span>{record.intentLevel}级</span>
                <span className="line-clamp-1 text-[var(--t-muted)]">
                  {record.summary ?? "无 AI 摘要"}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
