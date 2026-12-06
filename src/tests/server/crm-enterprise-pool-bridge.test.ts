// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import {
  classifyEnterpriseBridgeCandidate,
  normalizeBridgeQuery,
  planEnterprisePoolBridgePreview,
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

  it("预览统计可转入数量、已有客户数量和永久禁呼数量", () => {
    const blockedKey = deriveDialPhoneKey("13800138000")!;
    expect(
      planEnterprisePoolBridgePreview({
        quantity: 1,
        totalUnlinkedCount: 9053,
        candidates: [
          {
            id: "enterprise-1",
            name: "甲公司",
            legalRepresentative: "张三",
            province: "浙江省",
            city: "杭州市",
            district: "西湖区",
            industry: "科技",
            registrationStatus: "存续",
            unifiedSocialCreditCodeLast4: "0001",
            phones: ["13800138000"],
          },
          {
            id: "enterprise-2",
            name: "乙公司",
            legalRepresentative: null,
            province: "浙江省",
            city: "宁波市",
            district: "鄞州区",
            industry: "贸易",
            registrationStatus: "存续",
            unifiedSocialCreditCodeLast4: "0002",
            phones: [],
          },
        ],
        blockedPhoneKeys: new Set([blockedKey]),
      }),
    ).toMatchObject({
      availableCount: 1,
      blockedCount: 1,
      linkedCustomerCount: 0,
      totalUnlinkedCount: 9053,
      sample: [
        {
          id: "enterprise-2",
          name: "乙公司",
          maskedUnifiedSocialCreditCode: "**************0002",
        },
      ],
    });
  });
});
