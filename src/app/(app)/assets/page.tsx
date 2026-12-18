import Link from "next/link";
import { ArrowUpRight, Boxes, Search } from "lucide-react";
import { EmptyState, PageHeader, Panel, Tag } from "@/components/patterns/moan";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireSession } from "@/lib/auth/session";
import { equipmentStateBadge } from "@/lib/equipment/display";
import {
  EQUIPMENT_CUSTODY_MODES, EQUIPMENT_VIEWS, equipmentHref, equipmentListInput, HANDOVER_LABELS,
  type EquipmentView,
} from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { listEquipment } from "@/server/equipment/queries";

function listHref(view: EquipmentView, query: string, page = 1) {
  const params = new URLSearchParams();
  if (view !== "all") params.set("view", view);
  if (query) params.set("q", query);
  if (page > 1) params.set("page", String(page));
  return params.size ? `/assets?${params}` : "/assets";
}

export default async function EquipmentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { user } = await requireSession("personal");
  const raw = await searchParams;
  const requested = equipmentListInput.safeParse({
    view: raw.view, query: typeof raw.q === "string" ? raw.q.trim().slice(0, 100) : "",
    page: typeof raw.page === "string" ? Number(raw.page) : 1,
  });
  const { actor, items, total, view, page, pageSize, today, query } = await listEquipment(prisma, user.id, requested.success ? requested.data : {});
  const views: EquipmentView[] = actor.manager
    ? ["all", "pending", "exceptions", "overdue", "loss", "offboarding"]
    : ["all", "pending"];
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <TopbarLinkAction label="登记设备" href={actor.manager ? "/assets/new" : null} />
      <PageHeader title={actor.manager ? "资产管理" : "我的设备"} sub={
        actor.manager ? "管理办公设备台账、借用审批、归还验收和丢失处理。" : "查看你保管的设备，申请借用并办理归还。"
      } />
      {raw.result === "returned" && <p role="status" className="rounded-md border border-border bg-card px-3 py-2 text-sm">
        已退回交接，原保管关系不变。
      </p>}
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline"><Link href="/assets/available">可借用与公共设备</Link></Button>
        <Button asChild variant="outline"><Link href="/assets/requests">{actor.manager ? "借用审批" : "我的借用申请"}</Link></Button>
        {actor.manager && <Button asChild variant="outline"><Link href="/assets/categories">设备类别</Link></Button>}
      </div>
      <Panel title={actor.manager ? "设备台账" : "设备清单"} icon={Boxes} count={total}>
        <div className="space-y-4">
          <nav aria-label="设备筛选" className="flex flex-wrap gap-2">
            {views.map(key => (
              <Button key={key} asChild variant={view === key ? "secondary" : "outline"} className="min-h-11 sm:min-h-9">
                <Link href={listHref(key, query)} aria-current={view === key ? "page" : undefined}>
                  {key === "all" && !actor.manager ? "我的设备" : EQUIPMENT_VIEWS[key]}
                </Link>
              </Button>
            ))}
          </nav>
          <form action="/assets" className="flex max-w-xl flex-wrap items-end gap-2">
            <input type="hidden" name="view" value={view} />
            <div className="min-w-48 flex-1">
              <label htmlFor="equipment-q" className="mb-1 block text-sm font-medium">查找设备</label>
              <Input id="equipment-q" name="q" type="search" defaultValue={query} maxLength={100}
                placeholder={actor.manager ? "资产编号、设备名、类别或保管人" : "资产编号或设备名称"} className="h-11" />
            </div>
            <Button type="submit" variant="outline" className="h-11"><Search aria-hidden />搜索</Button>
          </form>
          {items.length ? (
            <ul className="divide-y divide-border">
              {items.map(item => {
                const state = equipmentStateBadge(item.state, item.custodyMode);
                const late = item.dueOn && item.dueOn < today;
                const place = item.custodyMode === "FIXED"
                  ? `位置：${item.location}${item.responsibleUser ? ` · 责任管理员：${item.responsibleUser.name}` : ""}${item.department ? ` · ${item.department}` : ""}`
                  : item.holder ? `保管：${item.holder.name}` : `位置：${item.location}`;
                return (
                  <li key={item.id}>
                    <Link href={equipmentHref(item.tag)} className="flex min-h-16 flex-wrap items-center justify-between gap-x-5 gap-y-2 rounded-md px-2 py-3 hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="break-all font-medium">{item.name}</span>
                          <span className="mono text-xs text-muted-foreground">{item.tag}</span>
                        </div>
                        <div className="mt-1 break-words text-sm text-muted-foreground">
                          {item.category.groupName} · {item.category.name} · {place}
                        </div>
                      </div>
                      <div className="flex max-w-full flex-wrap items-center gap-2">
                        <Tag tone="slate">{EQUIPMENT_CUSTODY_MODES[item.custodyMode]}</Tag>
                        <Tag tone={state.tone}>{state.label}</Tag>
                        {item.pending && <Tag tone="amber">{HANDOVER_LABELS[item.pending.kind]}待确认</Tag>}
                        {item.openLossCase && <Tag tone="red">丢失处理中</Tag>}
                        {item.issueNote && item.state !== "MISSING" && <Tag tone="red">有差异</Tag>}
                        {late && <Tag tone="red">逾期未还</Tag>}
                        {item.holder?.active === false && <Tag tone="slate">保管账号已停用</Tag>}
                        <ArrowUpRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : <EmptyState icon={Boxes} title="没有匹配的设备" description={query ? "可检查资产编号或清空关键词。" :
            actor.manager ? "本视图暂无设备，可切换筛选或登记设备。" : "领用或申请借用后可在这里查看设备。"} />}
          {(page > 1 || page * pageSize < total) && (
            <nav aria-label="设备列表翻页" className="flex flex-wrap items-center gap-3 text-sm">
              {page > 1 && <Button asChild variant="outline"><Link href={listHref(view, query, page - 1)}>上一页</Link></Button>}
              <span>第 {page} 页</span>
              {page * pageSize < total && <Button asChild variant="outline"><Link href={listHref(view, query, page + 1)}>下一页</Link></Button>}
            </nav>
          )}
        </div>
      </Panel>
    </div>
  );
}
