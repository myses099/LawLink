-- 电脑控制安卓自动外呼一期：纯增量 schema。
-- 本迁移只创建数据结构和单例默认规则，不部署、不执行生产迁移。
SET lock_timeout = '5s';

CREATE TYPE "CrmPhoneType" AS ENUM ('MOBILE', 'LANDLINE', 'UNKNOWN');
CREATE TYPE "CrmPhoneRole" AS ENUM ('DECISION_MAKER', 'CONTACT', 'SWITCHBOARD', 'OTHER');
CREATE TYPE "CrmDialSessionStatus" AS ENUM ('ACTIVE', 'PAUSED', 'PAUSED_WECHAT', 'ENDED');
CREATE TYPE "CrmDialCommandStatus" AS ENUM ('PENDING', 'RECEIVED', 'DIALING', 'CALL_ENDED', 'COMPLETED', 'EXPIRED', 'CANCELED');
CREATE TYPE "CrmDialTechnicalResult" AS ENUM ('NO_ANSWER', 'SHORT_CALL', 'CONNECTED', 'FAILED', 'UNKNOWN');
CREATE TYPE "CrmDialBusinessResult" AS ENUM ('WECHAT_ADDED', 'EXPLICIT_REFUSAL', 'COMPLAINT', 'FOLLOW_UP', 'NO_INTENT', 'OTHER');
CREATE TYPE "CrmDialBlockScope" AS ENUM ('PHONE', 'COMPANY');
CREATE TYPE "CrmDialBlockType" AS ENUM ('TEMPORARY', 'PERMANENT');
CREATE TYPE "CrmDialBlockReason" AS ENUM ('WECHAT_ADDED', 'EXPLICIT_REFUSAL', 'COMPLAINT', 'INTAKE_EXISTS', 'CASE_EXISTS', 'DEAL_WON', 'DATA_ERROR');

CREATE TABLE "CrmDialSettings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "timezone" TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  "autoDialMobileOnly" BOOLEAN NOT NULL DEFAULT true,
  "workdayStartMinute" INTEGER NOT NULL DEFAULT 540,
  "workdayEndMinute" INTEGER NOT NULL DEFAULT 1080,
  "lunchStartMinute" INTEGER NOT NULL DEFAULT 720,
  "lunchEndMinute" INTEGER NOT NULL DEFAULT 840,
  "companyIntervalMinutes" INTEGER NOT NULL DEFAULT 60,
  "companyDistinctNumberLimit24h" INTEGER NOT NULL DEFAULT 2,
  "companyAttemptLimit24h" INTEGER NOT NULL DEFAULT 3,
  "unansweredLimit24h" INTEGER NOT NULL DEFAULT 2,
  "unansweredIntervalMinutes" INTEGER NOT NULL DEFAULT 240,
  "phoneAttemptLimit72h" INTEGER NOT NULL DEFAULT 3,
  "rateLimitCooldownDays" INTEGER NOT NULL DEFAULT 7,
  "shortCallThresholdSeconds" INTEGER NOT NULL DEFAULT 10,
  "wechatPauseSeconds" INTEGER NOT NULL DEFAULT 60,
  "wechatBlockDays" INTEGER NOT NULL DEFAULT 14,
  "refusalBlockDays" INTEGER NOT NULL DEFAULT 90,
  "temporaryRefusalBlockDays" INTEGER NOT NULL DEFAULT 30,
  "connectedCooldownHours" INTEGER NOT NULL DEFAULT 24,
  "defaultFollowUpDays" INTEGER NOT NULL DEFAULT 3,
  "commandTimeoutSeconds" INTEGER NOT NULL DEFAULT 30,
  "companyLeaseSeconds" INTEGER NOT NULL DEFAULT 180,
  "sessionIdleTimeoutMinutes" INTEGER NOT NULL DEFAULT 30,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CrmDialSettings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialSettings_singleton" CHECK ("id" = 'default'),
  CONSTRAINT "CrmDialSettings_limits_positive" CHECK (
    "companyIntervalMinutes" > 0
    AND "companyDistinctNumberLimit24h" > 0
    AND "companyAttemptLimit24h" > 0
    AND "unansweredLimit24h" > 0
    AND "unansweredIntervalMinutes" > 0
    AND "phoneAttemptLimit72h" > 0
    AND "rateLimitCooldownDays" > 0
    AND "shortCallThresholdSeconds" > 0
    AND "wechatPauseSeconds" >= "shortCallThresholdSeconds"
    AND "wechatBlockDays" > 0
    AND "refusalBlockDays" > 0
    AND "temporaryRefusalBlockDays" > 0
    AND "connectedCooldownHours" > 0
    AND "defaultFollowUpDays" > 0
    AND "commandTimeoutSeconds" > 0
    AND "companyLeaseSeconds" > 0
    AND "sessionIdleTimeoutMinutes" > 0
  ),
  CONSTRAINT "CrmDialSettings_work_windows" CHECK (
    "workdayStartMinute" >= 0
    AND "lunchStartMinute" > "workdayStartMinute"
    AND "lunchEndMinute" > "lunchStartMinute"
    AND "workdayEndMinute" > "lunchEndMinute"
    AND "workdayEndMinute" <= 1440
  ),
  CONSTRAINT "CrmDialSettings_distinct_not_above_attempts" CHECK (
    "companyDistinctNumberLimit24h" <= "companyAttemptLimit24h"
  )
);

