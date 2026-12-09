"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { EQUIPMENT_CATEGORIES, equipmentRegistration } from "@/lib/equipment/workflow";
import { addEquipment } from "@/server/equipment/actions";
import { EquipmentFeedback, EquipmentField, equipmentSelectClass } from "../_components/fields";

export function RegisterEquipmentForm() {
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const router = useRouter();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    const text = (id: string) => String(values.get(id) ?? "");
    const data = equipmentRegistration.safeParse({
      tag: text("tag"), name: text("name"), category: text("category"),
      model: text("model"), serial: text("serial"), location: text("location"),
      accessories: text("accessories").split(/\r?\n/).map(item => item.trim()).filter(Boolean),
      verified: values.has("verified"),
    });
    if (!data.success) { setError(data.error.issues[0]?.message ?? "请检查设备资料"); return; }
    setError("");
    start(async () => {
      try {
        const result = await addEquipment(data.data);
        router.replace(result.href);
      } catch (err) {
        setError(userFacingActionErrorMessage(err, "设备未能登记，请稍后重试"));
      }
    });
  }

  return <form onSubmit={submit} className="space-y-5">
    <EquipmentFeedback error={error} />
    <div className="grid gap-4 sm:grid-cols-2">
      <EquipmentField id="tag" label="资产编号" hint="例如 PH-001，登记后作为设备贴纸上的编号。">
        <Input id="tag" name="tag" required maxLength={32} autoCapitalize="characters" aria-describedby="tag-hint" className="h-11" />
      </EquipmentField>
      <EquipmentField id="name" label="设备名称"><Input id="name" name="name" required maxLength={80} className="h-11" /></EquipmentField>
      <EquipmentField id="category" label="设备类别">
        <select id="category" name="category" className={equipmentSelectClass}>
          {Object.entries(EQUIPMENT_CATEGORIES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </EquipmentField>
      <EquipmentField id="location" label="归还库位"><Input id="location" name="location" maxLength={100} placeholder="例如综合行政柜" required className="h-11" /></EquipmentField>
      <EquipmentField id="model" label="设备型号（选填）"><Input id="model" name="model" maxLength={100} className="h-11" /></EquipmentField>
      <EquipmentField id="serial" label="序列号（选填，仅行政可见）"><Input id="serial" name="serial" maxLength={100} className="h-11" /></EquipmentField>
    </div>
    <EquipmentField id="accessories" label="随设备归还的配件（选填）" hint="一行一项，例如充电器、数据线、充电盒。">
      <Textarea id="accessories" name="accessories" rows={3} maxLength={1220} aria-describedby="accessories-hint" />
    </EquipmentField>
    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input type="checkbox" name="verified" className="size-4 accent-primary" />
      已清点设备和配件，确认实物在库
    </label>
    <p className="text-sm text-muted-foreground">未勾选的设备先记为「待核实」，盘点通过后方可发放。</p>
    <Button type="submit" disabled={pending} className="min-h-11">{pending ? "正在登记…" : "保存设备"}</Button>
  </form>;
}
