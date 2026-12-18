import { z } from "zod";
import { scopeFor, type RoleUser } from "@/lib/roles/catalog";
import { shDayKey } from "@/lib/ui/sh-time";

export const EQUIPMENT_CATEGORIES = {
  PHONE: "工作手机",
  HEADSET: "耳机套装",
  OTHER: "其他设备",
} as const;

export const EQUIPMENT_CUSTODY_MODES = {
  ASSIGNED: "长期配发",
  LOAN: "临时借用",
  FIXED: "固定在用",
} as const;
export type EquipmentCustodyMode = keyof typeof EQUIPMENT_CUSTODY_MODES;

export const EQUIPMENT_REQUEST_STATES = {
  PENDING: "待审批",
  APPROVED: "待签收",
  COMPLETED: "已签收",
  REJECTED: "未批准",
  CANCELLED: "已取消",
} as const;
export type EquipmentRequestState = keyof typeof EQUIPMENT_REQUEST_STATES;

export const EQUIPMENT_LOSS_TYPES = {
  LOST: "遗失",
  STOLEN: "被盗",
  OTHER: "其他",
} as const;
export type EquipmentLossType = keyof typeof EQUIPMENT_LOSS_TYPES;

export const EQUIPMENT_LOSS_RESOLUTIONS = {
  FOUND: "设备已找回",
  NO_LIABILITY: "无需责任处理",
  REPAIR_OR_REPLACE: "维修或置换",
  WARRANTY_OR_INSURANCE: "保修或保险处理",
  COMPENSATION: "协商赔偿",
  WRITE_OFF: "核销",
} as const;
export type EquipmentLossResolution = keyof typeof EQUIPMENT_LOSS_RESOLUTIONS;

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
  loss: "丢失待处理",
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

const optionalCalendarDate = z.string().trim()
  .refine(isCalendarDate, "日期无效")
  .optional();
const optionalMoneyCents = z.number().int("金额格式无效").min(0, "金额不能小于零")
  .max(2_000_000_000, "金额超出范围").optional();
const optionalUsefulLifeMonths = z.number().int("使用年限格式无效").min(1, "使用年限至少一个月")
  .max(600, "使用年限最多五十年").optional();
const optionalResidualRateBps = z.number().int("残值率格式无效").min(0, "残值率不能小于零")
  .max(10_000, "残值率不能超过百分之百").optional();
const equipmentCustodyModeSchema = z.enum(["ASSIGNED", "LOAN", "FIXED"]);

export const equipmentCategoryInput = z.object({
  groupName: z.string().trim().min(1, "请填写类别组").max(30, "类别组最多三十字"),
  name: z.string().trim().min(1, "请填写类别名称").max(40, "类别名称最多四十字"),
  defaultCustodyMode: equipmentCustodyModeSchema,
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(9999).default(0),
});

export const equipmentCategorySaveInput = equipmentCategoryInput.extend({
  id: id.optional(),
  version: z.number().int().positive("类别版本无效").optional(),
}).superRefine((data, ctx) => {
  if (Boolean(data.id) !== Boolean(data.version)) {
    ctx.addIssue({ code: "custom", path: ["version"], message: "修改类别时必须提供版本" });
  }
});

export const equipmentRegistration = z.object({
  tag: equipmentTag,
  name: z.string().trim().min(1, "请填写设备名称").max(80, "设备名称最多八十字"),
  categoryId: id,
  custodyMode: equipmentCustodyModeSchema,
  responsibleUserId: id.optional(),
  department: optionalField,
  model: optionalField,
  serial: optionalField,
  location: z.string().trim().min(1, "请填写设备的归还库位").max(100, "库位最多一百字"),
  accessories: z.array(z.string().trim().min(1).max(60, "每项配件最多六十字"))
    .max(20, "最多登记二十项配件"),
  purchaseDate: optionalCalendarDate,
  purchasePriceCents: optionalMoneyCents,
  supplier: optionalField,
  purchaseReference: optionalField,
  warrantyExpiresOn: optionalCalendarDate,
  usefulLifeMonths: optionalUsefulLifeMonths,
  residualRateBps: optionalResidualRateBps,
  verified: z.boolean(),
}).superRefine((data, ctx) => {
  if (data.custodyMode === "FIXED" && !data.responsibleUserId) {
    ctx.addIssue({ code: "custom", path: ["responsibleUserId"], message: "固定在用设备必须选择责任管理员" });
  }
  if (data.purchaseDate && data.warrantyExpiresOn && data.warrantyExpiresOn < data.purchaseDate) {
    ctx.addIssue({ code: "custom", path: ["warrantyExpiresOn"], message: "保修截止日期不能早于购置日期" });
  }
});

const nullableOptionalField = z.string().trim().max(100, "字段最多一百字").nullable().optional();
const nullableCalendarDate = z.string().trim().refine(isCalendarDate, "日期无效").nullable().optional();

