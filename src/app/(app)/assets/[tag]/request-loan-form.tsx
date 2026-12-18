"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { submitEquipmentLoanRequest } from "@/server/equipment/actions";
import { EquipmentFeedback, EquipmentField } from "../_components/fields";

export function RequestLoanForm({
  assetId, version, today,
}: { assetId: string; version: number; today: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    setError("");
    start(async () => {
      try {
        await submitEquipmentLoanRequest({
          assetId,
          version,
          purpose: String(values.get("purpose") ?? ""),
          dueOn: String(values.get("dueOn") ?? ""),
        });
        router.refresh();
      } catch (caught) {
        setError(userFacingActionErrorMessage(caught, "借用申请提交失败，请刷新后重试。"));
      }
    });
  }

  return <form onSubmit={submit} className="space-y-4">
    <EquipmentField id="loan-purpose" label="借用用途">
      <Textarea id="loan-purpose" name="purpose" required minLength={2} maxLength={400} rows={2}
        placeholder="例如门店演示、项目驻场或临时办公。" />
    </EquipmentField>
    <EquipmentField id="loan-due" label="预计归还日期">
      <Input id="loan-due" name="dueOn" type="date" required min={today} className="h-11" />
    </EquipmentField>
    <p className="text-sm text-muted-foreground">提交后由资产管理员审批；批准后仍需你本人核对设备并签收。</p>
    <EquipmentFeedback error={error} />
    <Button type="submit" disabled={pending} className="min-h-11">
      {pending ? "正在提交…" : "提交借用申请"}
    </Button>
  </form>;
}
