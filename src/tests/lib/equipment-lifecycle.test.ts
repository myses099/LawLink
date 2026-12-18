import { describe, expect, it } from "vitest";
import {
  EQUIPMENT_CUSTODY_MODES,
  equipmentCategoryInput,
  equipmentLoanDecisionInput,
  equipmentLoanRequestInput,
  equipmentLossDecisionInput,
  equipmentReferenceValueCents,
  equipmentRegistration,
  normalizeEquipmentCategoryName,
} from "@/lib/equipment/workflow";

const baseRegistration = {
  tag: "PH-001",
  name: "备用手机",
  categoryId: "eqcat_phone",
  custodyMode: "LOAN" as const,
  location: "行政柜",
  accessories: ["充电器"],
  verified: true,
};

describe("设备类别与保管方式", () => {
  it("类别规范化名称会消除首尾空白并统一大小写和内部空白", () => {
    expect(normalizeEquipmentCategoryName("  无线   AP  ")).toBe("无线 ap");
  });

  it("长期配发、临时借用和固定在用是三种独立保管方式", () => {
    expect(EQUIPMENT_CUSTODY_MODES).toMatchObject({
      ASSIGNED: "长期配发",
      LOAN: "临时借用",
      FIXED: "固定在用",
    });
  });

  it("固定在用设备必须指定责任管理员", () => {
    const fixed = { ...baseRegistration, custodyMode: "FIXED" as const };
    expect(equipmentRegistration.safeParse(fixed).success).toBe(false);
    expect(
      equipmentRegistration.safeParse({ ...fixed, responsibleUserId: "user-1" }).success,
    ).toBe(true);
  });

  it("临时借用设备接受采购与使用期限资料，并拒绝无效保修日期", () => {
    expect(
      equipmentRegistration.safeParse({
        ...baseRegistration,
        purchaseDate: "2026-01-15",
        purchasePriceCents: 300_000,
        supplier: "办公设备供应商",
        purchaseReference: "PO-2026-001",
        warrantyExpiresOn: "2027-01-15",
        usefulLifeMonths: 24,
        residualRateBps: 500,
      }).success,
    ).toBe(true);
    expect(
      equipmentRegistration.safeParse({
        ...baseRegistration,
        purchaseDate: "2026-01-15",
        warrantyExpiresOn: "2025-12-31",
      }).success,
    ).toBe(false);
  });

  it("类别输入包含默认保管方式，且名称和类别组不能为空", () => {
    expect(
      equipmentCategoryInput.safeParse({
        groupName: "网络设备",
        name: "路由器",
        defaultCustodyMode: "LOAN",
      }).success,
    ).toBe(true);
    expect(
      equipmentCategoryInput.safeParse({
        groupName: "",
        name: " ",
        defaultCustodyMode: "LOAN",
      }).success,
    ).toBe(false);
  });
});

describe("借用申请契约", () => {
  it("员工借用申请必须填写用途和归还日期", () => {
    const valid = equipmentLoanRequestInput.safeParse({
      assetId: "asset-1",
      version: 0,
      purpose: "项目现场测试",
      dueOn: "2026-12-20",
    });
    expect(valid.success).toBe(true);
    expect(
      equipmentLoanRequestInput.safeParse({
        assetId: "asset-1",
        version: 0,
        purpose: "项目现场测试",
      }).success,
    ).toBe(false);
  });

  it("拒绝借用申请必须说明原因", () => {
    expect(
      equipmentLoanDecisionInput.safeParse({
        requestId: "request-1",
        outcome: "REJECTED",
        note: "",
      }).success,
    ).toBe(false);
    expect(
      equipmentLoanDecisionInput.safeParse({
        requestId: "request-1",
        outcome: "REJECTED",
        note: "该设备已安排使用",
      }).success,
    ).toBe(true);
  });
});

describe("设备参考价值", () => {
  const purchase = {
    purchasePriceCents: 300_000,
    purchaseDate: "2026-01-15",
    usefulLifeMonths: 24,
    residualRateBps: 500,
  };

  it("按完整使用月份用直线法计算参考价值", () => {
    expect(
      equipmentReferenceValueCents({
        ...purchase,
        asOf: new Date("2026-09-15T00:00:00.000Z"),
      }),
    ).toBe(205_000);
  });

  it("超过使用年限后只保留预计残值", () => {
    expect(
      equipmentReferenceValueCents({
        ...purchase,
        asOf: new Date("2030-01-15T00:00:00.000Z"),
      }),
    ).toBe(15_000);
  });

  it("缺少采购日期、价格或使用年限时无法计算参考价值", () => {
    const asOf = new Date("2026-09-15T00:00:00.000Z");
    expect(equipmentReferenceValueCents({ ...purchase, purchaseDate: null, asOf })).toBeNull();
    expect(equipmentReferenceValueCents({ ...purchase, purchasePriceCents: null, asOf })).toBeNull();
    expect(equipmentReferenceValueCents({ ...purchase, usefulLifeMonths: null, asOf })).toBeNull();
  });
});

describe("丢失处理契约", () => {
  it("协商赔偿方案必须填写处理金额和说明", () => {
    expect(
      equipmentLossDecisionInput.safeParse({
        caseId: "loss-1",
        lossType: "LOST",
        resolution: "COMPENSATION",
        resolutionNote: "经管理人员与员工确认处理方案",
        compensationAmountCents: 50_000,
      }).success,
    ).toBe(true);
    expect(
      equipmentLossDecisionInput.safeParse({
        caseId: "loss-1",
        lossType: "LOST",
        resolution: "COMPENSATION",
        resolutionNote: "经管理人员与员工确认处理方案",
      }).success,
    ).toBe(false);
  });
});
