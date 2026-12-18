"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import { equipmentMetadataUpdate } from "@/lib/equipment/workflow";
import { updateEquipmentDetails } from "@/server/equipment/actions";
import { EquipmentFeedback } from "../_components/fields";
import {
  EquipmentFormFields, readEquipmentFormData, type EquipmentCategoryChoice, type EquipmentFormDefaults,
} from "../_components/equipment-form-fields";

export function EditEquipmentForm({
  assetId, version, categories, users, defaults,
}: {
  assetId: string;
  version: number;
  categories: EquipmentCategoryChoice[];
  users: { id: string; name: string }[];
  defaults: EquipmentFormDefaults;
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const values = new FormData(event.currentTarget);
    const parsed = equipmentMetadataUpdate.safeParse({
      assetId,
      version,
      ...readEquipmentFormData(values, "edit"),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查设备资料");
      return;
    }
    setError("");
    start(async () => {
      try {
        await updateEquipmentDetails(parsed.data);
        router.refresh();
      } catch (caught) {
        setError(userFacingActionErrorMessage(caught, "设备资料保存失败，请刷新后重试。"));
      }
    });
  }

  return <form onSubmit={submit} className="space-y-4">
    <EquipmentFormFields mode="edit" categories={categories} users={users} defaults={defaults} />
    <EquipmentFeedback error={error} />
    <Button type="submit" disabled={pending} className="min-h-11">
      {pending ? "正在保存…" : "保存设备资料"}
    </Button>
  </form>;
}
