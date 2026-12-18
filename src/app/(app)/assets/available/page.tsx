import Link from "next/link";
import { ArrowUpRight, Boxes, Building2, Search } from "lucide-react";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { EmptyState, PageHeader, Panel, Tag } from "@/components/patterns/moan";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireSession } from "@/lib/auth/session";
import { equipmentStateBadge } from "@/lib/equipment/display";
import { equipmentHref } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { listAvailableEquipment, listFixedEquipment } from "@/server/equipment/queries";

export default async function AvailableEquipmentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { user } = await requireSession("personal");
  const raw = await searchParams;
  const query = typeof raw.q === "string" ? raw.q.trim().slice(0, 100) : "";
  const [available, fixed] = await Promise.all([
    listAvailableEquipment(prisma, user.id, query),
    listFixedEquipment(prisma, user.id),
  ]);
  return <div className="mx-auto w-full max-w-6xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title="可借用与公共设备" back={{ href: "/assets", label: available.actor.manager ? "资产管理" : "我的设备" }}
      sub="临时设备由员工申请、行政审批并签收；公共设备按位置和责任管理员管理。" />
    <Panel title="可借用设备" icon={Boxes} count={available.items.length}>
      <form action="/assets/available" className="mb-4 flex max-w-xl flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1">
          <label htmlFor="available-q" className="mb-1 block text-sm font-medium">查找可借用设备</label>
          <Input id="available-q" name="q" type="search" defaultValue={query} maxLength={100}
            placeholder="资产编号、名称或类别" className="h-11" />
        </div>
        <Button type="submit" variant="outline" className="h-11"><Search aria-hidden />搜索</Button>
      </form>
      {available.items.length ? <ul className="divide-y divide-border">
        {available.items.map(item => <li key={item.id}
          className="flex min-h-16 flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{item.name}</span>
              <span className="mono text-xs text-muted-foreground">{item.tag}</span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              {item.category.groupName} · {item.category.name}
              {item.model ? ` · ${item.model}` : ""} · 位置：{item.location}
            </p>
          </div>
          <Button asChild variant="outline" className="min-h-11">
            <Link href={equipmentHref(item.tag)}>查看并申请<ArrowUpRight aria-hidden /></Link>
          </Button>
        </li>)}
      </ul> : <EmptyState icon={Boxes} title="当前没有可借用设备"
        description={query ? "可检查关键词，或清空关键词查看全部。" : "设备入库并经管理员确认后，会在员工提交的临时借用目录中出现。"} />}
    </Panel>
    <Panel title="固定在用设备" icon={Building2} count={fixed.items.length}>
      {fixed.items.length ? <ul className="divide-y divide-border">
        {fixed.items.map(item => {
          const state = equipmentStateBadge(item.state, "FIXED");
          return <li key={item.id} className="flex min-h-16 flex-wrap items-center justify-between gap-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.name}</span>
                <span className="mono text-xs text-muted-foreground">{item.tag}</span>
                <Tag tone={state.tone}>{state.label}</Tag>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {item.category.name} · 位置：{item.location}
                {item.department ? ` · ${item.department}` : ""}
                {item.responsibleUser ? ` · 责任管理员：${item.responsibleUser.name}` : ""}
              </p>
            </div>
            <Button asChild variant="ghost" className="min-h-11">
              <Link href={equipmentHref(item.tag)}>查看详情</Link>
            </Button>
          </li>;
        })}
      </ul> : <EmptyState icon={Building2} title="暂无公共设备"
        description="咖啡机、热水器、冰箱、打印机等固定在用的设备会显示在这里。" />}
    </Panel>
  </div>;
}
