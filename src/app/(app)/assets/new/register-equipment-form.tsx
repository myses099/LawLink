"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { equipmentRegistration } from "@/lib/equipment/workflow";
import { addEquipment } from "@/server/equipment/actions";
import { EquipmentFeedback } from "../_components/fields";
import {
  EquipmentFormFields, readEquipmentFormData, type EquipmentCategoryChoice,
} from "../_components/equipment-form-fields";

export function RegisterEquipmentForm({
  categories, users,
}: {
  categories: EquipmentCategoryChoice[];
  users: { id: string; name: string }[];
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const router = useRouter();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    const data = equipmentRegistration.safeParse({
      ...readEquipmentFormData(values, "create"),
      tag: String(values.get("tag") ?? "").trim(),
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
    <EquipmentFormFields mode="create" categories={categories} users={users} />
    <Button type="submit" disabled={pending} className="min-h-11">{pending ? "正在登记…" : "保存设备"}</Button>
  </form>;
}
