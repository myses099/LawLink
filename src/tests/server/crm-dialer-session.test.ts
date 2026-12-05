import { describe, expect, it } from "vitest";
import {
  transitionDialSessionStatus,
} from "@/server/crm/dialer/sessions";

describe("外呼会话状态机", () => {
  it("ACTIVE 可手动暂停，暂停会话可恢复", () => {
    expect(
      transitionDialSessionStatus("ACTIVE", "PAUSE"),
    ).toBe("PAUSED");
    expect(
      transitionDialSessionStatus("PAUSED", "RESUME"),
    ).toBe("ACTIVE");
    expect(
      transitionDialSessionStatus(
        "PAUSED_WECHAT",
        "RESUME",
      ),
    ).toBe("ACTIVE");
  });

  it("暂停与恢复操作幂等", () => {
    expect(
      transitionDialSessionStatus("PAUSED", "PAUSE"),
    ).toBe("PAUSED");
    expect(
      transitionDialSessionStatus(
        "PAUSED_WECHAT",
        "PAUSE",
      ),
    ).toBe("PAUSED_WECHAT");
    expect(
      transitionDialSessionStatus("ACTIVE", "RESUME"),
    ).toBe("ACTIVE");
  });

  it("任何未结束状态均可结束，结束后不可恢复或暂停", () => {
    expect(
      transitionDialSessionStatus("ACTIVE", "END"),
    ).toBe("ENDED");
    expect(
      transitionDialSessionStatus(
        "PAUSED_WECHAT",
        "END",
      ),
    ).toBe("ENDED");
    expect(
      transitionDialSessionStatus("ENDED", "END"),
    ).toBe("ENDED");
    expect(() =>
      transitionDialSessionStatus("ENDED", "RESUME"),
    ).toThrow("外呼会话状态不允许此操作");
    expect(() =>
      transitionDialSessionStatus("ENDED", "PAUSE"),
    ).toThrow("外呼会话状态不允许此操作");
  });
});
