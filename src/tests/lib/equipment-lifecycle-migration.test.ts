import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261218120000_equipment_office_lifecycle/migration.sql",
);

function migration() {
  return fs.readFileSync(migrationPath, "utf8");
}

describe("办公设备生命周期迁移契约", () => {
  it("预置网络、会议、办公和生活电器类别并迁移旧分类", () => {
    const sql = migration();
    for (const name of [
      "工作手机", "耳机套装", "路由器", "交换机", "智能音箱",
      "投影仪", "咖啡机", "热水器", "冰箱", "微波炉",
    ]) {
      expect(sql).toContain(`'${name}'`);
    }
    expect(sql).toContain("PHONE");
    expect(sql).toContain("HEADSET");
    expect(sql).toContain("OTHER");
    expect(sql).toContain('ALTER TABLE "EquipmentAsset" DROP COLUMN "category"');
    expect(sql).toContain('DROP TYPE "EquipmentCategory"');
  });

  it("设备保存保管方式、固定责任人和采购字段", () => {
    const sql = migration();
    expect(sql).toContain('ADD COLUMN "categoryId" TEXT');
    expect(sql).toContain('ADD COLUMN "custodyMode" "EquipmentCustodyMode"');
    expect(sql).toContain('ADD COLUMN "responsibleUserId" TEXT');
    expect(sql).toContain('ADD COLUMN "purchasePriceCents" INTEGER');
    expect(sql).toContain('ADD COLUMN "warrantyExpiresOn" DATE');
    expect(sql).toContain('ADD COLUMN "residualRateBps" INTEGER');
  });

  it("借用申请与丢失事件具有单活动记录约束", () => {
    const sql = migration();
    expect(sql).toContain('CREATE TABLE "EquipmentRequest"');
    expect(sql).toContain('CREATE TABLE "EquipmentLossCase"');
    expect(sql).toContain('"EquipmentRequest_one_active_per_asset"');
    expect(sql).toMatch(/"state" IN \('PENDING', 'APPROVED'\)/);
    expect(sql).toContain('"EquipmentLossCase_one_open_per_asset"');
    expect(sql).toContain("WHERE \"status\" = 'OPEN'");
  });
});
