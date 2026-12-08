import { describe, expect, it } from "vitest";
import {
  collectDialerErrorSignals,
  hasDialerErrorCode,
} from "@/server/crm/dialer/error-chain";

const SERIALIZATION_CODES = new Set(["40001", "40P01"]);

describe("外呼错误链 SQLSTATE 解析", () => {
  it.each([
    "SQLSTATE 40001",
    "SQLSTATE:40001",
    "SQLSTATE=40P01",
    "Raw query failed. Code: `40001`. Message: concurrent update",
  ])("识别明确的 SQLSTATE 格式：%s", (message) => {
    const signals = collectDialerErrorSignals(
      new Error(message),
    );
    expect(
      hasDialerErrorCode(signals, SERIALIZATION_CODES),
    ).toBe(true);
  });

  it("继续识别结构化 code、sqlState 和 meta.code", () => {
    for (const error of [
      { code: "40001" },
      { sqlState: "40P01" },
      { code: "P2010", meta: { code: "40001" } },
    ]) {
      expect(
        hasDialerErrorCode(
          collectDialerErrorSignals(error),
          SERIALIZATION_CODES,
        ),
      ).toBe(true);
    }
  });

  it.each([
    "postal Code: 40001 is invalid",
    "Code: 40001",
    "SQLSTATE 40001ABC",
    "Raw query failed. Code: `40001ABC`. Message: invalid",
    "Other error. Code: `40001`",
  ])("不误识别普通消息：%s", (message) => {
    const signals = collectDialerErrorSignals(
      new Error(message),
    );
    expect(
      hasDialerErrorCode(signals, SERIALIZATION_CODES),
    ).toBe(false);
  });
});
