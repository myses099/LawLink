"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { EQUIPMENT_LOSS_RESOLUTIONS, EQUIPMENT_LOSS_TYPES } from "@/lib/equipment/workflow";
import {
  checkEquipment, handleEquipmentHandover, requestEquipmentHandover, resolveEquipmentLoss,
} from "@/server/equipment/actions";
import { EquipmentFeedback, EquipmentField, equipmentSelectClass } from "../_components/fields";

function useEquipmentSubmit(fallback: string) {
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  function run(action: () => Promise<unknown>) {
    if (pending) return;
    setError("");
    start(async () => {
      try {
        await action();
      } catch (error) {
        setError(userFacingActionErrorMessage(error, fallback));
      }
    });
  }
  return { run, error, pending };
}

type Versioned = { assetId: string; version: number };

export function RequestHandoverForm({
  assetId, version, issue, transfer, returnDevice, recovery, recipients, today, loan,
}: Versioned & {
  issue: boolean; transfer: boolean; returnDevice: boolean; recovery: boolean; loan: boolean;
  recipients: { id: string; name: string }[]; today: string;
}) {
  const [kind, setKind] = useState<"ISSUE" | "TRANSFER" | "RETURN">(issue ? "ISSUE" : returnDevice ? "RETURN" : "TRANSFER");
  const { run, error, pending } = useEquipmentSubmit("未能发起设备交接，请刷新后重试。");
  const needsRecipient = kind !== "RETURN";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const recipientId = String(values.get("recipient") ?? "");
    const dueOn = String(values.get("due") ?? "") || undefined;
    run(() => kind === "RETURN" ? requestEquipmentHandover({ assetId, version, kind }) :
      requestEquipmentHandover({ assetId, version, kind, recipientId, dueOn }));
  }

  const label = kind === "ISSUE" ? "发起领用" : kind === "TRANSFER" ? "发起转交" :
    recovery ? "发起停用接管" : "发起归还";
  return <form onSubmit={submit} className="space-y-4">
    {(transfer && returnDevice) && <div className="flex flex-wrap gap-2" aria-label="交接方式">
      <Button type="button" variant={kind === "RETURN" ? "secondary" : "outline"} onClick={() => setKind("RETURN")}
        disabled={pending} aria-pressed={kind === "RETURN"} className="min-h-11">归还</Button>
      <Button type="button" variant={kind === "TRANSFER" ? "secondary" : "outline"} onClick={() => setKind("TRANSFER")}
        disabled={pending} aria-pressed={kind === "TRANSFER"} className="min-h-11">转交</Button>
    </div>}
    {needsRecipient && (
      <div className="grid gap-4 sm:grid-cols-2">
        <EquipmentField id="equipment-recipient" label="接收人">
          <select id="equipment-recipient" name="recipient" required defaultValue="" className={equipmentSelectClass}>
            <option value="" disabled>{recipients.length ? "请选择接收人" : "没有可选的在用账号"}</option>
            {recipients.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </EquipmentField>
        <EquipmentField id="equipment-due" label={kind === "ISSUE" && loan ? "预计归还（临时借用必填）" : "预计归还（选填）"}>
          <Input id="equipment-due" name="due" type="date" min={today} required={kind === "ISSUE" && loan}
            className="h-11" />
        </EquipmentField>
      </div>
    )}
    <p className="text-sm text-muted-foreground">
      {kind === "RETURN" ? "请将设备和整套配件交到归还库位，行政验收通过后才解除原保管关系。" :
        kind === "ISSUE" && loan ? "临时借用须约定归还日期。申请人核对设备和配件后自行签收。" :
        `接收人核对设备和配件后自行签收。${kind === "TRANSFER" ? "不填归还日期会沿用原日期。" : ""}`}
    </p>
    <EquipmentFeedback error={error} />
    <Button type="submit" disabled={pending || (needsRecipient && !recipients.length)} className="min-h-11">
      {pending ? "正在提交…" : label}
    </Button>
  </form>;
}

