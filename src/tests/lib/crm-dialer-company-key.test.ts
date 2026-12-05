// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import { deriveDialCompanyKey } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";

describe("企业隐私键", () => {
  beforeAll(() => {
    process.env.STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString(
      "base64",
    );
  });

  it("统一社会信用代码盲索引优先于客户 ID", () => {
    const fromFirstClient = deriveDialCompanyKey({
      unifiedSocialCreditCodeBlind: " 91440300abcdef ",
      clientId: "client-a",
    });
    const fromSecondClient = deriveDialCompanyKey({
      unifiedSocialCreditCodeBlind: "91440300ABCDEF",
      clientId: "client-b",
    });
    const clientOnly = deriveDialCompanyKey({ clientId: "client-a" });

    expect(fromFirstClient).toBe(fromSecondClient);
    expect(fromFirstClient).not.toBe(clientOnly);
  });

  it("没有信用代码盲索引时稳定回退到客户 ID", () => {
    expect(deriveDialCompanyKey({ clientId: " client-a " })).toBe(
      deriveDialCompanyKey({ clientId: "client-a" }),
    );
    expect(
      deriveDialCompanyKey({
        unifiedSocialCreditCodeBlind: "   ",
        clientId: "client-a",
      }),
    ).toBe(deriveDialCompanyKey({ clientId: "client-a" }));
  });

  it("企业名称不参与永久键，只有精确 ID 才能改变回退键", () => {
    const sourceWithOneName = {
      clientId: "client-a",
      companyName: "甲公司",
    };
    const sourceWithAnotherName = {
      clientId: "client-a",
      companyName: "名称相似的另一家公司",
    };

    expect(deriveDialCompanyKey(sourceWithOneName)).toBe(
      deriveDialCompanyKey(sourceWithAnotherName),
    );
    expect(deriveDialCompanyKey({ clientId: "client-b" })).not.toBe(
      deriveDialCompanyKey(sourceWithOneName),
    );
  });

  it("输出稳定小写 HMAC，并对电话、信用代码、客户 ID 使用独立域", () => {
    const sharedValue = "13800000000";
    const phoneKey = deriveDialPhoneKey(sharedValue);
    const creditCodeKey = deriveDialCompanyKey({
      unifiedSocialCreditCodeBlind: sharedValue,
    });
    const clientIdKey = deriveDialCompanyKey({ clientId: sharedValue });

    expect(creditCodeKey).toMatch(/^[0-9a-f]{64}$/);
    expect(creditCodeKey).not.toContain(sharedValue);
    expect(phoneKey).not.toBe(creditCodeKey);
    expect(creditCodeKey).not.toBe(clientIdKey);
  });

  it("信用代码盲索引和客户 ID 都缺失时拒绝生成永久键", () => {
    expect(() => deriveDialCompanyKey({})).toThrow(
      "统一社会信用代码盲索引或客户 ID",
    );
    expect(() =>
      deriveDialCompanyKey({
        unifiedSocialCreditCodeBlind: "",
        clientId: "   ",
      }),
    ).toThrow("统一社会信用代码盲索引或客户 ID");
  });
});
