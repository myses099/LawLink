import { z } from "zod";
import { scopeFor, type RoleUser } from "@/lib/roles/catalog";
import { shDayKey } from "@/lib/ui/sh-time";

export const EQUIPMENT_CATEGORIES = {
  PHONE: "工作手机",
  HEADSET: "耳机套装",
  OTHER: "其他设备",
} as const;

export const EQUIPMENT_STATES = {
  IN_STOCK: { label: "在库", tone: "teal" },
  IN_USE: { label: "使用中", tone: "blue" },
  UNVERIFIED: { label: "待核实", tone: "amber" },
  MISSING: { label: "待查找", tone: "red" },
} as const;

export const HANDOVER_LABELS = { ISSUE: "领用", TRANSFER: "转交", RETURN: "归还" } as const;
export const EVENT_LABELS = {
  REGISTERED: "设备建档",
  HANDOVER_REQUESTED: "发起交接",
  HANDOVER_CONFIRMED: "确认交接",
  HANDOVER_REJECTED: "退回交接",
  HANDOVER_CANCELLED: "取消交接",
  CHECK_SEEN: "实物核对无误",
  CHECK_MISSING: "记录设备未找到",
  CHECK_DIFFERENCE: "记录盘点差异",
} as const;

export const EQUIPMENT_VIEWS = {
  all: "设备台账",
  pending: "待交接",
  exceptions: "待核实",
  overdue: "逾期未还",
  offboarding: "人员停用待处理",
} as const;
export type EquipmentView = keyof typeof EQUIPMENT_VIEWS;

export function canManageEquipment(user: RoleUser) {
  return user.systemRole === "SUPER_ADMIN" ||
    (user.role === "CUSTOM" && scopeFor(user, "equipment.manage") === "ALL");
}

export function normalizeAssetTag(value: string) {
  return value.trim().toUpperCase();
}

export const equipmentTag = z.string().trim()
  .regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/, "资产编号仅可使用字母、数字及分隔短横线")
  .max(32, "资产编号最多三十二个字符")
  .transform(normalizeAssetTag);

const note = z.string().trim().max(400, "说明最多四百字").optional();
const optionalField = z.string().trim().max(100, "字段最多一百字").optional();
const id = z.string().min(1).max(64);
const versionedAsset = { assetId: id, version: z.number().int().nonnegative() };

function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export const equipmentRegistration = z.object({
  tag: equipmentTag,
  name: z.string().trim().min(1, "请填写设备名称").max(80, "设备名称最多八十字"),
  category: z.enum(["PHONE", "HEADSET", "OTHER"]),
  model: optionalField,
  serial: optionalField,
  location: z.string().trim().min(1, "请填写设备的归还库位").max(100, "库位最多一百字"),
  accessories: z.array(z.string().trim().min(1).max(60, "每项配件最多六十字"))
    .max(20, "最多登记二十项配件"),
  verified: z.boolean(),
});

export const handoverRequest = z.discriminatedUnion("kind", [
  z.object({ ...versionedAsset, kind: z.literal("ISSUE"), recipientId: id, dueOn: z.string().refine(isCalendarDate, "归还日期无效").optional() }),
  z.object({ ...versionedAsset, kind: z.literal("TRANSFER"), recipientId: id, dueOn: z.string().refine(isCalendarDate, "归还日期无效").optional() }),
  z.object({ ...versionedAsset, kind: z.literal("RETURN") }),
]);

export const handoverDecision = z.object({
  handoverId: id,
  outcome: z.enum(["CONFIRMED", "REJECTED", "CANCELLED"]),
  checked: z.boolean().optional(),
  note,
});

export const equipmentCheck = z.object({
  ...versionedAsset,
  kind: z.enum(["SEEN", "MISSING", "DIFFERENCE"]),
  note,
});

export const equipmentListInput = z.object({
  view: z.enum(["all", "pending", "exceptions", "overdue", "offboarding"]).default("all"),
  query: z.string().trim().max(100).optional(),
  page: z.number().int().min(1).max(1_000_000).default(1),
});

export function equipmentHref(tag: string) {
  return `/assets/${encodeURIComponent(tag)}`;
}

export function dateOnly(value: string) {
  return new Date(`${value}T00:00:00Z`);
}

export function equipmentToday() {
  return dateOnly(shDayKey(Date.now()));
}