export function DecideHandoverForm({
  handoverId, canDecide, canCancel, isReturn,
}: { handoverId: string; canDecide: boolean; canCancel: boolean; isReturn: boolean }) {
  const [outcome, setOutcome] = useState<"CONFIRMED" | "REJECTED" | "CANCELLED">(canDecide ? "CONFIRMED" : "CANCELLED");
  const { run, error, pending } = useEquipmentSubmit("未能处理交接，请刷新后重试。");
  const approve = isReturn ? "验收通过" : "确认签收";
  const refuse = isReturn ? "退回归还" : "退回交接";
  const submitLabel = outcome === "CONFIRMED" ? approve : outcome === "REJECTED" ? refuse : "取消交接";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    run(() => handleEquipmentHandover({
      handoverId, outcome, checked: values.has("checked"), note: String(values.get("note") ?? ""),
    }));
  }

  return <form onSubmit={submit} className="space-y-4">
    {canDecide && <div className="flex flex-wrap gap-2" aria-label="处理方式">
      <Button type="button" variant={outcome === "CONFIRMED" ? "secondary" : "outline"} onClick={() => setOutcome("CONFIRMED")}
        aria-pressed={outcome === "CONFIRMED"} disabled={pending} className="min-h-11">{isReturn ? "验收" : "签收"}</Button>
      <Button type="button" variant={outcome === "REJECTED" ? "secondary" : "outline"} onClick={() => setOutcome("REJECTED")}
        aria-pressed={outcome === "REJECTED"} disabled={pending} className="min-h-11">退回</Button>
      {canCancel && <Button type="button" variant={outcome === "CANCELLED" ? "secondary" : "outline"}
        onClick={() => setOutcome("CANCELLED")} aria-pressed={outcome === "CANCELLED"} disabled={pending} className="min-h-11">取消</Button>}
    </div>}
    {outcome === "CONFIRMED" ? <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input type="checkbox" name="checked" required className="size-4 shrink-0 accent-primary" />
      {isReturn ? "已收到设备并核对配件齐全" : "已接到设备并核对配件齐全"}
    </label> : <EquipmentField id="equipment-decision-note" label={outcome === "REJECTED" ? "退回原因" : "取消原因"}>
      <Textarea key={outcome} id="equipment-decision-note" name="note" required maxLength={400} rows={2}
        placeholder={isReturn && outcome === "REJECTED" ? "例如缺少充电盒，补齐后再验收。" : undefined} />
    </EquipmentField>}
    <EquipmentFeedback error={error} />
    <Button type="submit" variant={outcome === "CONFIRMED" ? "default" : "outline"} disabled={pending} className="min-h-11">
      {pending ? "正在提交…" : submitLabel}
    </Button>
  </form>;
}

export function EquipmentCheckForm({
  assetId, version, manager, missing, hasPending,
}: Versioned & { manager: boolean; missing: boolean; hasPending: boolean }) {
  const [kind, setKind] = useState<"SEEN" | "MISSING" | "DIFFERENCE">(manager ? "SEEN" : "MISSING");
  const { run, error, pending } = useEquipmentSubmit("未能记录设备情况，请刷新后重试。");
  const label = kind === "SEEN" ? "保存盘点通过" : kind === "MISSING" ? "报告找不到设备" : "记录盘点差异";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    run(() => checkEquipment({ assetId, version, kind, note: String(values.get("note") ?? "") }));
  }

  return <form onSubmit={submit} className="space-y-4">
    {manager && <div className="flex flex-wrap gap-2" aria-label="核对结果">
      <Button type="button" variant={kind === "SEEN" ? "secondary" : "outline"} onClick={() => setKind("SEEN")}
        aria-pressed={kind === "SEEN"} disabled={pending} className="min-h-11">{missing ? "设备已找回" : "实物无误"}</Button>
      <Button type="button" variant={kind === "DIFFERENCE" ? "secondary" : "outline"} onClick={() => setKind("DIFFERENCE")}
        aria-pressed={kind === "DIFFERENCE"} disabled={pending} className="min-h-11">设备或配件有差异</Button>
      {!missing && <Button type="button" variant={kind === "MISSING" ? "secondary" : "outline"} onClick={() => setKind("MISSING")}
        aria-pressed={kind === "MISSING"} disabled={pending} className="min-h-11">找不到设备</Button>}
    </div>}
    {kind === "SEEN" ? <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input type="checkbox" required className="size-4 shrink-0 accent-primary" />
      已核对设备及所列配件，实物一致
    </label> : <>
      <EquipmentField id="equipment-check-note" label={kind === "MISSING" ? "情况说明" : "差异说明"}>
        <Textarea key={kind} id="equipment-check-note" name="note" required rows={2} maxLength={400}
          placeholder={kind === "MISSING" ? "可记录最后确认的使用时间和地点。" : "例如设备在柜，充电器尚未归还。"} />
      </EquipmentField>
      <p className="text-sm text-muted-foreground">
        {hasPending ? "登记异常会取消当前待确认交接；" : "登记异常后，"}最后确认的保管关系保留，供后续核对。
      </p>
    </>}
    <EquipmentFeedback error={error} />
    <Button type="submit" variant="outline" disabled={pending} className="min-h-11">{pending ? "正在提交…" : label}</Button>
  </form>;
}

