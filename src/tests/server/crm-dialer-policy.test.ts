import { describe, expect, it } from "vitest";
import {
  mapDialPolicySettings,
} from "@/server/crm/dialer/policy";

function settingsRow() {
  return {
    enabled: true,
    timezone: "Asia/Shanghai",
    autoDialMobileOnly: true,
    workdayStartMinute: 540,
    workdayEndMinute: 1080,
    lunchStartMinute: 720,
    lunchEndMinute: 840,
    companyIntervalMinutes: 60,
    companyDistinctNumberLimit24h: 2,
    companyAttemptLimit24h: 3,
    unansweredLimit24h: 2,
    unansweredIntervalMinutes: 240,
    phoneAttemptLimit72h: 3,
    rateLimitCooldownDays: 7,
    shortCallThresholdSeconds: 10,
    connectedCooldownHours: 24,
  };
}

describe("外呼策略配置", () => {
  it("手机号专用设置被关闭时 fail closed", () => {
    expect(() =>
      mapDialPolicySettings({
        ...settingsRow(),
        autoDialMobileOnly: false,
      }),
    ).toThrow("外呼规则必须保持仅拨打手机号");
  });

  it("策略快照不保留已永久固定的手机号专用开关", () => {
    const mapped = mapDialPolicySettings(settingsRow());
    expect(mapped).not.toHaveProperty("autoDialMobileOnly");
  });
});
