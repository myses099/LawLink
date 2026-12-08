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
const qualityMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261205203000_crm_dialer_quality/migration.sql",
);
const commandInvariantMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261206010000_crm_dialer_command_invariants/migration.sql",
);
const hardeningMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261206020000_crm_dialer_hardening/migration.sql",
);
const cursorMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261206030000_crm_dialer_session_candidate_cursor/migration.sql",
);
const keysetCursorMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261206040000_crm_dialer_candidate_cursor/migration.sql",
);
const sweepRoundMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208140000_crm_dial_sweep_round/migration.sql",
);
const deviceIdentityMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208180000_crm_dial_device_identity/migration.sql",
);
const deviceConsolidationMigrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261208181000_crm_dial_device_consolidation/migration.sql",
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

const stripSqlComments = (sql: string) =>
  sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");

const readMigrationSql = async () =>
  stripSqlComments(await readOptional(migrationPath));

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
        "sweepRoundNumber",
        "sweepRoundStartedAt",
        "sweepCursorSortKey",
        "sweepCursorClientId",
      ],
      CrmDialDevice: [
        "id",
        "userId",
        "name",
        "platform",
        "tokenHash",
        "appVersion",
        "fingerprintHash",
        "online",
        "lastHeartbeatAt",
        "revokedAt",
        "revocationReason",
      ],
      CrmDialSession: [
        "id",
        "startedById",
        "deviceId",
        "status",
        "currentCommandId",
        "candidateCursor",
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

  it("复合唯一键支撑跨主体数据库约束", () => {
    expect(model("CrmDialSession")?.uniqueFields).toContainEqual([
      "id",
      "deviceId",
    ]);
    expect(model("SalesLead")?.uniqueFields).toContainEqual([
      "id",
      "clientId",
    ]);
    expect(model("Contact")?.uniqueFields).toContainEqual([
      "id",
      "clientId",
    ]);
    expect(model("CrmPhoneNumber")?.uniqueFields).toContainEqual([
      "id",
      "clientId",
    ]);
    expect(model("CrmDialCommand")?.uniqueFields).toContainEqual([
      "id",
      "clientId",
    ]);
    expect(model("CrmDialCommand")?.uniqueFields).toContainEqual([
      "id",
      "sessionId",
      "companyKey",
    ]);
    expect(model("CrmDialCommand")?.uniqueFields).toContainEqual([
      "id",
      "companyKey",
      "phoneKey",
    ]);
  });

  it("migration 使用计划中的表名和关键唯一索引", async () => {
    const sql = await readMigrationSql();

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
    const sql = await readMigrationSql();

    for (const indexName of [
      "CrmDialCommand_deviceId_status_expiresAt_idx",
      "CrmDialCommand_sessionId_status_idx",
      "CrmDialCommand_salesLeadId_clientId_idx",
      "CrmDialCommand_phoneNumberId_clientId_idx",
      "CrmDialAttempt_companyKey_startedAt_idx",
      "CrmDialAttempt_phoneKey_startedAt_idx",
      "CrmPhoneNumber_clientId_autoDialAllowed_phoneType_active_idx",
    ]) {
      expect(sql).toContain(`CREATE INDEX "${indexName}"`);
    }
    expect(sql).not.toContain(
      `CREATE INDEX "CrmDialBlock_scope_scopeKey_type_expiresAt_idx"`,
    );
  });

  it("migration 以复合索引和触发器拒绝跨主体组合", async () => {
    const sql = await readMigrationSql();

    for (const indexName of [
      "CrmDialSession_id_deviceId_key",
      "SalesLead_id_clientId_key",
      "Contact_id_clientId_key",
      "CrmPhoneNumber_id_clientId_key",
      "CrmDialCommand_id_clientId_key",
      "CrmDialCommand_id_sessionId_companyKey_key",
      "CrmDialCommand_id_companyKey_phoneKey_key",
    ]) {
      expect(sql).toContain(`CREATE UNIQUE INDEX "${indexName}"`);
    }

    for (const databaseObject of [
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_refs()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_session_refs()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_sales_lead_dial_commands()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_phone_dial_commands()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_leases()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_company_lease_refs()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_attempt_refs()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_attempts()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_session_current_command()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_session_pointer()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_phone_number_client()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_contact_phone_clients()`,
      `CREATE TRIGGER "CrmDialCommand_cross_subject_consistency"`,
      `CREATE TRIGGER "CrmDialSession_command_consistency"`,
      `CREATE TRIGGER "SalesLead_command_consistency"`,
      `CREATE TRIGGER "CrmPhoneNumber_command_consistency"`,
      `CREATE TRIGGER "CrmDialCommand_lease_consistency"`,
      `CREATE TRIGGER "CrmCompanyLease_command_scope_consistency"`,
      `CREATE TRIGGER "CrmDialAttempt_command_consistency"`,
      `CREATE TRIGGER "CrmDialCommand_attempt_consistency"`,
      `CREATE TRIGGER "CrmDialSession_current_command_consistency"`,
      `CREATE TRIGGER "CrmDialCommand_session_pointer_consistency"`,
      `CREATE TRIGGER "CrmPhoneNumber_contact_client_consistency"`,
      `CREATE TRIGGER "Contact_phone_number_client_consistency"`,
    ]) {
      expect(sql).toContain(databaseObject);
    }
    const compact = sql.replace(/\s+/g, " ");
    for (const coverage of [
      `BEFORE INSERT OR UPDATE OF "sessionId", "deviceId", "clientId", "salesLeadId", "phoneNumberId", "companyKey", "phoneKey" ON "CrmDialCommand"`,
      `BEFORE UPDATE OF "id", "clientId", "companyKey", "phoneKey" ON "CrmPhoneNumber"`,
      `BEFORE INSERT OR UPDATE OF "commandId", "companyKey", "phoneKey" ON "CrmDialAttempt"`,
      `BEFORE UPDATE OF "id", "companyKey", "phoneKey" ON "CrmDialCommand"`,
      `BEFORE INSERT OR UPDATE OF "id", "currentCommandId", "deviceId" ON "CrmDialSession"`,
      `BEFORE UPDATE OF "id", "sessionId", "deviceId" ON "CrmDialCommand"`,
      `AND "companyKey" = NEW."companyKey"`,
      `AND "phoneKey" = NEW."phoneKey"`,
      `NEW."companyKey" IS DISTINCT FROM OLD."companyKey"`,
      `NEW."phoneKey" IS DISTINCT FROM OLD."phoneKey"`,
      `"companyKey" <> NEW."companyKey"`,
      `AND "companyKey" = NEW."companyKey" AND "phoneKey" = NEW."phoneKey"`,
      `"companyKey" <> NEW."companyKey" OR "phoneKey" <> NEW."phoneKey"`,
      `AND "sessionId" = NEW."id" AND "deviceId" = NEW."deviceId"`,
      `WHERE "currentCommandId" = OLD."id" AND ( "id" <> NEW."sessionId" OR "deviceId" <> NEW."deviceId" )`,
      `AND "phoneKey" = NEW."phoneKey" FOR SHARE`,
    ]) {
      expect(compact).toContain(coverage);
    }
    for (const unmodelledForeignKey of [
      "CrmDialCommand_session_device_fkey",
      "CrmDialCommand_salesLead_client_fkey",
      "CrmDialCommand_phoneNumber_client_fkey",
      "CrmCompanyLease_command_scope_fkey",
    ]) {
      expect(sql).not.toContain(unmodelledForeignKey);
    }
  });

  it("migration 插入已确认的单例默认规则", async () => {
    const sql = await readMigrationSql();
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
      ["sweepRoundNumber", 1],
    ] as const;

    for (const [fieldName, expected] of defaults) {
      expect(field("CrmDialSettings", fieldName)?.default).toBe(expected);
    }
  });

  it("全局轮次游标迁移包含持久字段与边界约束", async () => {
    const sql = (
      await fs.readFile(sweepRoundMigrationPath, "utf8")
    ).replace(/\s+/g, " ");

    for (const fragment of [
      `ADD COLUMN "sweepRoundNumber" INTEGER NOT NULL DEFAULT 1`,
      `ADD COLUMN "sweepRoundStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`,
      `ADD COLUMN "sweepCursorSortKey" TEXT`,
      `ADD COLUMN "sweepCursorClientId" TEXT`,
      `CHECK ("sweepRoundNumber" BETWEEN 1 AND 2147483647)`,
    ]) {
      expect(sql).toContain(fragment);
    }
  });

  it("设备身份迁移只追加字段，不提前执行合并或建索引", async () => {
    const sql = stripSqlComments(
      await fs.readFile(deviceIdentityMigrationPath, "utf8"),
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      `ADD COLUMN "fingerprintHash" VARCHAR(64)`,
    );
    expect(sql).toContain(
      `ADD COLUMN "revocationReason" TEXT`,
    );
    expect(sql).toContain(
      `ADD COLUMN "legalRepresentativeSnapshot" TEXT`,
    );
    expect(sql).not.toContain("ROW_NUMBER()");
    expect(sql).not.toContain("LOCK TABLE");
    expect(sql).not.toContain(`UPDATE "CrmDialDevice"`);
    expect(sql).not.toContain(`DELETE FROM "CrmDialDevice"`);
    expect(sql).not.toContain(
      `CREATE UNIQUE INDEX "CrmDialDevice_`,
    );
  });

  it("设备合并迁移先锁相关表并按设计优先级唯一保留设备", async () => {
    const sql = stripSqlComments(
      await readOptional(deviceConsolidationMigrationPath),
    ).replace(/\s+/g, " ");

    expect(sql).toContain(
      `LOCK TABLE "CrmDialDevice", "CrmDialSession", "CrmDialCommand", "CrmCompanyLease" IN SHARE ROW EXCLUSIVE MODE`,
    );
    expect(sql).toContain(
      `FROM "CrmDialDevice" WHERE "revokedAt" IS NULL`,
    );

    const effectiveOnline =
      `"lastHeartbeatAt" IS NOT NULL AND "lastHeartbeatAt" >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') - INTERVAL '90 seconds' AND "lastHeartbeatAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
    expect(sql).toContain(effectiveOnline);
    expect(sql).not.toContain(`"online" DESC`);

    const orderedFragments = [
      effectiveOnline,
      `"lastHeartbeatAt" DESC NULLS LAST`,
      `WHEN "appVersion" ~ '^[0-9]+(\\.[0-9]+)*$'`,
      `regexp_split_to_array(`,
      `::numeric[]`,
      `"appVersion" COLLATE "C" DESC NULLS LAST`,
      `"createdAt" DESC`,
      `"id" DESC`,
    ];
    let priorPosition = -1;
    for (const fragment of orderedFragments) {
      const position = sql.indexOf(fragment, priorPosition + 1);
      expect(position, `排序片段缺失或顺序错误：${fragment}`).toBeGreaterThan(
        priorPosition,
      );
      priorPosition = position;
    }
    expect(sql.match(/AT TIME ZONE 'UTC'/g)).toHaveLength(2);
  });

  it("设备合并迁移按设备撤销语义收尾且不删除命令或会话", async () => {
    const sql = stripSqlComments(
      await readOptional(deviceConsolidationMigrationPath),
    ).replace(/\s+/g, " ");

    for (const fragment of [
      `CREATE TEMP TABLE "crm_dial_device_duplicate_ids" ON COMMIT DROP AS`,
      `CREATE TEMP TABLE "crm_dial_device_revocation_command_ids" ( "id" TEXT PRIMARY KEY ) ON COMMIT DROP`,
      `INSERT INTO "crm_dial_device_revocation_command_ids"`,
      `"deviceId" IN (`,
      `'PENDING'`,
      `'RECEIVED'`,
      `'DIALING'`,
      `'CALL_ENDED'`,
      `UPDATE "CrmDialCommand" SET "status" = 'CANCELED', "failureCode" = 'DEVICE_REVOKED', "updatedAt" = CURRENT_TIMESTAMP`,
      `DELETE FROM "CrmCompanyLease"`,
      `"commandId" IN (`,
      `UPDATE "CrmDialSession" SET "currentCommandId" = NULL, "updatedAt" = CURRENT_TIMESTAMP`,
      `UPDATE "CrmDialSession" SET "status" = 'PAUSED', "pauseReason" = 'DEVICE_REVOKED', "pausedAt" = CURRENT_TIMESTAMP, "lastActivityAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP`,
      `"endedAt" IS NULL`,
      `'PAUSED_WECHAT'`,
      `UPDATE "CrmDialDevice" SET "revokedAt" = CURRENT_TIMESTAMP, "online" = false, "revocationReason" = 'DUPLICATE_CONSOLIDATION', "updatedAt" = CURRENT_TIMESTAMP`,
    ]) {
      expect(sql).toContain(fragment);
    }
    expect(sql).not.toMatch(/\bDELETE\s+FROM\s+"CrmDialDevice"/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\s+"CrmDialCommand"/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\s+"CrmDialSession"/i);
  });

  it("设备合并迁移在清理收尾后创建活动指纹和用户部分唯一索引", async () => {
    const sql = stripSqlComments(
      await readOptional(deviceConsolidationMigrationPath),
    ).replace(/\s+/g, " ");
    const cleanupPosition = sql.indexOf(
      `UPDATE "CrmDialDevice" SET "revokedAt"`,
    );
    const fingerprintIndex = `CREATE UNIQUE INDEX "CrmDialDevice_fingerprint_active_key" ON "CrmDialDevice" ("fingerprintHash") WHERE "revokedAt" IS NULL AND "fingerprintHash" IS NOT NULL;`;
    const userIndex = `CREATE UNIQUE INDEX "CrmDialDevice_user_active_key" ON "CrmDialDevice" ("userId") WHERE "revokedAt" IS NULL;`;
    const fingerprintIndexPosition = sql.indexOf(fingerprintIndex);
    const userIndexPosition = sql.indexOf(userIndex);

    expect(cleanupPosition).toBeGreaterThan(-1);
    expect(fingerprintIndexPosition).toBeGreaterThan(cleanupPosition);
    expect(userIndexPosition).toBeGreaterThan(cleanupPosition);
  });

  it("永久禁呼没有截止时间，临时停呼必须有未来截止时间", async () => {
    const sql = await readMigrationSql();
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
    const sql = await readMigrationSql();
    const compact = sql.replace(/\s+/g, " ");

    expect(compact).toContain(
      `CONSTRAINT "CrmPhoneNumber_auto_dial_mobile_only" CHECK ("phoneType" = 'MOBILE' OR "autoDialAllowed" = false)`,
    );
  });

  it("规则配置锁定上海时区并为数值设置合理边界", async () => {
    const sql = await readMigrationSql();
    const compact = sql.replace(/\s+/g, " ");

    expect(compact).toContain(
      `CONSTRAINT "CrmDialSettings_timezone" CHECK ("timezone" = 'Asia/Shanghai')`,
    );
    for (const fragment of [
      `"companyIntervalMinutes" BETWEEN 1 AND 1440`,
      `"companyDistinctNumberLimit24h" BETWEEN 1 AND 100`,
      `"companyAttemptLimit24h" BETWEEN 1 AND 100`,
      `"unansweredLimit24h" BETWEEN 1 AND 100`,
      `"unansweredIntervalMinutes" BETWEEN 1 AND 10080`,
      `"phoneAttemptLimit72h" BETWEEN 1 AND 100`,
      `"rateLimitCooldownDays" BETWEEN 1 AND 365`,
      `"shortCallThresholdSeconds" BETWEEN 1 AND 3600`,
      `"wechatPauseSeconds" BETWEEN 1 AND 86400`,
      `"wechatBlockDays" BETWEEN 1 AND 3650`,
      `"refusalBlockDays" BETWEEN 1 AND 3650`,
      `"temporaryRefusalBlockDays" BETWEEN 1 AND 3650`,
      `"connectedCooldownHours" BETWEEN 1 AND 8760`,
      `"defaultFollowUpDays" BETWEEN 1 AND 365`,
      `"commandTimeoutSeconds" BETWEEN 1 AND 300`,
      `"companyLeaseSeconds" BETWEEN 1 AND 3600`,
      `"sessionIdleTimeoutMinutes" BETWEEN 1 AND 1440`,
      `"workdayStartMinute" BETWEEN 0 AND 1439`,
      `"lunchStartMinute" > "workdayStartMinute"`,
      `"lunchEndMinute" > "lunchStartMinute"`,
      `"workdayEndMinute" > "lunchEndMinute"`,
      `"workdayEndMinute" BETWEEN 1 AND 1440`,
    ]) {
      expect(compact).toContain(fragment);
    }
  });

  it("迁移保留既有模型并设置锁超时", async () => {
    const [schema, sql] = await Promise.all([
      readOptional(schemaPath),
      readMigrationSql(),
    ]);

    expect(schema).toContain("model Client {");
    expect(schema).toContain("model SalesLead {");
    expect(schema).toContain("model Intake {");
    expect(sql).toContain("SET lock_timeout = '5s';");
    expect(sql.trimEnd()).toMatch(/RESET lock_timeout;$/);
  });

  it("USCC alias 查询具有 idNumberBlind 前导复合索引", async () => {
    const [schema, migration] = await Promise.all([
      readOptional(schemaPath),
      readOptional(qualityMigrationPath),
    ]);

    expect(schema).toContain("@@index([idNumberBlind, type])");
    expect(migration.replace(/\s+/g, " ")).toContain(
      `CREATE INDEX "Client_idNumberBlind_type_idx" ON "Client"("idNumberBlind", "type");`,
    );
  });

  it("指令超时固定 30 秒且 lease 必须覆盖 command", async () => {
    const migration = (
      await readOptional(commandInvariantMigrationPath)
    ).replace(/\s+/g, " ");

    for (const fragment of [
      `CONSTRAINT "CrmDialSettings_command_timeout_fixed" CHECK ("commandTimeoutSeconds" = 30)`,
      `CONSTRAINT "CrmDialSettings_company_lease_covers_command" CHECK ( "companyLeaseSeconds" >= "commandTimeoutSeconds" + 30 )`,
      `UPDATE "CrmDialSettings" SET "commandTimeoutSeconds" = 30, "companyLeaseSeconds" = GREATEST("companyLeaseSeconds", 60)`,
      `UPDATE "CrmCompanyLease" AS lease SET "expiresAt" = command."expiresAt"`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_company_lease_expiry()`,
      `CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_lease_coverage()`,
      `CREATE TRIGGER "CrmCompanyLease_expiry_consistency" BEFORE INSERT OR UPDATE OF "commandId", "expiresAt" ON "CrmCompanyLease"`,
      `CREATE TRIGGER "CrmDialCommand_lease_coverage" BEFORE UPDATE OF "expiresAt" ON "CrmDialCommand"`,
      `NEW."expiresAt" < command."expiresAt"`,
      `NEW."expiresAt" > command."expiresAt"`,
    ]) {
      expect(migration).toContain(fragment);
    }
  });

  it("PENDING 与设备配对码使用部分索引", async () => {
    const migration = (
      await readOptional(hardeningMigrationPath)
    ).replace(/\s+/g, " ");

    expect(migration).toContain(
      `CREATE INDEX "CrmDialCommand_pending_expiresAt_idx" ON "CrmDialCommand"("expiresAt") WHERE "status" = 'PENDING'`,
    );
    expect(migration).toContain(
      `CREATE UNIQUE INDEX "CrmOperationReceipt_dial_pair_operationId_key" ON "CrmOperationReceipt"("operationId") WHERE "action" = 'CRM_DIAL_DEVICE_PAIR'`,
    );
  });

  it("会话保存 keyset candidateCursor 并移除旧 offset", async () => {
    const [offsetMigration, keysetMigration] =
      await Promise.all([
        readOptional(cursorMigrationPath),
        readOptional(keysetCursorMigrationPath),
      ]);

    expect(field("CrmDialSession", "candidateCursor")).toMatchObject({
      type: "String",
      isRequired: false,
    });
    expect(field("CrmDialSession", "candidateOffset")).toBeUndefined();
    expect(offsetMigration).toContain(
      `ADD COLUMN "candidateOffset" INTEGER NOT NULL DEFAULT 0`,
    );
    expect(keysetMigration).toContain(
      `ADD COLUMN "candidateCursor" TEXT`,
    );
    expect(keysetMigration).toContain(
      `DROP COLUMN "candidateOffset"`,
    );
  });

  it("SQL 契约跳过注释后再断言", () => {
    expect(
      stripSqlComments(
        "-- CONSTRAINT fake CHECK (true)\n/* CONSTRAINT also_fake */ SELECT 1;",
      ),
    ).not.toMatch(/CONSTRAINT|fake|also_fake/);
  });
});
