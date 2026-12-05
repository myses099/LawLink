// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import {
  companyAliasFromUsccBlindIndex,
  companyKeyFromClientId,
} from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";

const TEST_MASTER_KEY = Buffer.alloc(32, 0x42).toString("base64");
const FIRST_USCC_BLIND = "a".repeat(64);
const CORRECTED_USCC_BLIND = "b".repeat(64);
const GOLDEN_USCC_BLIND =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("企业稳定键与 USCC alias", () => {
  beforeAll(() => {
    process.env.STORAGE_ENCRYPTION_KEY = TEST_MASTER_KEY;
  });

  it("客户键只由 clientId 决定，补录或修正 USCC 不会改变客户键", () => {
    const clientKey = companyKeyFromClientId("client-a");
    const firstAlias = companyAliasFromUsccBlindIndex(FIRST_USCC_BLIND);
    const correctedAlias =
      companyAliasFromUsccBlindIndex(CORRECTED_USCC_BLIND);

    expect(firstAlias).not.toBe(correctedAlias);
    expect(companyKeyFromClientId(" client-a ")).toBe(clientKey);
    expect(clientKey).not.toBe(firstAlias);
    expect(clientKey).not.toBe(correctedAlias);
  });

  it("同一 USCC 盲索引规范化后为所有 Client 生成同一 alias", () => {
    const alias = companyAliasFromUsccBlindIndex(
      `  ${FIRST_USCC_BLIND.toUpperCase()}  `,
    );
    const firstClientKey = companyKeyFromClientId("client-a");
    const secondClientKey = companyKeyFromClientId("client-b");

    expect(alias).toBe(companyAliasFromUsccBlindIndex(FIRST_USCC_BLIND));
    expect(alias).toMatch(/^[0-9a-f]{64}$/);
    expect(firstClientKey).not.toBe(secondClientKey);
    expect([firstClientKey, secondClientKey]).not.toContain(alias);
  });

  it("企业名称不参与稳定键，只有精确 clientId 才能改变客户键", () => {
    const sourceWithOneName = {
      clientId: "client-a",
      companyName: "甲公司",
    };
    const sourceWithAnotherName = {
      clientId: "client-a",
      companyName: "名称相似的另一家公司",
    };

    expect(companyKeyFromClientId(sourceWithOneName.clientId)).toBe(
      companyKeyFromClientId(sourceWithAnotherName.clientId),
    );
    expect(companyKeyFromClientId("client-b")).not.toBe(
      companyKeyFromClientId(sourceWithOneName.clientId),
    );
  });

  it("电话、客户稳定键和 USCC alias 使用互不关联的域", () => {
    const sharedValue = FIRST_USCC_BLIND;
    const phoneKey = deriveDialPhoneKey("13800000000");
    const clientKey = companyKeyFromClientId(sharedValue);
    const usccAlias = companyAliasFromUsccBlindIndex(sharedValue);

    expect(phoneKey).not.toBe(clientKey);
    expect(phoneKey).not.toBe(usccAlias);
    expect(clientKey).not.toBe(usccAlias);
  });

  it("空客户 ID 和空 USCC 盲索引均拒绝派生", () => {
    expect(() => companyKeyFromClientId("   ")).toThrow("客户 ID");
    expect(() => companyAliasFromUsccBlindIndex("   ")).toThrow(
      "USCC 盲索引",
    );
  });

  it("固定测试主密钥下三类派生的 golden vector 稳定", () => {
    expect(deriveDialPhoneKey("138-0000-0000")).toBe(
      "69dac12dc3916c186303fba2ab68c4f114e78d9425bd1075ef7a94bf385b3846",
    );
    expect(companyKeyFromClientId(" client-golden-001 ")).toBe(
      "ebb313173c59f23f762654ea0208cd9c485b9a14724d4eb687f7fbfc9c19ae4c",
    );
    expect(
      companyAliasFromUsccBlindIndex(
        `  ${GOLDEN_USCC_BLIND.toUpperCase()}  `,
      ),
    ).toBe(
      "9592b37a7564674cfa06349a35e664a3cd867f59f235aecc9cfd83191def4278",
    );
  });
});
