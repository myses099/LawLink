import { describe, expect, it } from "vitest";
import {
  DIAL_SETUP_FAILURE_CODES,
  dialSetupFailureGuidance,
  isDialSetupFailureCode,
} from "@/lib/crm/dialer/setup-failure";

describe("外呼电话启动失败安全提示", () => {
  it("仅允许已知的电话启动失败码进入 fencing 与桌面告警", () => {
    expect(DIAL_SETUP_FAILURE_CODES).toEqual([
      "SYSTEM_DIALER_NOT_OPENED",
      "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
      "LINE_BUSY",
      "DEFAULT_CALL_ACCOUNT_REQUIRED",
      "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
      "CALL_PERMISSION_REQUIRED",
      "NO_DIALER_HANDLER",
    ]);
    for (const code of DIAL_SETUP_FAILURE_CODES) {
      expect(isDialSetupFailureCode(code)).toBe(true);
    }
    expect(isDialSetupFailureCode("DIAL_FAILED")).toBe(false);
    expect(isDialSetupFailureCode(null)).toBe(false);
  });

  it.each([
    [
      "SYSTEM_DIALER_NOT_OPENED",
      "后台弹出界面",
    ],
    [
      "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
      "全屏通知",
    ],
    ["LINE_BUSY", "结束现有通话后再继续"],
    ["DEFAULT_CALL_ACCOUNT_REQUIRED", "设置默认拨号卡"],
    ["FULL_SCREEN_INTENT_PERMISSION_REQUIRED", "通知权限"],
    ["CALL_PERMISSION_REQUIRED", "电话权限"],
    ["NO_DIALER_HANDLER", "系统电话应用"],
  ])("%s 提供明确处理指引", (code, expected) => {
    expect(dialSetupFailureGuidance(code)?.detail).toContain(expected);
  });
});
