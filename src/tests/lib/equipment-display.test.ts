import { describe, expect, it } from "vitest";
import {
  equipmentStateBadge,
  formatEquipmentMoney,
  formatEquipmentPercentFromBps,
} from "@/lib/equipment/display";

describe("设备展示规则", () => {
  it("固定设备在库时显示为固定在用", () => {
    expect(equipmentStateBadge("IN_STOCK", "FIXED").label).toBe("固定在用");
    expect(equipmentStateBadge("IN_STOCK", "LOAN").label).toBe("在库");
  });

  it("采购金额以元展示并保留两位小数", () => {
    expect(formatEquipmentMoney(300_000)).toContain("3,000.00");
    expect(formatEquipmentMoney(null)).toBe("未登记");
  });

  it("残值基点转换为百分比", () => {
    expect(formatEquipmentPercentFromBps(500)).toBe("5%");
    expect(formatEquipmentPercentFromBps(125)).toBe("1.25%");
    expect(formatEquipmentPercentFromBps(null)).toBe("未登记");
  });
});
