// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208141000_crm_pool_safeguards/migration.sql",
);

const field = (name: string) =>
  Prisma.dmmf.datamodel.models
    .find((model) => model.name === "LeadPoolRule")
    ?.fields.find((item) => item.name === name);

describe("公海保护规则迁移", () => {
  it("Prisma 字段默认值与已确认规则一致", () => {
    expect(field("maxActiveLeads")).toMatchObject({
      isRequired: false,
      default: 3000,
    });
    expect(field("maxOwnershipDays")).toMatchObject({
      isRequired: false,
      default: 60,
    });
    expect(field("dailySelfClaimLimit")).toMatchObject({
      isRequired: false,
      default: 1000,
    });
    expect(field("claimCooldownHours")).toMatchObject({
      isRequired: true,
      default: 24,
    });
    expect(field("maxFutureFollowUpDays")).toMatchObject({
      isRequired: true,
      default: 30,
    });
  });

  it("迁移保留可空无限制语义并写入业务边界", async () => {
    const sql = (
      await fs.readFile(migrationPath, "utf8")
    ).replace(/\s+/g, " ");

    for (const fragment of [
      `ADD COLUMN "maxOwnershipDays" INTEGER DEFAULT 60`,
      `ADD COLUMN "dailySelfClaimLimit" INTEGER DEFAULT 50`,
      `ADD COLUMN "claimCooldownHours" INTEGER NOT NULL DEFAULT 24`,
      `ADD COLUMN "maxFutureFollowUpDays" INTEGER NOT NULL DEFAULT 30`,
      `SET "maxActiveLeads" = COALESCE("maxActiveLeads", 300)`,
      `ALTER COLUMN "maxActiveLeads" SET DEFAULT 300`,
      `CHECK ("maxOwnershipDays" IS NULL OR "maxOwnershipDays" BETWEEN 1 AND 3650)`,
      `CHECK ("dailySelfClaimLimit" IS NULL OR "dailySelfClaimLimit" BETWEEN 1 AND 1000)`,
      `CHECK ("claimCooldownHours" BETWEEN 0 AND 8760)`,
      `CHECK ("maxFutureFollowUpDays" BETWEEN 1 AND 365)`,
    ]) {
      expect(sql).toContain(fragment);
    }
  });
});
