// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208150000_crm_pool_capacity_3000/migration.sql",
);

const field = (name: string) =>
  Prisma.dmmf.datamodel.models
    .find((model) => model.name === "LeadPoolRule")
    ?.fields.find((item) => item.name === name);

describe("公海容量 3000 迁移", () => {
  it("Prisma 默认值与线上业务规则一致", () => {
    expect(field("maxActiveLeads")).toMatchObject({
      isRequired: false,
      default: 3000,
    });
    expect(field("dailySelfClaimLimit")).toMatchObject({
      isRequired: false,
      default: 1000,
    });
  });

  it("迁移放宽约束并写入当前规则值", async () => {
    const sql = (
      await fs.readFile(migrationPath, "utf8")
    ).replace(/\s+/g, " ");

    for (const fragment of [
      `DROP CONSTRAINT "LeadPoolRule_max_active_leads_range"`,
      `CHECK ("maxActiveLeads" IS NULL OR "maxActiveLeads" BETWEEN 1 AND 3000)`,
      `ALTER COLUMN "maxActiveLeads" SET DEFAULT 3000`,
      `ALTER COLUMN "dailySelfClaimLimit" SET DEFAULT 1000`,
      `"maxActiveLeads" = 3000`,
      `"dailySelfClaimLimit" = 1000`,
      `"version" = "version" + 1`,
    ]) {
      expect(sql).toContain(fragment);
    }
  });
});
