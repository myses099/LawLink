import Link from "next/link";
import { ClipboardCheck } from "lucide-react";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { EmptyState, PageHeader, Panel, Tag } from "@/components/patterns/moan";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth/session";
import { EQUIPMENT_REQUEST_STATES, equipmentHref, type EquipmentRequestState } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { formatDate, formatDateTime } from "@/lib/utils";
import { listEquipmentRequests } from "@/server/equipment/queries";
import { CancelRequestForm, DecideRequestForm } from "./_components/request-actions";

const tone: Record<EquipmentRequestState, "amber" | "blue" | "teal" | "red" | "slate"> = {
  PENDING: "amber", APPROVED: "blue", COMPLETED: "teal", REJECTED: "red", CANCELLED: "slate",
};

export default async function EquipmentRequestsPage() {
  const { user } = await requireSession("personal");
  const { actor, items } = await listEquipmentRequests(prisma, user.id);
  return <div className="mx-auto w-full max-w-5xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title={actor.manager ? "借用审批" : "我的借用申请"}
      back={{ href: "/assets", label: actor.manager ? "资产管理" : "我的设备" }}
      sub={actor.manager ? "批准后仍需申请人本人核对签收；不批准须填写原因。" : "查看借用审批进度；待审批申请可取消，已批准申请需到设备页签收。"} />
    <Panel title={actor.manager ? "全部借用申请" : "借用申请记录"} icon={ClipboardCheck} count={items.length}>
      {items.length ? <ul className="divide-y divide-border">
        {items.map(item => <li key={item.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.asset.name}</span>
                <span className="mono text-xs text-muted-foreground">{item.asset.tag}</span>
                <Tag tone={tone[item.state]}>{EQUIPMENT_REQUEST_STATES[item.state]}</Tag>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {item.asset.category.name} · 申请人：{item.requester.name} · 用途：{item.purpose}
              </p>
            </div>
            {item.state === "APPROVED" && item.handover?.state === "PENDING" && (actor.manager || item.requesterId === actor.id)
              ? <Button asChild variant="outline" className="min-h-11">
                <Link href={equipmentHref(item.asset.tag)}>查看并签收</Link>
              </Button> : null}
          </div>
          <dl className="grid gap-2 text-sm text-muted-foreground sm:grid-cols-3">
            <div><dt className="inline">申请时间：</dt><dd className="inline">{formatDateTime(item.createdAt)}</dd></div>
            <div><dt className="inline">归还日期：</dt><dd className="inline">{formatDate(item.dueOn)}</dd></div>
            <div><dt className="inline">审批人：</dt><dd className="inline">{item.decidedBy?.name ?? "未处理"}</dd></div>
          </dl>
          {item.decisionNote && <p className="text-sm">审批说明：{item.decisionNote}</p>}
          {actor.manager && item.state === "PENDING" && <DecideRequestForm requestId={item.id} />}
          {!actor.manager && item.state === "PENDING" && item.requesterId === actor.id
            && <CancelRequestForm requestId={item.id} />}
        </li>)}
      </ul> : <EmptyState icon={ClipboardCheck} title={actor.manager ? "暂无借用申请" : "暂无借用申请记录"}
        description="员工可在「可借用与公共设备」中选择临时借用设备并提交用途和归还日期。" />}
    </Panel>
  </div>;
}
