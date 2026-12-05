// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import {
  CRM_DIAL_BLOCK_REASONS,
  CRM_DIAL_BLOCK_REASON_LABELS,
  CRM_DIAL_BLOCK_SCOPES,
  CRM_DIAL_BLOCK_SCOPE_LABELS,
  CRM_DIAL_BLOCK_TYPES,
  CRM_DIAL_BLOCK_TYPE_LABELS,
  CRM_DIAL_BUSINESS_RESULTS,
  CRM_DIAL_BUSINESS_RESULT_LABELS,
  CRM_DIAL_COMMAND_STATUSES,
  CRM_DIAL_COMMAND_STATUS_LABELS,
  CRM_DIAL_SESSION_STATUSES,
  CRM_DIAL_SESSION_STATUS_LABELS,
  CRM_DIAL_TECHNICAL_RESULTS,
  CRM_DIAL_TECHNICAL_RESULT_LABELS,
  CRM_PHONE_TYPES,
  CRM_PHONE_TYPE_LABELS,
} from "@/lib/crm/dialer/constants";
import {
  classifyDialPhone,
  deriveDialPhoneKey,
} from "@/lib/crm/dialer/phone";

describe("外呼领域常量", () => {
  it("定义会话、指令、技术结果、业务结果与禁呼枚举", () => {
    expect(CRM_PHONE_TYPES).toEqual(["MOBILE", "LANDLINE", "UNKNOWN"]);
    expect(CRM_DIAL_SESSION_STATUSES).toEqual([
      "ACTIVE",
      "PAUSED",
      "PAUSED_WECHAT",
      "ENDED",
    ]);
    expect(CRM_DIAL_COMMAND_STATUSES).toEqual([
      "PENDING",
      "RECEIVED",
      "DIALING",
      "CALL_ENDED",
      "COMPLETED",
      "EXPIRED",
      "CANCELED",
    ]);
    expect(CRM_DIAL_TECHNICAL_RESULTS).toEqual([
      "NO_ANSWER",
      "SHORT_CALL",
      "CONNECTED",
      "FAILED",
      "UNKNOWN",
    ]);
    expect(CRM_DIAL_BUSINESS_RESULTS).toEqual([
      "WECHAT_ADDED",
      "EXPLICIT_REFUSAL",
      "COMPLAINT",
      "FOLLOW_UP",
      "NO_INTENT",
      "OTHER",
    ]);
    expect(CRM_DIAL_BLOCK_SCOPES).toEqual(["PHONE", "COMPANY"]);
    expect(CRM_DIAL_BLOCK_TYPES).toEqual(["TEMPORARY", "PERMANENT"]);
    expect(CRM_DIAL_BLOCK_REASONS).toEqual([
      "WECHAT_ADDED",
      "EXPLICIT_REFUSAL",
      "COMPLAINT",
      "INTAKE_EXISTS",
      "CASE_EXISTS",
      "DEAL_WON",
      "DATA_ERROR",
    ]);
  });

  it("为每个领域值提供中文展示标签", () => {
    expect(CRM_PHONE_TYPE_LABELS).toEqual({
      MOBILE: "手机",
      LANDLINE: "座机",
      UNKNOWN: "未知",
    });
    expect(CRM_DIAL_SESSION_STATUS_LABELS).toEqual({
      ACTIVE: "外呼中",
      PAUSED: "已暂停",
      PAUSED_WECHAT: "等待微信处理",
      ENDED: "已结束",
    });
    expect(CRM_DIAL_COMMAND_STATUS_LABELS).toEqual({
      PENDING: "等待领取",
      RECEIVED: "已领取",
      DIALING: "拨号中",
      CALL_ENDED: "通话结束",
      COMPLETED: "已完成",
      EXPIRED: "已过期",
      CANCELED: "已取消",
    });
    expect(CRM_DIAL_TECHNICAL_RESULT_LABELS).toEqual({
      NO_ANSWER: "未接",
      SHORT_CALL: "短通话",
      CONNECTED: "已接通",
      FAILED: "拨号失败",
      UNKNOWN: "结果未知",
    });
    expect(CRM_DIAL_BUSINESS_RESULT_LABELS).toEqual({
      WECHAT_ADDED: "已加微信",
      EXPLICIT_REFUSAL: "客户明确拒绝",
      COMPLAINT: "客户投诉",
      FOLLOW_UP: "继续跟进",
      NO_INTENT: "无成交意向",
      OTHER: "其他结果",
    });
    expect(CRM_DIAL_BLOCK_SCOPE_LABELS).toEqual({
      PHONE: "手机号",
      COMPANY: "企业",
    });
    expect(CRM_DIAL_BLOCK_TYPE_LABELS).toEqual({
      TEMPORARY: "临时停呼",
      PERMANENT: "永久禁呼",
    });
    expect(CRM_DIAL_BLOCK_REASON_LABELS).toEqual({
      WECHAT_ADDED: "已加微信",
      EXPLICIT_REFUSAL: "明确拒绝",
      COMPLAINT: "客户投诉",
      INTAKE_EXISTS: "已有收案",
      CASE_EXISTS: "已有案件",
      DEAL_WON: "成交客户",
      DATA_ERROR: "数据错误",
    });
  });
});

