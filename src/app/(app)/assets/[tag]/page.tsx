import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClipboardCheck, History, Package, QrCode } from "lucide-react";
import { TopbarLinkAction } from "@/components/layout/topbar-link-action";
import { PageHeader, Panel, Tag } from "@/components/patterns/moan";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth/session";
import {
  equipmentStateBadge, formatEquipmentMoney, formatEquipmentPercentFromBps,
} from "@/lib/equipment/display";
import {
  EQUIPMENT_CUSTODY_MODES, EQUIPMENT_LOSS_RESOLUTIONS, EQUIPMENT_LOSS_TYPES,
  EQUIPMENT_REQUEST_STATES, EVENT_LABELS, HANDOVER_LABELS, equipmentHref,
  equipmentReferenceValueCents, equipmentToday,
} from "@/lib/equipment/workflow";
import { prisma } from "@/lib/prisma";
import { formatDate, formatDateTime } from "@/lib/utils";
import { unavailableEquipmentAccount } from "@/server/equipment/access";
import { makeEquipmentLabel } from "@/server/equipment/label";
import { getEquipment } from "@/server/equipment/queries";
import { EditEquipmentForm } from "./edit-equipment-form";
import {
  DecideHandoverForm, EquipmentCheckForm, LossResolutionForm, RequestHandoverForm,
} from "./equipment-forms";
import { RequestLoanForm } from "./request-loan-form";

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
  const canSeeCosts = "purchasePriceCents" in asset;
  const [categoryRows, users] = actor.manager ? await Promise.all([
    prisma.equipmentCategoryOption.findMany({
      orderBy: [{ active: "desc" }, { sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, groupName: true, name: true, defaultCustodyMode: true, active: true },
    }),
    prisma.user.findMany({
      where: { active: true, NOT: unavailableEquipmentAccount },
      select: { id: true, name: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
  ]) : [[], []];
  const categories = categoryRows
    .filter(category => category.active || category.id === asset.categoryId)
    .map(category => ({
      id: category.id, groupName: category.groupName, name: category.name,
      defaultCustodyMode: category.defaultCustodyMode,
    }));
  const latestClosedLoss = asset.lossHistory[0] ?? null;

  const fixed = asset.custodyMode === "FIXED";
  const holderSelf = asset.holderId === actor.id;
  const hasActiveRequest = asset.requests.length > 0;
  const issue = !pending && actor.manager && !fixed && asset.state === "IN_STOCK" &&
    !asset.issueNote && !hasActiveRequest;
  const returnDevice = !pending && !fixed && asset.state === "IN_USE" && (holderSelf || asset.needsRecovery);
  const transfer = !pending && !fixed && asset.state === "IN_USE" && holderSelf && !asset.issueNote;
  const canBorrow = !pending && !actor.manager && !fixed && asset.custodyMode === "LOAN" &&
    asset.state === "IN_STOCK" && !asset.issueNote && !asset.activeRequest;
  const missing = asset.state === "MISSING";
  const canCheck = actor.manager || (holderSelf && !missing);
  const canDecide = pending && (pending.kind === "RETURN" ? actor.manager : pending.toUser?.id === actor.id);
  const canCancel = pending && (actor.manager || pending.initiatedById === actor.id);
  const state = equipmentStateBadge(asset.state, asset.custodyMode);
  const today = equipmentToday();
  const overdue = asset.dueOn && asset.dueOn < today;
  const href = equipmentHref(asset.tag);
  const label = actor.manager ? await makeEquipmentLabel(asset.tag) : null;
  const referenceValue = canSeeCosts
    ? equipmentReferenceValueCents({
      purchasePriceCents: asset.purchasePriceCents,
      purchaseDate: asset.purchaseDate,
      usefulLifeMonths: asset.usefulLifeMonths,
      residualRateBps: asset.residualRateBps,
      asOf: new Date(),
    })
    : null;

  return <div className="mx-auto w-full max-w-5xl space-y-5">
    <TopbarLinkAction label="" href={null} />
    <PageHeader title={<span className="break-words">{asset.name}</span>} sub={<span className="mono">{asset.tag}</span>}
      back={{ href: "/assets", label: actor.manager ? "资产管理" : "我的设备" }} />
    <Panel title={fixed ? "固定设备管理" : "当前保管"} icon={Package} extra={<Tag tone={state.tone}>{state.label}</Tag>}>
      <dl className="grid grid-cols-2 gap-4">
        {fixed ? <>
          <Fact label="责任管理员">{asset.responsibleUser?.name ?? "未指定"}</Fact>
          <Fact label="责任部门">{asset.department || "未登记"}</Fact>
          <Fact label="存放位置">{asset.location}</Fact>
        </> : <>
          <Fact label={missing ? "最后确认的保管人" : "当前保管人"}>{asset.holder?.name ?? "行政库位（未领用）"}</Fact>
          <Fact label="归还库位">{asset.location}</Fact>
          <Fact label="预计归还">{asset.dueOn ? <>{formatDate(asset.dueOn)} {overdue && <Tag tone="red">逾期未还</Tag>}</> : "未约定"}</Fact>
        </>}
        <Fact label="设备类别">{asset.category.groupName} · {asset.category.name}</Fact>
        <Fact label="保管方式">{EQUIPMENT_CUSTODY_MODES[asset.custodyMode]}</Fact>
        <Fact label="设备型号">{asset.model || "未登记"}</Fact>
        {canSeeCosts && <Fact label="序列号">{asset.serial || "未登记"}</Fact>}
        <Fact label="最近核对">{asset.lastCheckedAt ? formatDateTime(asset.lastCheckedAt) : "尚未核对"}</Fact>
      </dl>
      {asset.needsRecovery && <p className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm">
        保管人账号不可用。核对实物后，可由资产管理员发起停用接管并验收入库。
      </p>}
      {asset.issueNote && <div className="mt-4 rounded-md border border-destructive/40 px-3 py-2 text-sm">
        <p className="font-medium">待核实情况</p>
        <p className="mt-1 whitespace-pre-wrap break-words">{asset.issueNote}</p>
      </div>}
      {fixed && <p className="mt-4 text-sm text-muted-foreground">
        公共设备不办理个人领用。需要临时搬出时，由资产管理员将保管方式调整为「临时借用」。
      </p>}
      <div className="mt-5 space-y-2 border-t border-border pt-4">
        <h2 className="text-sm font-medium">应随设备一起交接的配件</h2>
        <Accessories items={asset.accessories} />
      </div>
    </Panel>

    {canSeeCosts && <Panel title="采购与参考价值" icon={Package}>
      <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Fact label="购置日期">{asset.purchaseDate ? formatDate(asset.purchaseDate) : "未登记"}</Fact>
        <Fact label="购置金额（含税）">{formatEquipmentMoney(asset.purchasePriceCents)}</Fact>
        <Fact label="参考剩余价值">{referenceValue == null ? "信息不足" : formatEquipmentMoney(referenceValue)}</Fact>
        <Fact label="供应商">{asset.supplier || "未登记"}</Fact>
        <Fact label="采购单号或发票号">{asset.purchaseReference || "未登记"}</Fact>
        <Fact label="保修截止日期">{asset.warrantyExpiresOn ? formatDate(asset.warrantyExpiresOn) : "未登记"}</Fact>
        <Fact label="预计使用月数">{asset.usefulLifeMonths ? `${asset.usefulLifeMonths} 个月` : "未登记"}</Fact>
        <Fact label="预计残值率">{formatEquipmentPercentFromBps(asset.residualRateBps)}</Fact>
        <Fact label="费用归属部门">{asset.department || "未登记"}</Fact>
      </dl>
      <p className="mt-4 text-sm text-muted-foreground">
        参考剩余价值按购置价、使用年限和残值率直线估算，仅供丢失或异常处理评估，不替代财务账面净值。
      </p>
    </Panel>}

    {asset.openLossCase && <Panel title="丢失处理" icon={ClipboardCheck}
      extra={<Tag tone="red">待处理</Tag>}>
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-4">
          <Fact label="报失人">{asset.openLossCase.reporter.name}</Fact>
          <Fact label="报失时间">{formatDateTime(asset.openLossCase.createdAt)}</Fact>
          <Fact label="报失说明">{asset.openLossCase.description}</Fact>
          <Fact label="报失时原价">{formatEquipmentMoney(asset.openLossCase.snapshotPurchasePriceCents)}</Fact>
          <Fact label="报失时参考价值">{formatEquipmentMoney(asset.openLossCase.snapshotReferenceValueCents)}</Fact>
          <Fact label="报失时保修截止">{asset.openLossCase.snapshotWarrantyExpiresOn
            ? formatDate(asset.openLossCase.snapshotWarrantyExpiresOn) : "未登记"}</Fact>
        </dl>
        <p className="text-sm text-muted-foreground">
          丢失事件独立于设备状态保存。设备找回时通过「实物盘点」中的“设备已找回”自动以找回结案。
        </p>
        <LossResolutionForm caseId={asset.openLossCase.id} />
      </div>
    </Panel>}

    {!asset.openLossCase && latestClosedLoss && <Panel title="最近丢失处理记录" icon={ClipboardCheck}
      extra={<Tag tone="teal">已结案</Tag>}>
      <dl className="grid grid-cols-2 gap-4">
        <Fact label="丢失类型">{EQUIPMENT_LOSS_TYPES[latestClosedLoss.lossType]}</Fact>
        <Fact label="处理决定">{latestClosedLoss.resolution
          ? EQUIPMENT_LOSS_RESOLUTIONS[latestClosedLoss.resolution] : "未记录"}</Fact>
        <Fact label="最后确认地点">{latestClosedLoss.lastSeenLocation || "未登记"}</Fact>
        <Fact label="处理人">{latestClosedLoss.approvedBy?.name ?? "未记录"}</Fact>
        <Fact label="结案时间">{latestClosedLoss.closedAt
          ? formatDateTime(latestClosedLoss.closedAt) : "未记录"}</Fact>
        <Fact label="协商处理金额">{formatEquipmentMoney(latestClosedLoss.compensationAmountCents)}</Fact>
        <Fact label="财务账面净值">{formatEquipmentMoney(latestClosedLoss.bookNetValueCents)}</Fact>
        <Fact label="报失时参考价值">{formatEquipmentMoney(latestClosedLoss.snapshotReferenceValueCents)}</Fact>
      </dl>
      <p className="mt-4 whitespace-pre-wrap break-words text-sm">
        {latestClosedLoss.resolutionNote || "未填写调查与处理说明"}
      </p>
    </Panel>}

    {hasActiveRequest && <Panel title="借用申请" icon={ClipboardCheck}>
      <ul className="space-y-3">
        {asset.requests.map(request => <li key={request.id}
          className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border p-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{request.requester.name}</span>
              <Tag tone="amber">{EQUIPMENT_REQUEST_STATES[request.state]}</Tag>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">
              用途：{request.purpose} · 归还日期：{formatDate(request.dueOn)}
            </p>
            {request.decisionNote && <p className="mt-1 text-sm">审批说明：{request.decisionNote}</p>}
          </div>
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/assets/requests">{actor.manager ? "去处理申请" : "查看我的申请"}</Link>
          </Button>
        </li>)}
      </ul>
    </Panel>}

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
    </Panel> : canBorrow ? <Panel title="申请借用" icon={ClipboardCheck}>
      <RequestLoanForm key={asset.version} assetId={asset.id} version={asset.version} today={formatDate(today)} />
    </Panel> : (issue || transfer || returnDevice) ? <Panel title="发起设备交接" icon={ClipboardCheck}>
      <RequestHandoverForm key={asset.version} assetId={asset.id} version={asset.version}
        issue={issue} transfer={transfer} returnDevice={returnDevice} recovery={asset.needsRecovery}
        loan={asset.custodyMode === "LOAN"}
        recipients={asset.recipients.map(({ id, name }) => ({ id, name }))} today={formatDate(today)} />
    </Panel> : null}

    {actor.manager && canSeeCosts && <Panel title="设备资料与采购信息" icon={ClipboardCheck}>
      <details>
        <summary className="min-h-10 cursor-pointer py-2 text-sm font-medium">展开编辑类别、保管方式、采购资料</summary>
        <div className="pt-4">
          <EditEquipmentForm
            key={asset.version}
            assetId={asset.id}
            version={asset.version}
            categories={categories}
            users={users}
            defaults={{
              name: asset.name,
              categoryId: asset.categoryId,
              custodyMode: asset.custodyMode,
              model: asset.model,
              serial: asset.serial,
              location: asset.location,
              department: asset.department,
              responsibleUserId: asset.responsibleUserId,
              accessories: asset.accessories,
              purchaseDate: asset.purchaseDate ? asset.purchaseDate.toISOString().slice(0, 10) : null,
              purchasePriceCents: asset.purchasePriceCents,
              supplier: asset.supplier,
              purchaseReference: asset.purchaseReference,
              warrantyExpiresOn: asset.warrantyExpiresOn ? asset.warrantyExpiresOn.toISOString().slice(0, 10) : null,
              usefulLifeMonths: asset.usefulLifeMonths,
              residualRateBps: asset.residualRateBps,
            }}
          />
        </div>
      </details>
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
