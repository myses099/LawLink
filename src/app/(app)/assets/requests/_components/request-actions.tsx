"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { handleEquipmentLoanRequest, withdrawEquipmentLoanRequest } from "@/server/equipment/actions";
import { EquipmentFeedback, EquipmentField } from "../../_components/fields";

export function DecideRequestForm({ requestId }: { requestId: string }) {
  const router = useRouter();
  const [outcome, setOutcome] = useState<"APPROVED" | "REJECTED">("APPROVED");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const note = String(new FormData(event.currentTarget).get("note") ?? "");
    setError("");
    start(async () => {
      try {
        await handleEquipmentLoanRequest({ requestId, outcome, note: note || undefined });
        router.refresh();
      } catch (caught) {
        setError(userFacingActionErrorMessage(caught, "借用申请处理失败，请刷新后重试。"));
      }
    });
  }

  return <form onSubmit={submit} className="space-y-3">
    <div className="flex flex-wrap gap-2" aria-label="审批结果">
      <Button type="button" variant={outcome === "APPROVED" ? "secondary" : "outline"}
        onClick={() => setOutcome("APPROVED")} disabled={pending} aria-pressed={outcome === "APPROVED"}
        className="min-h-11">批准</Button>
      <Button type="button" variant={outcome === "REJECTED" ? "secondary" : "outline"}
        onClick={() => setOutcome("REJECTED")} disabled={pending} aria-pressed={outcome === "REJECTED"}
        className="min-h-11">不批准</Button>
    </div>
    {outcome === "REJECTED" && <EquipmentField id={`request-note-${requestId}`} label="不批准原因">
      <Textarea id={`request-note-${requestId}`} name="note" required maxLength={400} rows={2}
        placeholder="例如设备已有其他安排。" />
    </EquipmentField>}
    <EquipmentFeedback error={error} />
    <Button type="submit" variant={outcome === "APPROVED" ? "default" : "outline"} disabled={pending}
      className="min-h-11">{pending ? "正在处理…" : outcome === "APPROVED" ? "确认批准" : "确认不批准"}</Button>
  </form>;
}

export function CancelRequestForm({ requestId }: { requestId: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  return <form onSubmit={event => {
    event.preventDefault();
    if (pending) return;
    setError("");
    start(async () => {
      try {
        await withdrawEquipmentLoanRequest({ requestId });
        router.refresh();
      } catch (caught) {
        setError(userFacingActionErrorMessage(caught, "取消申请失败，请刷新后重试。"));
      }
    });
  }} className="space-y-2">
    <EquipmentFeedback error={error} />
    <Button type="submit" variant="outline" disabled={pending} className="min-h-11">
      {pending ? "正在取消…" : "取消申请"}
    </Button>
  </form>;
}