export const equipmentMetadataUpdate = z.object({
  ...versionedAsset,
  name: z.string().trim().min(1, "请填写设备名称").max(80, "设备名称最多八十字").optional(),
  categoryId: id.optional(),
  custodyMode: equipmentCustodyModeSchema.optional(),
  responsibleUserId: id.nullable().optional(),
  department: nullableOptionalField,
  model: nullableOptionalField,
  serial: nullableOptionalField,
  location: z.string().trim().min(1, "请填写设备的归还库位").max(100, "库位最多一百字").optional(),
  accessories: z.array(z.string().trim().min(1).max(60, "每项配件最多六十字"))
    .max(20, "最多登记二十项配件").optional(),
  purchaseDate: nullableCalendarDate,
  purchasePriceCents: optionalMoneyCents.nullable(),
  supplier: nullableOptionalField,
  purchaseReference: nullableOptionalField,
  warrantyExpiresOn: nullableCalendarDate,
  usefulLifeMonths: optionalUsefulLifeMonths.nullable(),
  residualRateBps: optionalResidualRateBps.nullable(),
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

export const equipmentLoanRequestInput = z.object({
  ...versionedAsset,
  purpose: z.string().trim().min(2, "请填写借用用途").max(400, "借用用途最多四百字"),
  dueOn: z.string().trim().refine(isCalendarDate, "归还日期无效"),
}).superRefine((data, ctx) => {
  if (dateOnly(data.dueOn) < equipmentToday()) {
    ctx.addIssue({ code: "custom", path: ["dueOn"], message: "归还日期不能早于今天" });
  }
});

export const equipmentLoanDecisionInput = z.object({
  requestId: id,
  outcome: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().max(400, "说明最多四百字").optional(),
}).superRefine((data, ctx) => {
  if (data.outcome === "REJECTED" && !data.note) {
    ctx.addIssue({ code: "custom", path: ["note"], message: "请填写不批准原因" });
  }
});

export const equipmentRequestCancelInput = z.object({ requestId: id });

export const equipmentLossDecisionInput = z.object({
  caseId: id,
  lossType: z.enum(["LOST", "STOLEN", "OTHER"]),
  lastSeenLocation: optionalField,
  resolution: z.enum([
    "NO_LIABILITY", "REPAIR_OR_REPLACE", "WARRANTY_OR_INSURANCE", "COMPENSATION", "WRITE_OFF",
  ]),
  resolutionNote: z.string().trim().min(1, "请填写处理说明").max(1000, "处理说明最多一千字"),
  compensationAmountCents: optionalMoneyCents,
  bookNetValueCents: optionalMoneyCents,
}).superRefine((data, ctx) => {
  if (data.resolution === "COMPENSATION" && data.compensationAmountCents === undefined) {
    ctx.addIssue({ code: "custom", path: ["compensationAmountCents"], message: "协商赔偿必须填写处理金额" });
  }
});

export const equipmentListInput = z.object({
  view: z.enum(["all", "pending", "exceptions", "overdue", "loss", "offboarding"]).default("all"),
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

export function normalizeEquipmentCategoryName(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function utcCalendarDate(value: string | Date) {
  if (typeof value === "string") {
    const normalized = value.slice(0, 10);
    if (!isCalendarDate(normalized)) return null;
    return new Date(`${normalized}T00:00:00.000Z`);
  }
  if (!Number.isFinite(value.valueOf())) return null;
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

function completeCalendarMonths(from: Date, to: Date) {
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 +
    (to.getUTCMonth() - from.getUTCMonth());
  if (to.getUTCDate() < from.getUTCDate()) months -= 1;
  return Math.max(0, months);
}

export function equipmentReferenceValueCents(input: {
  purchasePriceCents: number | null | undefined;
  purchaseDate: string | Date | null | undefined;
  usefulLifeMonths: number | null | undefined;
  residualRateBps?: number | null;
  asOf: string | Date;
}) {
  const { purchasePriceCents, purchaseDate, usefulLifeMonths, asOf } = input;
  const residualRateBps = input.residualRateBps ?? 0;
  if (
    purchasePriceCents == null || !Number.isInteger(purchasePriceCents) || purchasePriceCents < 0 ||
    purchaseDate == null || usefulLifeMonths == null || !Number.isInteger(usefulLifeMonths) ||
    usefulLifeMonths <= 0 || !Number.isInteger(residualRateBps) ||
    residualRateBps < 0 || residualRateBps > 10_000
  ) return null;
  const purchased = utcCalendarDate(purchaseDate);
  const current = utcCalendarDate(asOf);
  if (!purchased || !current) return null;
  const residual = Math.round(purchasePriceCents * residualRateBps / 10_000);
  const usedMonths = Math.min(completeCalendarMonths(purchased, current), usefulLifeMonths);
  const remainingMonths = usefulLifeMonths - usedMonths;
  return residual + Math.round((purchasePriceCents - residual) * remainingMonths / usefulLifeMonths);
}
