import type { EquipmentCustodyMode, EquipmentState } from "@prisma/client";
import { EQUIPMENT_STATES } from "./workflow";

export function equipmentStateBadge(state: EquipmentState, custodyMode: EquipmentCustodyMode) {
  if (custodyMode === "FIXED" && state === "IN_STOCK") {
    return { label: "固定在用", tone: "teal" as const };
  }
  return EQUIPMENT_STATES[state];
}

export function formatEquipmentMoney(cents: number | null | undefined) {
  if (cents == null) return "未登记";
  return new Intl.NumberFormat("zh-CN", {
    style: "currency", currency: "CNY", minimumFractionDigits: 2,
  }).format(cents / 100);
}

export function formatEquipmentPercentFromBps(bps: number | null | undefined) {
  if (bps == null) return "未登记";
  return `${Number((bps / 100).toFixed(2))}%`;
}