describe("外呼号码分类", () => {
  it.each([
    "+8613800000000",
    "+86 138 0000 0000",
    "13800000000",
    "138-0000-0000",
    "＋８６ １３８ ００００ ００００",
    "13800000000 ext 123",
  ])("识别中国手机号：%s", (input) => {
    expect(classifyDialPhone(input)).toBe("MOBILE");
  });

  it.each([
    "010-12345678",
    "+86 10 1234 5678",
    "0755-12345678",
    "+86 755 1234 5678",
    "400-123-4567",
    "800 123 4567",
  ])("识别中国座机、客服或总机号码：%s", (input) => {
    expect(classifyDialPhone(input)).toBe("LANDLINE");
  });

  it.each([
    "",
    "1234567",
    "12345678",
    "12000000000",
    "+1 415 555 2671",
    "待确认",
  ])("无法确认中国号码类型时返回 UNKNOWN：%s", (input) => {
    expect(classifyDialPhone(input)).toBe("UNKNOWN");
  });

  it("空值返回 UNKNOWN", () => {
    expect(classifyDialPhone(null)).toBe("UNKNOWN");
    expect(classifyDialPhone(undefined)).toBe("UNKNOWN");
  });
});

describe("外呼号码隐私键", () => {
  beforeAll(() => {
    process.env.STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
      "base64",
    );
  });

  it("归一化等价号码和扩展号得到稳定 HMAC", () => {
    const key = deriveDialPhoneKey("+86 138 0000 0000");

    expect(key).toBe(deriveDialPhoneKey("138-0000-0000"));
    expect(key).toBe(deriveDialPhoneKey("13800000000 ext 123"));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toContain("13800000000");
  });

  it.each([
    ["010-1234-5678", "+86 10 1234 5678"],
    ["0755-1234-5678", "+86 755 1234 5678"],
    ["021-12345678", "+86 21 1234 5678"],
  ])("区号座机在不同存储形式下得到同一隐私键：%s", (local, international) => {
    const localKey = deriveDialPhoneKey(local);

    expect(localKey).not.toBeNull();
    expect(localKey).toBe(deriveDialPhoneKey(international));
  });

  it("无效号码不生成隐私键", () => {
    expect(deriveDialPhoneKey("待确认")).toBeNull();
    expect(deriveDialPhoneKey(null)).toBeNull();
  });

  it.each(["1234567", "12345678"])(
    "裸本地座机缺少唯一归属时不生成永久键：%s",
    (number) => {
      expect(deriveDialPhoneKey(number)).toBeNull();
    },
  );

  it.each(["400-123-4567", "800 123 4567"])(
    "完整服务号码可以生成永久键：%s",
    (number) => {
      expect(deriveDialPhoneKey(number)).not.toBeNull();
    },
  );
});
