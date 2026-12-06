// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import {
  classifyEnterpriseBridgeCandidate,
  normalizeBridgeQuery,
} from "@/server/crm/enterprise-pool-bridge-core";

describe("企业档案转公海候选", () => {
  it("识别 18 位统一社会信用代码查询", () => {
    expect(normalizeBridgeQuery(" 91330100MA2B000001 ")).toEqual({
      text: null,
      usccBlind: expect.any(String),
    });
  });

  it("永久禁呼企业不进入候选", () => {
    expect(
      classifyEnterpriseBridgeCandidate({
        phones: ["13800138000"],
        blockedPhoneKeys: new Set([
          deriveDialPhoneKey("13800138000")!,
        ]),
      }),
    ).toEqual({ eligible: false, reason: "PERMANENT_BLOCK" });
  });

  it("普通企业可进入候选", () => {
    expect(
      classifyEnterpriseBridgeCandidate({
        phones: ["13800138000"],
        blockedPhoneKeys: new Set(),
      }),
    ).toEqual({ eligible: true, reason: null });
  });
});