export function LossResolutionForm({ caseId }: { caseId: string }) {
  const router = useRouter();
  const [resolution, setResolution] = useState("");
  const { run, error, pending } = useEquipmentSubmit("丢失处理保存失败，请刷新后重试。");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const text = (key: string) => String(values.get(key) ?? "").trim();
    const money = (key: string) => {
      const value = text(key);
      return value ? Math.round(Number(value) * 100) : undefined;
    };
    run(async () => {
      await resolveEquipmentLoss({
        caseId, lossType: text("lossType") as "LOST" | "STOLEN" | "OTHER",
        lastSeenLocation: text("lastSeenLocation") || undefined,
        resolution: text("resolution") as Exclude<keyof typeof EQUIPMENT_LOSS_RESOLUTIONS, "FOUND">,
        resolutionNote: text("resolutionNote"),
        compensationAmountCents: money("compensationAmount"),
        bookNetValueCents: money("bookNetValue"),
      });
      router.refresh();
    });
  }

  return <form onSubmit={submit} className="space-y-4">
    <div className="grid gap-4 sm:grid-cols-2">
      <EquipmentField id="loss-type" label="丢失类型">
        <select id="loss-type" name="lossType" className={equipmentSelectClass}>
          {Object.entries(EQUIPMENT_LOSS_TYPES).map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </select>
      </EquipmentField>
      <EquipmentField id="loss-last-seen" label="最后确认地点（选填）">
        <Input id="loss-last-seen" name="lastSeenLocation" maxLength={100} className="h-11" />
      </EquipmentField>
      <EquipmentField id="loss-resolution" label="处理决定">
        <select id="loss-resolution" name="resolution" required value={resolution}
          onChange={event => setResolution(event.target.value)} className={equipmentSelectClass}>
          <option value="" disabled>请选择处理决定</option>
          {Object.entries(EQUIPMENT_LOSS_RESOLUTIONS).filter(([key]) => key !== "FOUND").map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </select>
      </EquipmentField>
      <EquipmentField id="loss-book-net" label="财务账面净值（元，选填）">
        <Input id="loss-book-net" name="bookNetValue" type="number" min="0" step="0.01"
          inputMode="decimal" className="h-11" />
      </EquipmentField>
      {resolution === "COMPENSATION" && <EquipmentField id="loss-compensation" label="协商处理金额（元）">
        <Input id="loss-compensation" name="compensationAmount" type="number" min="0" step="0.01"
          inputMode="decimal" required className="h-11" />
      </EquipmentField>}
    </div>
    <EquipmentField id="loss-note" label="调查与处理说明">
      <Textarea id="loss-note" name="resolutionNote" required maxLength={1000} rows={3}
        placeholder="说明核对、保修、保险、责任认定或协商经过。系统不会自动从工资扣款。" />
    </EquipmentField>
    <EquipmentFeedback error={error} />
    <Button type="submit" disabled={pending} className="min-h-11">
      {pending ? "正在保存…" : "保存处理决定并结案"}
    </Button>
  </form>;
}
