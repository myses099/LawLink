"use client";

import { useMemo, useState } from "react";
import type { EquipmentCustodyMode } from "@prisma/client";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { EQUIPMENT_CUSTODY_MODES } from "@/lib/equipment/workflow";
import { EquipmentField, equipmentSelectClass } from "./fields";

export type EquipmentCategoryChoice = {
  id: string;
  groupName: string;
  name: string;
  defaultCustodyMode: EquipmentCustodyMode;
};

export type EquipmentFormDefaults = {
  tag?: string;
  name?: string;
  categoryId?: string | null;
  custodyMode?: EquipmentCustodyMode | null;
  model?: string | null;
  serial?: string | null;
  location?: string;
  department?: string | null;
  responsibleUserId?: string | null;
  accessories?: string[];
  purchaseDate?: string | null;
  purchasePriceCents?: number | null;
  supplier?: string | null;
  purchaseReference?: string | null;
  warrantyExpiresOn?: string | null;
  usefulLifeMonths?: number | null;
  residualRateBps?: number | null;
};

export function EquipmentFormFields({
  mode, categories, users, defaults = {},
}: {
  mode: "create" | "edit";
  categories: EquipmentCategoryChoice[];
  users: { id: string; name: string }[];
  defaults?: EquipmentFormDefaults;
}) {
  const initialCategory = categories.find(item => item.id === defaults.categoryId) ?? categories[0];
  const [categoryId, setCategoryId] = useState(defaults.categoryId ?? initialCategory?.id ?? "");
  const [custodyMode, setCustodyMode] = useState<EquipmentCustodyMode>(
    defaults.custodyMode ?? initialCategory?.defaultCustodyMode ?? "LOAN",
  );
  const grouped = useMemo(() => {
    const groups = new Map<string, EquipmentCategoryChoice[]>();
    for (const item of categories) groups.set(item.groupName, [...(groups.get(item.groupName) ?? []), item]);
    return [...groups.entries()];
  }, [categories]);

  function chooseCategory(nextId: string) {
    setCategoryId(nextId);
    const selected = categories.find(item => item.id === nextId);
    if (selected) setCustodyMode(selected.defaultCustodyMode);
  }

  const moneyDefault = defaults.purchasePriceCents == null ? "" : String(defaults.purchasePriceCents / 100);
  const residualDefault = defaults.residualRateBps == null ? "" : String(defaults.residualRateBps / 100);

  return <div className="space-y-6">
    <section className="space-y-4" aria-labelledby="equipment-basic-heading">
      <div>
        <h2 id="equipment-basic-heading" className="text-sm font-semibold">设备信息</h2>
        <p className="mt-1 text-sm text-muted-foreground">类别和保管方式分开设置；类别会先带出默认方式，可按单台设备调整。</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {mode === "create" && <EquipmentField id="tag" label="资产编号" hint="例如 PH-001、RTR-001，登记后用于设备贴纸。">
          <Input id="tag" name="tag" required maxLength={32} autoCapitalize="characters"
            defaultValue={defaults.tag} aria-describedby="tag-hint" className="h-11" />
        </EquipmentField>}
        <EquipmentField id="name" label="设备名称">
          <Input id="name" name="name" required maxLength={80} defaultValue={defaults.name} className="h-11" />
        </EquipmentField>
        <EquipmentField id="categoryId" label="设备类别">
          <select id="categoryId" name="categoryId" required value={categoryId}
            onChange={event => chooseCategory(event.target.value)} className={equipmentSelectClass}>
            {grouped.map(([groupName, items]) => <optgroup key={groupName} label={groupName}>
              {items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>)}
          </select>
        </EquipmentField>
        <EquipmentField id="custodyMode" label="保管方式">
          <select id="custodyMode" name="custodyMode" value={custodyMode}
            onChange={event => setCustodyMode(event.target.value as EquipmentCustodyMode)}
            className={equipmentSelectClass}>
            {Object.entries(EQUIPMENT_CUSTODY_MODES).map(([key, label]) =>
              <option key={key} value={key}>{label}</option>)}
          </select>
        </EquipmentField>
        <EquipmentField id="location" label="归还库位">
          <Input id="location" name="location" required maxLength={100} defaultValue={defaults.location}
            placeholder="例如综合行政柜、三楼机房" className="h-11" />
        </EquipmentField>
        <EquipmentField id="model" label="设备型号（选填）">
          <Input id="model" name="model" maxLength={100} defaultValue={defaults.model ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="serial" label="序列号（选填，仅行政可见）">
          <Input id="serial" name="serial" maxLength={100} defaultValue={defaults.serial ?? ""} className="h-11" />
        </EquipmentField>
        {custodyMode === "FIXED" && <EquipmentField id="responsibleUserId" label="责任管理员">
          <select id="responsibleUserId" name="responsibleUserId" required defaultValue={defaults.responsibleUserId ?? ""}
            className={equipmentSelectClass}>
            <option value="" disabled>请选择责任管理员</option>
            {users.map(user => <option key={user.id} value={user.id}>{user.name}</option>)}
          </select>
        </EquipmentField>}
        <EquipmentField id="department" label="责任部门或费用归属（选填）">
          <Input id="department" name="department" maxLength={100} defaultValue={defaults.department ?? ""} className="h-11" />
        </EquipmentField>
      </div>
      <EquipmentField id="accessories" label="随设备归还的配件（选填）" hint="一行一项，例如充电器、数据线、充电盒。">
        <Textarea id="accessories" name="accessories" rows={3} maxLength={1220}
          defaultValue={(defaults.accessories ?? []).join("\n")} aria-describedby="accessories-hint" />
      </EquipmentField>
    </section>

    <section className="space-y-4 border-t border-border pt-5" aria-labelledby="equipment-purchase-heading">
      <div>
        <h2 id="equipment-purchase-heading" className="text-sm font-semibold">采购与参考价值</h2>
        <p className="mt-1 text-sm text-muted-foreground">采购信息仅管理人员可见，参考价值只用于丢失或异常处理评估。</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <EquipmentField id="purchaseDate" label="购置日期（选填）">
          <Input id="purchaseDate" name="purchaseDate" type="date" defaultValue={defaults.purchaseDate ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="purchasePrice" label="购置金额（元，含税，选填）">
          <Input id="purchasePrice" name="purchasePrice" type="number" min="0" step="0.01"
            inputMode="decimal" defaultValue={moneyDefault} className="h-11" />
        </EquipmentField>
        <EquipmentField id="supplier" label="供应商（选填）">
          <Input id="supplier" name="supplier" maxLength={100} defaultValue={defaults.supplier ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="purchaseReference" label="采购单号或发票号（选填）">
          <Input id="purchaseReference" name="purchaseReference" maxLength={100}
            defaultValue={defaults.purchaseReference ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="warrantyExpiresOn" label="保修截止日期（选填）">
          <Input id="warrantyExpiresOn" name="warrantyExpiresOn" type="date"
            defaultValue={defaults.warrantyExpiresOn ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="usefulLifeMonths" label="预计使用月数（选填）">
          <Input id="usefulLifeMonths" name="usefulLifeMonths" type="number" min="1" max="600"
            defaultValue={defaults.usefulLifeMonths ?? ""} className="h-11" />
        </EquipmentField>
        <EquipmentField id="residualRate" label="预计残值率（%，选填）">
          <Input id="residualRate" name="residualRate" type="number" min="0" max="100" step="0.01"
            inputMode="decimal" defaultValue={residualDefault} className="h-11" />
        </EquipmentField>
      </div>
    </section>

    {mode === "create" && <section className="space-y-2 border-t border-border pt-5">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" name="verified" className="size-4 accent-primary" />
        已清点设备和配件，确认实物在库
      </label>
      <p className="text-sm text-muted-foreground">未勾选的设备先记为「待核实」，盘点通过后方可发放。</p>
    </section>}
  </div>;
}

export function readEquipmentFormData(values: FormData, mode: "create" | "edit") {
  const text = (key: string) => String(values.get(key) ?? "").trim();
  const optionalText = (key: string) => text(key) || (mode === "edit" ? null : undefined);
  const numberOrEmpty = (key: string) => {
    const value = text(key);
    if (!value) return mode === "edit" ? null : undefined;
    return Number(value);
  };
  const purchasePrice = text("purchasePrice");
  const residualRate = text("residualRate");
  return {
    name: text("name"),
    categoryId: text("categoryId"),
    custodyMode: text("custodyMode"),
    responsibleUserId: text("responsibleUserId") || (mode === "edit" ? null : undefined),
    department: optionalText("department"),
    model: optionalText("model"),
    serial: optionalText("serial"),
    location: text("location"),
    accessories: text("accessories").split(/\r?\n/).map(item => item.trim()).filter(Boolean),
    purchaseDate: text("purchaseDate") || (mode === "edit" ? null : undefined),
    purchasePriceCents: purchasePrice ? Math.round(Number(purchasePrice) * 100) : (mode === "edit" ? null : undefined),
    supplier: optionalText("supplier"),
    purchaseReference: optionalText("purchaseReference"),
    warrantyExpiresOn: text("warrantyExpiresOn") || (mode === "edit" ? null : undefined),
    usefulLifeMonths: numberOrEmpty("usefulLifeMonths"),
    residualRateBps: residualRate ? Math.round(Number(residualRate) * 100) : (mode === "edit" ? null : undefined),
  };
}
