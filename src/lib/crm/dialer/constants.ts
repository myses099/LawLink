export const CRM_PHONE_TYPES = [
  "MOBILE",
  "LANDLINE",
  "UNKNOWN",
] as const;
export type CrmPhoneType = (typeof CRM_PHONE_TYPES)[number];

export const CRM_PHONE_TYPE_LABELS: Record<CrmPhoneType, string> = {
  MOBILE: "手机",
  LANDLINE: "座机",
  UNKNOWN: "未知",
};

export const CRM_DIAL_SESSION_STATUSES = [
  "ACTIVE",
  "PAUSED",
  "PAUSED_WECHAT",
  "ENDED",
] as const;
export type CrmDialSessionStatus =
  (typeof CRM_DIAL_SESSION_STATUSES)[number];

export const CRM_DIAL_SESSION_STATUS_LABELS: Record<
  CrmDialSessionStatus,
  string
> = {
  ACTIVE: "外呼中",
  PAUSED: "已暂停",
  PAUSED_WECHAT: "等待微信处理",
  ENDED: "已结束",
};

export const CRM_DIAL_COMMAND_STATUSES = [
  "PENDING",
  "RECEIVED",
  "DIALING",
  "CALL_ENDED",
  "COMPLETED",
  "EXPIRED",
  "CANCELED",
] as const;
export type CrmDialCommandStatus =
  (typeof CRM_DIAL_COMMAND_STATUSES)[number];

export const CRM_DIAL_COMMAND_STATUS_LABELS: Record<
  CrmDialCommandStatus,
  string
> = {
  PENDING: "等待领取",
  RECEIVED: "已领取",
  DIALING: "拨号中",
  CALL_ENDED: "通话结束",
  COMPLETED: "已完成",
  EXPIRED: "已过期",
  CANCELED: "已取消",
};

export const CRM_DIAL_TECHNICAL_RESULTS = [
  "NO_ANSWER",
  "SHORT_CALL",
  "CONNECTED",
  "FAILED",
  "UNKNOWN",
] as const;
export type CrmDialTechnicalResult =
  (typeof CRM_DIAL_TECHNICAL_RESULTS)[number];

export const CRM_DIAL_TECHNICAL_RESULT_LABELS: Record<
  CrmDialTechnicalResult,
  string
> = {
  NO_ANSWER: "未接",
  SHORT_CALL: "短通话",
  CONNECTED: "已接通",
  FAILED: "拨号失败",
  UNKNOWN: "结果未知",
};

export const CRM_DIAL_BUSINESS_RESULTS = [
  "WECHAT_ADDED",
  "EXPLICIT_REFUSAL",
  "COMPLAINT",
  "FOLLOW_UP",
  "NO_INTENT",
  "OTHER",
] as const;
export type CrmDialBusinessResult =
  (typeof CRM_DIAL_BUSINESS_RESULTS)[number];

export const CRM_DIAL_BUSINESS_RESULT_LABELS: Record<
  CrmDialBusinessResult,
  string
> = {
  WECHAT_ADDED: "已加微信",
  EXPLICIT_REFUSAL: "客户明确拒绝",
  COMPLAINT: "客户投诉",
  FOLLOW_UP: "继续跟进",
  NO_INTENT: "无成交意向",
  OTHER: "其他结果",
};

export const CRM_DIAL_BLOCK_SCOPES = ["PHONE", "COMPANY"] as const;
export type CrmDialBlockScope =
  (typeof CRM_DIAL_BLOCK_SCOPES)[number];

export const CRM_DIAL_BLOCK_SCOPE_LABELS: Record<
  CrmDialBlockScope,
  string
> = {
  PHONE: "手机号",
  COMPANY: "企业",
};

export const CRM_DIAL_BLOCK_TYPES = [
  "TEMPORARY",
  "PERMANENT",
] as const;
export type CrmDialBlockType =
  (typeof CRM_DIAL_BLOCK_TYPES)[number];

export const CRM_DIAL_BLOCK_TYPE_LABELS: Record<
  CrmDialBlockType,
  string
> = {
  TEMPORARY: "临时停呼",
  PERMANENT: "永久禁呼",
};

export const CRM_DIAL_BLOCK_REASONS = [
  "WECHAT_ADDED",
  "EXPLICIT_REFUSAL",
  "COMPLAINT",
  "INTAKE_EXISTS",
  "CASE_EXISTS",
  "DEAL_WON",
  "DATA_ERROR",
] as const;
export type CrmDialBlockReason =
  (typeof CRM_DIAL_BLOCK_REASONS)[number];

export const CRM_DIAL_BLOCK_REASON_LABELS: Record<
  CrmDialBlockReason,
  string
> = {
  WECHAT_ADDED: "已加微信",
  EXPLICIT_REFUSAL: "明确拒绝",
  COMPLAINT: "客户投诉",
  INTAKE_EXISTS: "已有收案",
  CASE_EXISTS: "已有案件",
  DEAL_WON: "成交客户",
  DATA_ERROR: "数据错误",
};