CREATE TABLE "CrmDialDevice" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "platform" TEXT NOT NULL DEFAULT 'ANDROID',
  "tokenHash" VARCHAR(64) NOT NULL,
  "appVersion" TEXT,
  "online" BOOLEAN NOT NULL DEFAULT false,
  "lastHeartbeatAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmDialDevice_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialDevice_tokenHash_format" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$')
);

CREATE TABLE "CrmPhoneNumber" (
  "id" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "contactId" TEXT,
  "companyKey" VARCHAR(64) NOT NULL,
  "phoneKey" VARCHAR(64) NOT NULL,
  "normalizedPhone" TEXT NOT NULL,
  "phoneLast4" VARCHAR(4) NOT NULL,
  "phoneType" "CrmPhoneType" NOT NULL,
  "role" "CrmPhoneRole" NOT NULL DEFAULT 'OTHER',
  "source" TEXT NOT NULL,
  "sourceConfidence" INTEGER NOT NULL DEFAULT 0,
  "isPrimary" BOOLEAN NOT NULL DEFAULT false,
  "autoDialAllowed" BOOLEAN NOT NULL DEFAULT true,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "lastAttemptAt" TIMESTAMP(3),
  "lastConnectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmPhoneNumber_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmPhoneNumber_companyKey_format" CHECK ("companyKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmPhoneNumber_phoneKey_format" CHECK ("phoneKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmPhoneNumber_phoneLast4_format" CHECK ("phoneLast4" ~ '^[A-Za-z0-9]{4}$'),
  CONSTRAINT "CrmPhoneNumber_sourceConfidence_range" CHECK ("sourceConfidence" BETWEEN 0 AND 100),
  CONSTRAINT "CrmPhoneNumber_auto_dial_mobile_only" CHECK ("phoneType" = 'MOBILE' OR "autoDialAllowed" = false)
);

CREATE TABLE "CrmDialSession" (
  "id" TEXT NOT NULL,
  "startedById" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "status" "CrmDialSessionStatus" NOT NULL DEFAULT 'ACTIVE',
  "currentCommandId" TEXT,
  "processedCount" INTEGER NOT NULL DEFAULT 0,
  "connectedCount" INTEGER NOT NULL DEFAULT 0,
  "wechatCount" INTEGER NOT NULL DEFAULT 0,
  "pauseReason" TEXT,
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "pausedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmDialSession_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialSession_counts_nonnegative" CHECK (
    "processedCount" >= 0 AND "connectedCount" >= 0 AND "wechatCount" >= 0
  )
);

CREATE TABLE "CrmDialCommand" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "requestedById" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "salesLeadId" TEXT NOT NULL,
  "phoneNumberId" TEXT NOT NULL,
  "clientNameSnapshot" TEXT NOT NULL,
  "salesLeadTitleSnapshot" TEXT,
  "contactNameSnapshot" TEXT,
  "companyKey" VARCHAR(64) NOT NULL,
  "phoneKey" VARCHAR(64) NOT NULL,
  "phoneType" "CrmPhoneType" NOT NULL,
  "phoneRoleSnapshot" "CrmPhoneRole" NOT NULL,
  "phoneLast4" VARCHAR(4) NOT NULL,
  "status" "CrmDialCommandStatus" NOT NULL DEFAULT 'PENDING',
  "operationId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "receivedAt" TIMESTAMP(3),
  "dialingAt" TIMESTAMP(3),
  "callEndedAt" TIMESTAMP(3),
  "completedAt" TIMESTAMP(3),
  "failureCode" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmDialCommand_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialCommand_companyKey_format" CHECK ("companyKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmDialCommand_phoneKey_format" CHECK ("phoneKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmDialCommand_phoneLast4_format" CHECK ("phoneLast4" ~ '^[A-Za-z0-9]{4}$'),
  CONSTRAINT "CrmDialCommand_mobile_only" CHECK ("phoneType" = 'MOBILE')
);

CREATE TABLE "CrmDialAttempt" (
  "id" TEXT NOT NULL,
  "commandId" TEXT NOT NULL,
  "companyKey" VARCHAR(64) NOT NULL,
  "phoneKey" VARCHAR(64) NOT NULL,
  "technicalResult" "CrmDialTechnicalResult",
  "businessResult" "CrmDialBusinessResult",
  "startedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "durationSeconds" INTEGER NOT NULL DEFAULT 0,
  "reachedDecisionMaker" BOOLEAN NOT NULL DEFAULT false,
  "operatorId" TEXT NOT NULL,
  "eventOperationId" TEXT,
  "resultRecordedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmDialAttempt_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialAttempt_companyKey_format" CHECK ("companyKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmDialAttempt_phoneKey_format" CHECK ("phoneKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmDialAttempt_duration_nonnegative" CHECK ("durationSeconds" >= 0),
  CONSTRAINT "CrmDialAttempt_time_order" CHECK ("startedAt" IS NULL OR "endedAt" IS NULL OR "endedAt" >= "startedAt")
);

CREATE TABLE "CrmDialBlock" (
  "id" TEXT NOT NULL,
  "scope" "CrmDialBlockScope" NOT NULL,
  "scopeKey" VARCHAR(64) NOT NULL,
  "type" "CrmDialBlockType" NOT NULL,
  "reason" "CrmDialBlockReason" NOT NULL,
  "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3),
  "sourceType" TEXT,
  "sourceId" TEXT,
  "createdById" TEXT,
  "clearedAt" TIMESTAMP(3),
  "clearedById" TEXT,
  "clearReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmDialBlock_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmDialBlock_scopeKey_format" CHECK ("scopeKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmDialBlock_permanent_without_expiry" CHECK ("type" <> 'PERMANENT' OR "expiresAt" IS NULL),
  CONSTRAINT "CrmDialBlock_temporary_requires_expiry" CHECK ("type" <> 'TEMPORARY' OR ("expiresAt" IS NOT NULL AND "expiresAt" > "effectiveFrom")),
  CONSTRAINT "CrmDialBlock_cleared_after_effective" CHECK ("clearedAt" IS NULL OR "clearedAt" >= "effectiveFrom")
);

CREATE TABLE "CrmCompanyLease" (
  "id" TEXT NOT NULL,
  "companyKey" VARCHAR(64) NOT NULL,
  "sessionId" TEXT NOT NULL,
  "commandId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CrmCompanyLease_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CrmCompanyLease_companyKey_format" CHECK ("companyKey" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "CrmCompanyLease_expiry_after_creation" CHECK ("expiresAt" > "createdAt")
);

CREATE UNIQUE INDEX "CrmDialDevice_tokenHash_key" ON "CrmDialDevice"("tokenHash");
CREATE INDEX "CrmDialDevice_userId_revokedAt_idx" ON "CrmDialDevice"("userId", "revokedAt");
CREATE INDEX "CrmDialDevice_online_lastHeartbeatAt_idx" ON "CrmDialDevice"("online", "lastHeartbeatAt");
CREATE UNIQUE INDEX "CrmPhoneNumber_clientId_phoneKey_key" ON "CrmPhoneNumber"("clientId", "phoneKey");
CREATE INDEX "CrmPhoneNumber_clientId_autoDialAllowed_phoneType_active_idx" ON "CrmPhoneNumber"("clientId", "autoDialAllowed", "phoneType", "active");
CREATE INDEX "CrmPhoneNumber_companyKey_active_idx" ON "CrmPhoneNumber"("companyKey", "active");
CREATE INDEX "CrmPhoneNumber_phoneKey_idx" ON "CrmPhoneNumber"("phoneKey");
CREATE INDEX "CrmPhoneNumber_contactId_idx" ON "CrmPhoneNumber"("contactId");
CREATE UNIQUE INDEX "CrmDialSession_currentCommandId_key" ON "CrmDialSession"("currentCommandId");
CREATE INDEX "CrmDialSession_startedById_status_startedAt_idx" ON "CrmDialSession"("startedById", "status", "startedAt");
CREATE INDEX "CrmDialSession_deviceId_status_idx" ON "CrmDialSession"("deviceId", "status");
CREATE UNIQUE INDEX "CrmDialCommand_operationId_key" ON "CrmDialCommand"("operationId");
CREATE INDEX "CrmDialCommand_deviceId_status_expiresAt_idx" ON "CrmDialCommand"("deviceId", "status", "expiresAt");
CREATE INDEX "CrmDialCommand_sessionId_status_idx" ON "CrmDialCommand"("sessionId", "status");
CREATE INDEX "CrmDialCommand_companyKey_status_expiresAt_idx" ON "CrmDialCommand"("companyKey", "status", "expiresAt");
CREATE INDEX "CrmDialCommand_clientId_status_idx" ON "CrmDialCommand"("clientId", "status");
CREATE UNIQUE INDEX "CrmDialAttempt_commandId_key" ON "CrmDialAttempt"("commandId");
CREATE UNIQUE INDEX "CrmDialAttempt_eventOperationId_key" ON "CrmDialAttempt"("eventOperationId");
CREATE INDEX "CrmDialAttempt_companyKey_startedAt_idx" ON "CrmDialAttempt"("companyKey", "startedAt");
CREATE INDEX "CrmDialAttempt_phoneKey_startedAt_idx" ON "CrmDialAttempt"("phoneKey", "startedAt");
CREATE INDEX "CrmDialAttempt_operatorId_resultRecordedAt_idx" ON "CrmDialAttempt"("operatorId", "resultRecordedAt");
CREATE UNIQUE INDEX "CrmDialBlock_scope_scopeKey_reason_key" ON "CrmDialBlock"("scope", "scopeKey", "reason");
CREATE INDEX "CrmDialBlock_scope_scopeKey_type_expiresAt_idx" ON "CrmDialBlock"("scope", "scopeKey", "type", "expiresAt");
CREATE INDEX "CrmDialBlock_type_expiresAt_idx" ON "CrmDialBlock"("type", "expiresAt");
CREATE INDEX "CrmDialBlock_createdById_createdAt_idx" ON "CrmDialBlock"("createdById", "createdAt");
CREATE UNIQUE INDEX "CrmCompanyLease_companyKey_key" ON "CrmCompanyLease"("companyKey");
CREATE UNIQUE INDEX "CrmCompanyLease_commandId_key" ON "CrmCompanyLease"("commandId");
CREATE INDEX "CrmCompanyLease_expiresAt_idx" ON "CrmCompanyLease"("expiresAt");
CREATE INDEX "CrmCompanyLease_sessionId_expiresAt_idx" ON "CrmCompanyLease"("sessionId", "expiresAt");

ALTER TABLE "CrmDialDevice" ADD CONSTRAINT "CrmDialDevice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmPhoneNumber" ADD CONSTRAINT "CrmPhoneNumber_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmPhoneNumber" ADD CONSTRAINT "CrmPhoneNumber_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrmDialSession" ADD CONSTRAINT "CrmDialSession_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialSession" ADD CONSTRAINT "CrmDialSession_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "CrmDialDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "CrmDialSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "CrmDialDevice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_salesLeadId_fkey" FOREIGN KEY ("salesLeadId") REFERENCES "SalesLead"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialCommand" ADD CONSTRAINT "CrmDialCommand_phoneNumberId_fkey" FOREIGN KEY ("phoneNumberId") REFERENCES "CrmPhoneNumber"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialSession" ADD CONSTRAINT "CrmDialSession_currentCommandId_fkey" FOREIGN KEY ("currentCommandId") REFERENCES "CrmDialCommand"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrmDialAttempt" ADD CONSTRAINT "CrmDialAttempt_commandId_fkey" FOREIGN KEY ("commandId") REFERENCES "CrmDialCommand"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialAttempt" ADD CONSTRAINT "CrmDialAttempt_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmDialBlock" ADD CONSTRAINT "CrmDialBlock_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrmDialBlock" ADD CONSTRAINT "CrmDialBlock_clearedById_fkey" FOREIGN KEY ("clearedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrmCompanyLease" ADD CONSTRAINT "CrmCompanyLease_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "CrmDialSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CrmCompanyLease" ADD CONSTRAINT "CrmCompanyLease_commandId_fkey" FOREIGN KEY ("commandId") REFERENCES "CrmDialCommand"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "CrmDialSettings" ("id", "enabled", "timezone", "autoDialMobileOnly", "workdayStartMinute", "workdayEndMinute", "lunchStartMinute", "lunchEndMinute", "companyIntervalMinutes", "companyDistinctNumberLimit24h", "companyAttemptLimit24h", "unansweredLimit24h", "unansweredIntervalMinutes", "phoneAttemptLimit72h", "rateLimitCooldownDays", "shortCallThresholdSeconds", "wechatPauseSeconds", "wechatBlockDays", "refusalBlockDays", "temporaryRefusalBlockDays", "connectedCooldownHours", "defaultFollowUpDays", "commandTimeoutSeconds", "companyLeaseSeconds", "sessionIdleTimeoutMinutes") VALUES ('default', true, 'Asia/Shanghai', true, 540, 1080, 720, 840, 60, 2, 3, 2, 240, 3, 7, 10, 60, 14, 90, 30, 24, 3, 30, 180, 30) ON CONFLICT ("id") DO NOTHING;

-- 成功路径不泄漏 session 级锁超时；失败时连接关闭会释放。
RESET lock_timeout;
