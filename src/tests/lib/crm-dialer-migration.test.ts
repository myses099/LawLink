// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const schemaPath = path.join(process.cwd(), "prisma/schema.prisma");
const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261205180000_crm_desktop_dialer/migration.sql",
);

const readOptional = async (filePath: string) => {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
};

const model = (name: string) =>
  Prisma.dmmf.datamodel.models.find((item) => item.name === name);

const field = (modelName: string, fieldName: string) =>
  model(modelName)?.fields.find((item) => item.name === fieldName);

const enumValues = (name: string) =>
  Prisma.dmmf.datamodel.enums
    .find((item) => item.name === name)
    ?.values.map((item) => item.name);

const REQUIRED_MODELS = [
  "CrmDialSettings",
  "CrmDialDevice",
  "CrmDialSession",
  "CrmDialCommand",
  "CrmDialAttempt",
  "CrmDialBlock",
  "CrmPhoneNumber",
  "CrmCompanyLease",
] as const;

describe("电脑控制安卓外呼 Prisma 迁移契约", () => {
  it("声明八个外呼模型", () => {
    expect(
      Prisma.dmmf.datamodel.models.map((item) => item.name),
    ).toEqual(expect.arrayContaining([...REQUIRED_MODELS]));
  });

  it("声明与一期状态机一致的封闭枚举", () => {
    expect(enumValues("CrmPhoneType")).toEqual([
      "MOBILE",
      "LANDLINE",
      "UNKNOWN",
    ]);
    expect(enumValues("CrmPhoneRole")).toEqual([
      "DECISION_MAKER",
      "CONTACT",
      "SWITCHBOARD",
      "OTHER",
    ]);
    expect(enumValues("CrmDialSessionStatus")).toEqual([
      "ACTIVE",
      "PAUSED",
      "PAUSED_WECHAT",
      "ENDED",
    ]);
    expect(enumValues("CrmDialCommandStatus")).toEqual([
      "PENDING",
      "RECEIVED",
      "DIALING",
      "CALL_ENDED",
      "COMPLETED",
      "EXPIRED",
      "CANCELED",
    ]);
    expect(enumValues("CrmDialTechnicalResult")).toEqual([
      "NO_ANSWER",
      "SHORT_CALL",
      "CONNECTED",
      "FAILED",
      "UNKNOWN",
    ]);
    expect(enumValues("CrmDialBusinessResult")).toEqual([
      "WECHAT_ADDED",
      "EXPLICIT_REFUSAL",
      "COMPLAINT",
      "FOLLOW_UP",
      "NO_INTENT",
      "OTHER",
    ]);
    expect(enumValues("CrmDialBlockScope")).toEqual(["PHONE", "COMPANY"]);
    expect(enumValues("CrmDialBlockType")).toEqual([
      "TEMPORARY",
      "PERMANENT",
    ]);
    expect(enumValues("CrmDialBlockReason")).toEqual([
      "WECHAT_ADDED",
      "EXPLICIT_REFUSAL",
      "COMPLAINT",
      "INTAKE_EXISTS",
      "CASE_EXISTS",
      "DEAL_WON",
      "DATA_ERROR",
    ]);
  });

  it("包含会话、指令、尝试、禁呼和号码所需关键列", () => {
    const requiredFields: Record<
      (typeof REQUIRED_MODELS)[number],
      readonly string[]
    > = {
      CrmDialSettings: [
        "id",
        "enabled",
        "timezone",
        "autoDialMobileOnly",
        "companyIntervalMinutes",
        "companyDistinctNumberLimit24h",
        "companyAttemptLimit24h",
        "unansweredLimit24h",
        "unansweredIntervalMinutes",
        "phoneAttemptLimit72h",
        "shortCallThresholdSeconds",
        "wechatPauseSeconds",
        "wechatBlockDays",
        "refusalBlockDays",
        "temporaryRefusalBlockDays",
        "connectedCooldownHours",
        "defaultFollowUpDays",
        "commandTimeoutSeconds",
        "companyLeaseSeconds",
        "sessionIdleTimeoutMinutes",
      ],
      CrmDialDevice: [
        "id",
        "userId",
        "name",
        "platform",
        "tokenHash",
        "appVersion",
        "online",
        "lastHeartbeatAt",
        "revokedAt",
      ],
      CrmDialSession: [
        "id",
        "startedById",
        "deviceId",
        "status",
        "currentCommandId",
        "processedCount",
        "connectedCount",
        "wechatCount",
        "pauseReason",
        "startedAt",
        "pausedAt",
        "endedAt",
      ],
      CrmDialCommand: [
        "id",
        "sessionId",
        "deviceId",
        "requestedById",
        "clientId",
        "salesLeadId",
        "phoneNumberId",
        "companyKey",
        "phoneKey",
        "phoneType",
        "phoneLast4",
        "status",
        "operationId",
        "expiresAt",
      ],
      CrmDialAttempt: [
        "id",
        "commandId",
        "companyKey",
        "phoneKey",
        "technicalResult",
        "businessResult",
        "startedAt",
        "endedAt",
        "durationSeconds",
        "reachedDecisionMaker",
        "operatorId",
        "resultRecordedAt",
      ],
      CrmDialBlock: [
        "id",
        "scope",
        "scopeKey",
        "type",
        "reason",
        "effectiveFrom",
        "expiresAt",
        "sourceType",
        "sourceId",
        "createdById",
        "clearedAt",
        "clearedById",
      ],
      CrmPhoneNumber: [
        "id",
        "clientId",
        "contactId",
        "companyKey",
        "phoneKey",
        "normalizedPhone",
        "phoneLast4",
        "phoneType",
        "role",
        "source",
        "sourceConfidence",
        "isPrimary",
        "autoDialAllowed",
        "active",
      ],
      CrmCompanyLease: [
        "id",
        "companyKey",
        "sessionId",
        "commandId",
        "expiresAt",
      ],
    };

    for (const [modelName, expectedFields] of Object.entries(
      requiredFields,
    )) {
      expect(model(modelName)?.fields.map((item) => item.name)).toEqual(
        expect.arrayContaining([...expectedFields]),
      );
    }
  });

  it("数据库唯一约束覆盖企业锁、指令尝试、禁呼和设备令牌", () => {
    expect(field("CrmDevice", "tokenHash")).toBeUndefined();
    expect(field("CrmDialDevice", "tokenHash")?.isUnique).toBe(true);
    expect(field("CrmDialCommand", "operationId")?.isUnique).toBe(true);
    expect(field("CrmDialAttempt", "commandId")?.isUnique).toBe(true);
    expect(field("CrmCompanyLease", "companyKey")?.isUnique).toBe(true);
    expect(field("CrmPhoneNumber", "phoneKey")?.isUnique).toBe(false);
    expect(model("CrmDialBlock")?.uniqueFields).toContainEqual([
      "scope",
      "scopeKey",
      "reason",
    ]);
    expect(model("CrmPhoneNumber")?.uniqueFields).toContainEqual([
      "clientId",
      "phoneKey",
    ]);
  });

  it("migration 使用计划中的表名和关键唯一索引", async () => {
    const sql = await readOptional(migrationPath);

    for (const tableName of REQUIRED_MODELS) {
      expect(sql).toContain(`CREATE TABLE "${tableName}" (`);
    }
    for (const indexName of [
      "CrmDialDevice_tokenHash_key",
      "CrmDialCommand_operationId_key",
      "CrmDialAttempt_commandId_key",
      "CrmDialBlock_scope_scopeKey_reason_key",
      "CrmPhoneNumber_clientId_phoneKey_key",
      "CrmCompanyLease_companyKey_key",
    ]) {
      expect(sql).toContain(`CREATE UNIQUE INDEX "${indexName}"`);
    }
  });

  it("migration 为设备投递和号码候选提供可执行索引", async () => {
    const sql = await readOptional(migrationPath);

    for (const indexName of [
      "CrmDialCommand_deviceId_status_expiresAt_idx",
      "CrmDialCommand_sessionId_status_idx",
      "CrmDialBlock_scope_scopeKey_type_expiresAt_idx",
      "CrmDialAttempt_companyKey_startedAt_idx",
      "CrmDialAttempt_phoneKey_startedAt_idx",
      "CrmPhoneNumber_clientId_autoDialAllowed_phoneType_active_idx",
    ]) {
      expect(sql).toContain(`CREATE INDEX "${indexName}"`);
    }
  });

  it("migration 插入已确认的单例默认规则", async () => {
    const sql = await readOptional(migrationPath);
    const compact = sql.replace(/\s+/g, " ");

    expect(compact).toContain(
      `CONSTRAINT "CrmDialSettings_singleton" CHECK ("id" = 'default')`,
    );
    expect(compact).toContain(
      `INSERT INTO "CrmDialSettings" ("id", "enabled", "timezone", "autoDialMobileOnly", "workdayStartMinute", "workdayEndMinute", "lunchStartMinute", "lunchEndMinute", "companyIntervalMinutes", "companyDistinctNumberLimit24h", "companyAttemptLimit24h", "unansweredLimit24h", "unansweredIntervalMinutes", "phoneAttemptLimit72h", "rateLimitCooldownDays", "shortCallThresholdSeconds", "wechatPauseSeconds", "wechatBlockDays", "refusalBlockDays", "temporaryRefusalBlockDays", "connectedCooldownHours", "defaultFollowUpDays", "commandTimeoutSeconds", "companyLeaseSeconds", "sessionIdleTimeoutMinutes") VALUES ('default', true, 'Asia/Shanghai', true, 540, 1080, 720, 840, 60, 2, 3, 2, 240, 3, 7, 10, 60, 14, 90, 30, 24, 3, 30, 180, 30) ON CONFLICT ("id") DO NOTHING;`,
    );
  });

  it("Prisma 默认值与单例迁移规则一致", () => {
    const defaults = [
      ["enabled", true],
      ["timezone", "Asia/Shanghai"],
      ["autoDialMobileOnly", true],
      ["workdayStartMinute", 540],
      ["workdayEndMinute", 1080],
      ["lunchStartMinute", 720],
      ["lunchEndMinute", 840],
      ["companyIntervalMinutes", 60],
      ["companyDistinctNumberLimit24h", 2],
      ["companyAttemptLimit24h", 3],
      ["unansweredLimit24h", 2],
      ["unansweredIntervalMinutes", 240],
      ["phoneAttemptLimit72h", 3],
      ["rateLimitCooldownDays", 7],
      ["shortCallThresholdSeconds", 10],
      ["wechatPauseSeconds", 60],
      ["wechatBlockDays", 14],
      ["refusalBlockDays", 90],
      ["temporaryRefusalBlockDays", 30],
      ["connectedCooldownHours", 24],
      ["defaultFollowUpDays", 3],
      ["commandTimeoutSeconds", 30],
      ["companyLeaseSeconds", 180],
      ["sessionIdleTimeoutMinutes", 30],
    ] as const;

    for (const [fieldName, expected] of defaults) {
      expect(field("CrmDialSettings", fieldName)?.default).toBe(expected);
    }
  });

  it("永久禁呼没有截止时间，临时停呼必须有未来截止时间", async () => {
    const sql = await readOptional(migrationPath);
    const compact = sql.replace(/\s+/g, " ");

    expect(compact).toContain(
      `CONSTRAINT "CrmDialBlock_permanent_without_expiry" CHECK ("type" <> 'PERMANENT' OR "expiresAt" IS NULL)`,
    );
    expect(compact).toContain(
      `CONSTRAINT "CrmDialBlock_temporary_requires_expiry" CHECK ("type" <> 'TEMPORARY' OR ("expiresAt" IS NOT NULL AND "expiresAt" > "effectiveFrom"))`,
    );
    expect(compact).toContain(
      `CONSTRAINT "CrmDialBlock_scopeKey_format" CHECK ("scopeKey" ~ '^[0-9a-f]{64}$')`,
    );
  });

  it("号码库存禁止把座机或未知号码设为自动可拨", async () => {
    const sql = await readOptional(migrationPath);
    const compact = sql.replace(/\s+/g, " ");

    expect(compact).toContain(
      `CONSTRAINT "CrmPhoneNumber_auto_dial_mobile_only" CHECK ("phoneType" = 'MOBILE' OR "autoDialAllowed" = false)`,
    );
  });

  it("迁移保留既有模型并设置锁超时", async () => {
    const [schema, sql] = await Promise.all([
      readOptional(schemaPath),
      readOptional(migrationPath),
    ]);

    expect(schema).toContain("model Client {");
    expect(schema).toContain("model SalesLead {");
    expect(schema).toContain("model Intake {");
    expect(sql).toContain("SET lock_timeout = '5s';");
    expect(sql.trimEnd()).toMatch(/RESET lock_timeout;$/);
  });
});
