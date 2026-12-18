"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { userFacingActionErrorMessage } from "@/lib/action-error";
import {
  EQUIPMENT_CUSTODY_MODES, equipmentCategorySaveInput, type EquipmentCustodyMode,
} from "@/lib/equipment/workflow";
import { saveEquipmentCategoryOption } from "@/server/equipment/actions";
import { EquipmentFeedback, EquipmentField, equipmentSelectClass } from "../../_components/fields";

export type CategoryManagerItem = {
  id: string;
  version: number;
  groupName: string;
  name: string;
  defaultCustodyMode: EquipmentCustodyMode;
  active: boolean;
  sortOrder: number;
  assetCount: number;
};

function CategoryForm({ category, prefix }: { category?: CategoryManagerItem; prefix: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const parsed = equipmentCategorySaveInput.safeParse({
      ...(category ? { id: category.id, version: category.version } : {}),
      groupName: String(values.get("groupName") ?? ""),
      name: String(values.get("name") ?? ""),
      defaultCustodyMode: String(values.get("defaultCustodyMode") ?? ""),
      active: values.has("active"),
      sortOrder: Number(values.get("sortOrder") ?? 0),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查类别资料");
      return;
    }
    setError("");
    start(async () => {
      try {
        await saveEquipmentCategoryOption(parsed.data);
        if (!category) form.reset();
        router.refresh();
      } catch (caught) {
        setError(userFacingActionErrorMessage(caught, "类别保存失败，请稍后重试。"));
      }
    });
  }

  return <form onSubmit={submit} className="space-y-4">
    <div className="grid gap-4 sm:grid-cols-2">
      <EquipmentField id={`${prefix}-group`} label="类别组">
        <Input id={`${prefix}-group`} name="groupName" required maxLength={30}
          defaultValue={category?.groupName ?? ""} placeholder="例如网络设备" className="h-11" />
      </EquipmentField>
      <EquipmentField id={`${prefix}-name`} label="类别名称">
        <Input id={`${prefix}-name`} name="name" required maxLength={40}
          defaultValue={category?.name ?? ""} placeholder="例如路由器" className="h-11" />
      </EquipmentField>
      <EquipmentField id={`${prefix}-mode`} label="默认保管方式">
        <select id={`${prefix}-mode`} name="defaultCustodyMode"
          defaultValue={category?.defaultCustodyMode ?? "LOAN"} className={equipmentSelectClass}>
          {Object.entries(EQUIPMENT_CUSTODY_MODES).map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </select>
      </EquipmentField>
      <EquipmentField id={`${prefix}-sort`} label="显示顺序">
        <Input id={`${prefix}-sort`} name="sortOrder" type="number" min={0} max={9999}
          defaultValue={category?.sortOrder ?? 0} className="h-11" />
      </EquipmentField>
    </div>
    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input type="checkbox" name="active" defaultChecked={category?.active ?? true} className="size-4 accent-primary" />
      启用该类别（停用后不能再用于新登记，已有设备仍保留）
    </label>
    <EquipmentFeedback error={error} />
    <Button type="submit" disabled={pending} className="min-h-11">
      {pending ? "正在保存…" : category ? "保存类别" : "新增类别"}
    </Button>
  </form>;
}

export function CategoryManager({ categories }: { categories: CategoryManagerItem[] }) {
  const groups = [...new Set(categories.map(item => item.groupName))];
  return <div className="space-y-5">
    <section className="rounded-xl border border-border bg-card p-4 sm:p-5">
      <h2 className="text-sm font-semibold">新增类别</h2>
      <p className="mb-4 mt-1 text-sm text-muted-foreground">新增后立即可用于设备登记；型号仍填写在设备资料中。</p>
      <CategoryForm prefix="category-new" />
    </section>
    {groups.map(groupName => <section key={groupName} className="space-y-3">
      <h2 className="text-sm font-semibold">{groupName}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {categories.filter(item => item.groupName === groupName).map(category => <article key={category.id}
          className="rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="font-medium">{category.name}</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                默认：{EQUIPMENT_CUSTODY_MODES[category.defaultCustodyMode]} · 已登记 {category.assetCount} 台
              </p>
            </div>
            <span className="text-xs text-muted-foreground">
              {category.active ? "已启用" : "已停用"} · 顺序 {category.sortOrder}
            </span>
          </div>
          <details className="mt-3 border-t border-border pt-3">
            <summary className="min-h-10 cursor-pointer py-2 text-sm font-medium">编辑类别</summary>
            <CategoryForm category={category} prefix={`category-${category.id}`} />
          </details>
        </article>)}
      </div>
    </section>)}
  </div>;
}
