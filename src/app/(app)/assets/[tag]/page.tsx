import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClipboardCheck, History, Package, QrCode } from "lucide-react";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { PageHeader, Panel, Tag } from "@/components/patterns/moan";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth/session";
import { EQUIPMENT_CATEGORIES, EQUIPMENT_STATES, EVENT_LABELS, HANDOVER_LABELS, equipmentHref, equipmentToday } from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { formatDate, formatDateTime } from "@/lib/utils";
import { makeEquipmentLabel } from "@/server/equipment/label";
import { getEquipment } from "@/server/equipment/queries";
import { DecideHandoverForm, EquipmentCheckForm, RequestHandoverForm } from "./equipment-forms";

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="min-w-0 space-y-1">
    <dt className="text-sm text-muted-foreground">{label}</dt>
    <dd className="break-words text-sm font-medium">{children}</dd>
  </div>;
}

function Accessories({ items }: { items: string[] }) {
  return items.length ? <ul className="list-disc space-y-1 pl-5 text-sm">
    {items.map((item, index) => <li key={index} className="break-words">{item}</li>)}
  </ul> : <p className="text-sm text-muted-foreground">无配件记录</p>;
}

export default async function EquipmentDetailPage({
  params, searchParams,
}: {
  params: Promise<{ tag: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { user } = await requireSession("personal");
  const [{ tag }, search] = await Promise.all([params, searchParams]);
  const pageIndex = typeof search.history === "string" ? Number(search.history) : 1;
  const historyPage = Number.isInteger(pageIndex) && pageIndex >= 1 && pageIndex <= 1_000_000 ? pageIndex : 1;
  const asset = await getEquipment(prisma, user.id, tag, historyPage);
  if (!asset) notFound();

  const { actor, pending } = asset;
  const holderSelf = asset.holderId === actor.id;
  const issue = !pending && actor.manager && asset.state === "IN_STOCK" && !asset.issueNote;
  const returnDevice = !pending && asset.state === "IN_USE" && (holderSelf || asset.needsRecovery);
  const transfer = !pending && asset.state === "IN_USE" && holderSelf && !asset.issueNote;
  const missing = asset.state === "MISSING";
  const canCheck = actor.manager || (holderSelf && !missing);
  const canDecide = pending && (pending.kind === "RETURN" ? actor.manager : pending.toUser?.id === actor.id);
  const canCancel = pending && (actor.manager || pending.initiatedById === actor.id);
  const state = EQUIPMENT_STATES[asset.state];
  const today = equipmentToday();
  const overdue = asset.dueOn && asset.dueOn < today;
  const href = equipmentHref(asset.tag);
  const label = actor.manager ? await makeEquipmentLabel(asset.tag) : null;

  return <div className="mx-auto w-full max-w-5xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title={<span className="break-words">{asset.name}</span>} sub={<span className="mono">{asset.tag}</span>}
      back={{ href: "/assets", label: actor.manager ? "资产管理" : "我的设备" }} />
    <Panel title="当前保管" icon={Package} extra={<Tag tone={state.tone}>{state.label}</Tag>}>
      <dl className="grid grid-cols-2 gap-4">
        <Fact label={missing ? "最后确认的保管人" : "当前保管人"}>{asset.holder?.name ?? "行政库位（未领用）"}</Fact>
        <Fact label="归还库位">{asset.location}</Fact>
        <Fact label="设备类别">{EQUIPMENT_CATEGORIES[asset.category]}</Fact>
        <Fact label="设备型号">{asset.model || "未登记"}</Fact>
        {actor.manager && <Fact label="序列号">{asset.serial || "未登记"}</Fact>}
        <Fact label="预计归还">{asset.dueOn ? <>{formatDate(asset.dueOn)} {overdue && <Tag tone="red">逾期未还</Tag>}</> : "未约定"}</Fact>
        <Fact label="最近核对">{asset.lastCheckedAt ? formatDateTime(asset.lastCheckedAt) : "尚未核对"}</Fact>
      </dl>
      {asset.needsRecovery && <p className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm">
        保管人账号不可用。核对实物后，可由资产管理员发起停用接管并验收入库。
      </p>}
      {asset.issueNote && <div className="mt-4 rounded-md border border-destructive/40 px-3 py-2 text-sm">
        <p className="font-medium">待核实情况</p>
        <p className="mt-1 whitespace-pre-wrap break-words">{asset.issueNote}</p>
      </div>}
      <div className="mt-5 space-y-2 border-t border-border pt-4">
        <h2 className="text-sm font-medium">应随设备一起交接的配件</h2>
        <Accessories items={asset.accessories} />
      </div>
    </Panel>

    {pending ? <Panel title={`${HANDOVER_LABELS[pending.kind]}待${pending.kind === "RETURN" ? "验收" : "签收"}`} icon={ClipboardCheck}>
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-4">
          <Fact label="从">{pending.fromUser?.name ?? "行政库位"}</Fact>
          <Fact label="待谁处理">{pending.kind === "RETURN" ? "资产管理员" :
            <>{pending.toUser?.name ?? "原接收人"}{pending.toUser?.active === false && "（账号已停用）"}</>}</Fact>
          <Fact label="发起时间">{formatDateTime(pending.createdAt)}</Fact>
          {pending.dueOn && <Fact label="拟定归还日期">{formatDate(pending.dueOn)}</Fact>}
        </dl>
        <p className="text-sm text-muted-foreground">实物核对并确认之前，原保管关系不变。</p>
        {(canDecide || canCancel) && <DecideHandoverForm key={pending.id} handoverId={pending.id}
          canDecide={Boolean(canDecide)} canCancel={Boolean(canCancel)} isReturn={pending.kind === "RETURN"} />}
      </div>
    </Panel> : (issue || transfer || returnDevice) && <Panel title="发起设备交接" icon={ClipboardCheck}>
      <RequestHandoverForm key={asset.version} assetId={asset.id} version={asset.version}
        issue={issue} transfer={transfer} returnDevice={returnDevice} recovery={asset.needsRecovery}
        recipients={asset.recipients.map(({ id, name }) => ({ id, name }))} today={formatDate(today)} />
    </Panel>}

    <div className={actor.manager ? "grid gap-5 lg:grid-cols-[minmax(0,1fr)_16rem]" : "space-y-5"}>
      {canCheck && <Panel title={actor.manager ? "实物盘点" : "设备异常报告"} icon={ClipboardCheck}>
        <EquipmentCheckForm key={asset.version} assetId={asset.id} version={asset.version} manager={actor.manager}
          missing={missing} hasPending={Boolean(pending)} />
      </Panel>}
      {actor.manager && <Panel title="设备二维码" icon={QrCode}>
        {label ? <div className="space-y-3">
          <Image src={label.image} alt={`${asset.tag} 的设备二维码`} width={144} height={144}
            className="rounded border border-border" unoptimized />
          <p className="text-sm text-muted-foreground">{label.localOnly
            ? "本机试用码，其他设备无法打开；请勿用于正式贴纸。"
            : "扫码后仍需登录并验证资产权限。批量贴码前，请先用员工手机验证地址。"}</p>
          <Button asChild variant="outline" className="min-h-11">
            <Link href={`${href}/label`} prefetch={false}>打开打印标签</Link>
          </Button>
        </div> : <p className="text-sm text-muted-foreground">未配置有效的 LMP 站点地址，暂不能生成二维码。</p>}
      </Panel>}
    </div>
    <Panel title="交接与盘点流水" icon={History}>
      <p className="mb-3 text-sm text-muted-foreground">记录实际确认的保管关系和核对结果，用于查找和复核。</p>
      {asset.events.length ? <ol className="divide-y divide-border">
        {asset.events.map(event => <li key={event.id} className="space-y-1 py-3 text-sm">
          <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
            <p className="font-medium">{event.handover ? `${HANDOVER_LABELS[event.handover.kind]} · ` : ""}{EVENT_LABELS[event.kind]}</p>
            <time dateTime={event.createdAt.toISOString()} className="text-muted-foreground">{formatDateTime(event.createdAt)}</time>
          </div>
          <p className="break-words text-muted-foreground">操作人：{event.actor?.name ?? "系统"}</p>
          {event.handover && <p className="break-words text-muted-foreground">
            {event.handover.fromUser?.name ?? "行政库位"} → {event.handover.toUser?.name ?? "行政库位"}
          </p>}
          {event.note && <p className="whitespace-pre-wrap break-words">说明：{event.note}</p>}
        </li>)}
      </ol> : <p className="text-sm text-muted-foreground">本页暂无可见记录。</p>}
      {(historyPage > 1 || asset.moreEvents) && <nav aria-label="设备流水翻页" className="mt-3 flex flex-wrap items-center gap-3 text-sm">
        {historyPage > 1 && <Button asChild variant="outline"><Link href={`${href}?history=${historyPage - 1}`}>上一页</Link></Button>}
        <span>第 {historyPage} 页</span>
        {asset.moreEvents && <Button asChild variant="outline"><Link href={`${href}?history=${historyPage + 1}`}>下一页</Link></Button>}
      </nav>}
    </Panel>
  </div>;
}
