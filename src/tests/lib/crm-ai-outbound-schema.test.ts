// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const model = (name: string) =>
  Prisma.dmmf.datamodel.models.find((item) => item.name === name);

const field = (modelName: string, fieldName: string) =>
  model(modelName)?.fields.find((item) => item.name === fieldName);

const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261210190000_ai_outbound_integration/migration.sql",
);

describe("AI 外呼接入 Prisma 契约", () => {
  it("保存幂等的通话音视频索引和导入结果", () => {
    expect(model("AiOutboundLeadRecord")).toBeDefined();
    expect(
      model("AiOutboundLeadRecord")?.fields.map((item) => item.name),
    ).toEqual(
      expect.arrayContaining([
        "id",
        "provider",
        "externalTaskId",
        "externalRecordId",
        "externalTaskName",
        "phoneKey",
        "phoneLast4",
        "intentLevel",
        "intentionTag",
        "summary",
        "tags",
        "callStartedAt",
        "callAnsweredAt",
        "durationMs",
        "status",
        "clientId",
        "salesLeadId",
        "activityId",
        "failureCode",
        "failureMessage",
        "importedAt",
        "createdAt",
        "updatedAt",
      ]),
    );
    expect(
      Prisma.dmmf.datamodel.enums
        .find((item) => item.name === "AiOutboundLeadStatus")
        ?.values.map((item) => item.name),
    ).toEqual(["PENDING", "IMPORTED", "SKIPPED", "FAILED"]);
  });

  it("provider + externalRecordId 唯一，且关联客户/线索/活动", () => {
    expect(model("AiOutboundLeadRecord")?.uniqueIndexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fields: ["provider", "externalRecordId"],
        }),
      ]),
    );
    expect(field("AiOutboundLeadRecord", "client")).toMatchObject({
      relationFromFields: ["clientId"],
      relationOnDelete: "SetNull",
    });
    expect(field("AiOutboundLeadRecord", "salesLead")).toMatchObject({
      relationFromFields: ["salesLeadId"],
      relationOnDelete: "SetNull",
    });
    expect(field("AiOutboundLeadRecord", "activity")).toMatchObject({
      relationFromFields: ["activityId"],
      relationOnDelete: "SetNull",
    });
  });

  it("不持久化原始手机号、录音或逐字稿", () => {
    const fields = model("AiOutboundLeadRecord")?.fields.map(
      (item) => item.name,
    );
    expect(fields).not.toContain("phone");
    expect(fields).not.toContain("recordingUrl");
    expect(fields).not.toContain("transcript");
    expect(field("AiOutboundLeadRecord", "phoneKey")).toMatchObject({
      isRequired: true,
      type: "String",
    });
    expect(field("AiOutboundLeadRecord", "phoneLast4")).toMatchObject({
      isRequired: true,
      type: "String",
    });
  });

  it("迁移创建枚举、表、唯一索引和关联外键", async () => {
    const sql = await fs.readFile(migrationPath, "utf8");
    expect(sql).toContain(
      'CREATE TYPE "AiOutboundLeadStatus" AS ENUM',
    );
    expect(sql).toContain('CREATE TABLE "AiOutboundLeadRecord"');
    expect(sql).toContain(
      'CREATE UNIQUE INDEX "AiOutboundLeadRecord_provider_externalRecordId_key"',
    );
    expect(sql).toContain(
      'CONSTRAINT "AiOutboundLeadRecord_clientId_fkey"',
    );
    expect(sql).toContain(
      'CONSTRAINT "AiOutboundLeadRecord_salesLeadId_fkey"',
    );
    expect(sql).toContain(
      'CONSTRAINT "AiOutboundLeadRecord_activityId_fkey"',
    );
    expect(sql).not.toMatch(/"phone"\s+TEXT/);
    expect(sql).not.toMatch(/"recordingUrl"\s+TEXT/);
    expect(sql).not.toMatch(/"transcript"\s+TEXT/);
  });
});
