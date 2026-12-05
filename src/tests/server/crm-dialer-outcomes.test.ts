import { describe, expect, it } from "vitest";
import {
  isConnectedDialResult,
} from "@/server/crm/dialer/attempts";
import {
  dialBusinessResultEffect,
} from "@/server/crm/dialer/outcomes";

describe("外呼结果映射", () => {
  const settings = {
    wechatBlockDays: 14,
    refusalBlockDays: 90,
  };

  it("已加微信停呼企业 14 天，明确拒绝停呼 90 天", () => {
    expect(
      dialBusinessResultEffect("WECHAT_ADDED", settings),
    ).toEqual({
      kind: "TEMPORARY_COMPANY",
      days: 14,
    });
    expect(
      dialBusinessResultEffect(
        "EXPLICIT_REFUSAL",
        settings,
      ),
    ).toEqual({
      kind: "TEMPORARY_COMPANY",
      days: 90,
    });
  });

  it("投诉永久停呼并结束会话，普通跟进不创建禁呼", () => {
    expect(
      dialBusinessResultEffect("COMPLAINT", settings),
    ).toEqual({
      kind: "PERMANENT_COMPANY",
    });
    expect(
      dialBusinessResultEffect("FOLLOW_UP", settings),
    ).toEqual({ kind: "NONE" });
  });

  it("只有接通结果触发客户领取，未接和短通话保持公海", () => {
    expect(isConnectedDialResult("CONNECTED")).toBe(true);
    expect(isConnectedDialResult("SHORT_CALL")).toBe(false);
  });
});
