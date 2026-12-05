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
  CONSTRAINT "CrmDialSettings_timezone" CHECK ("timezone" = 'Asia/Shanghai'),
  CONSTRAINT "CrmDialSettings_limits_bounded" CHECK (
    "companyIntervalMinutes" BETWEEN 1 AND 1440
    AND "companyDistinctNumberLimit24h" BETWEEN 1 AND 100
    AND "companyAttemptLimit24h" BETWEEN 1 AND 100
    AND "unansweredLimit24h" BETWEEN 1 AND 100
    AND "unansweredIntervalMinutes" BETWEEN 1 AND 10080
    AND "phoneAttemptLimit72h" BETWEEN 1 AND 100
    AND "rateLimitCooldownDays" BETWEEN 1 AND 365
    AND "shortCallThresholdSeconds" BETWEEN 1 AND 3600
    AND "wechatPauseSeconds" BETWEEN 1 AND 86400
    AND "wechatPauseSeconds" >= "shortCallThresholdSeconds"
    AND "wechatBlockDays" BETWEEN 1 AND 3650
    AND "refusalBlockDays" BETWEEN 1 AND 3650
    AND "temporaryRefusalBlockDays" BETWEEN 1 AND 3650
    AND "connectedCooldownHours" BETWEEN 1 AND 8760
    AND "defaultFollowUpDays" BETWEEN 1 AND 365
    AND "commandTimeoutSeconds" BETWEEN 1 AND 300
    AND "companyLeaseSeconds" BETWEEN 1 AND 3600
    AND "sessionIdleTimeoutMinutes" BETWEEN 1 AND 1440
  ),
  CONSTRAINT "CrmDialSettings_work_windows" CHECK (
    "workdayStartMinute" BETWEEN 0 AND 1439
    AND "lunchStartMinute" BETWEEN 1 AND 1439
    AND "lunchStartMinute" > "workdayStartMinute"
    AND "lunchEndMinute" BETWEEN 2 AND 1440
    AND "lunchEndMinute" > "lunchStartMinute"
    AND "workdayEndMinute" BETWEEN 1 AND 1440
    AND "workdayEndMinute" > "lunchEndMinute"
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
CREATE UNIQUE INDEX "Contact_id_clientId_key" ON "Contact"("id", "clientId");
CREATE UNIQUE INDEX "SalesLead_id_clientId_key" ON "SalesLead"("id", "clientId");
CREATE UNIQUE INDEX "CrmPhoneNumber_clientId_phoneKey_key" ON "CrmPhoneNumber"("clientId", "phoneKey");
CREATE UNIQUE INDEX "CrmPhoneNumber_id_clientId_key" ON "CrmPhoneNumber"("id", "clientId");
CREATE INDEX "CrmPhoneNumber_clientId_autoDialAllowed_phoneType_active_idx" ON "CrmPhoneNumber"("clientId", "autoDialAllowed", "phoneType", "active");
CREATE INDEX "CrmPhoneNumber_companyKey_active_idx" ON "CrmPhoneNumber"("companyKey", "active");
CREATE INDEX "CrmPhoneNumber_phoneKey_idx" ON "CrmPhoneNumber"("phoneKey");
CREATE INDEX "CrmPhoneNumber_contactId_idx" ON "CrmPhoneNumber"("contactId");
CREATE UNIQUE INDEX "CrmDialSession_currentCommandId_key" ON "CrmDialSession"("currentCommandId");
CREATE UNIQUE INDEX "CrmDialSession_id_deviceId_key" ON "CrmDialSession"("id", "deviceId");
CREATE INDEX "CrmDialSession_startedById_status_startedAt_idx" ON "CrmDialSession"("startedById", "status", "startedAt");
CREATE INDEX "CrmDialSession_deviceId_status_idx" ON "CrmDialSession"("deviceId", "status");
CREATE UNIQUE INDEX "CrmDialCommand_operationId_key" ON "CrmDialCommand"("operationId");
CREATE UNIQUE INDEX "CrmDialCommand_id_clientId_key" ON "CrmDialCommand"("id", "clientId");
CREATE UNIQUE INDEX "CrmDialCommand_id_sessionId_companyKey_key" ON "CrmDialCommand"("id", "sessionId", "companyKey");
CREATE UNIQUE INDEX "CrmDialCommand_id_companyKey_phoneKey_key" ON "CrmDialCommand"("id", "companyKey", "phoneKey");
CREATE INDEX "CrmDialCommand_deviceId_status_expiresAt_idx" ON "CrmDialCommand"("deviceId", "status", "expiresAt");
CREATE INDEX "CrmDialCommand_sessionId_status_idx" ON "CrmDialCommand"("sessionId", "status");
CREATE INDEX "CrmDialCommand_salesLeadId_clientId_idx" ON "CrmDialCommand"("salesLeadId", "clientId");
CREATE INDEX "CrmDialCommand_phoneNumberId_clientId_idx" ON "CrmDialCommand"("phoneNumberId", "clientId");
CREATE INDEX "CrmDialCommand_companyKey_status_expiresAt_idx" ON "CrmDialCommand"("companyKey", "status", "expiresAt");
CREATE INDEX "CrmDialCommand_clientId_status_idx" ON "CrmDialCommand"("clientId", "status");
CREATE UNIQUE INDEX "CrmDialAttempt_commandId_key" ON "CrmDialAttempt"("commandId");
CREATE UNIQUE INDEX "CrmDialAttempt_eventOperationId_key" ON "CrmDialAttempt"("eventOperationId");
CREATE INDEX "CrmDialAttempt_companyKey_startedAt_idx" ON "CrmDialAttempt"("companyKey", "startedAt");
CREATE INDEX "CrmDialAttempt_phoneKey_startedAt_idx" ON "CrmDialAttempt"("phoneKey", "startedAt");
CREATE INDEX "CrmDialAttempt_operatorId_resultRecordedAt_idx" ON "CrmDialAttempt"("operatorId", "resultRecordedAt");
CREATE UNIQUE INDEX "CrmDialBlock_scope_scopeKey_reason_key" ON "CrmDialBlock"("scope", "scopeKey", "reason");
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

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1
  FROM "CrmDialSession"
  WHERE "id" = NEW."sessionId"
    AND "deviceId" = NEW."deviceId"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmDialCommand session/device mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmDialCommand_session_device_consistency';
  END IF;

  PERFORM 1
  FROM "SalesLead"
  WHERE "id" = NEW."salesLeadId"
    AND "clientId" = NEW."clientId"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmDialCommand salesLead/client mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmDialCommand_salesLead_client_consistency';
  END IF;

  PERFORM 1
  FROM "CrmPhoneNumber"
  WHERE "id" = NEW."phoneNumberId"
    AND "clientId" = NEW."clientId"
    AND "companyKey" = NEW."companyKey"
    AND "phoneKey" = NEW."phoneKey"
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmDialCommand phoneNumber client/company/phone mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmDialCommand_phoneNumber_scope_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_session_current_command()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."currentCommandId" IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM "CrmDialCommand"
  WHERE "id" = NEW."currentCommandId"
    AND "sessionId" = NEW."id"
    AND "deviceId" = NEW."deviceId"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmDialSession currentCommandId belongs to another session'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmDialSession_current_command_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_session_pointer()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."sessionId" IS DISTINCT FROM OLD."sessionId"
     OR NEW."deviceId" IS DISTINCT FROM OLD."deviceId" THEN
    PERFORM 1
    FROM "CrmDialSession"
    WHERE "currentCommandId" = OLD."id"
      AND (
        "id" <> NEW."sessionId"
        OR "deviceId" <> NEW."deviceId"
      )
    FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION 'CrmDialCommand session/device change would break current pointer'
        USING ERRCODE = '23503',
              CONSTRAINT = 'CrmDialCommand_session_pointer_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_session_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."deviceId" IS DISTINCT FROM OLD."deviceId" THEN
    PERFORM 1
    FROM "CrmDialCommand"
    WHERE "sessionId" = OLD."id"
      AND "deviceId" <> NEW."deviceId"
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'CrmDialSession device change would split commands'
        USING ERRCODE = '23503',
              CONSTRAINT = 'CrmDialSession_command_device_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_sales_lead_dial_commands()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."clientId" IS DISTINCT FROM OLD."clientId" THEN
    PERFORM 1
    FROM "CrmDialCommand"
    WHERE "salesLeadId" = OLD."id"
      AND "clientId" <> NEW."clientId"
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'SalesLead client change would split dial commands'
        USING ERRCODE = '23503',
              CONSTRAINT = 'SalesLead_command_client_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_phone_dial_commands()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."clientId" IS DISTINCT FROM OLD."clientId"
     OR NEW."companyKey" IS DISTINCT FROM OLD."companyKey"
     OR NEW."phoneKey" IS DISTINCT FROM OLD."phoneKey" THEN
    PERFORM 1
    FROM "CrmDialCommand"
    WHERE "phoneNumberId" = OLD."id"
      AND (
        "clientId" <> NEW."clientId"
        OR "companyKey" <> NEW."companyKey"
        OR "phoneKey" <> NEW."phoneKey"
      )
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'CrmPhoneNumber client/company/phone change would split dial commands'
        USING ERRCODE = '23503',
              CONSTRAINT = 'CrmPhoneNumber_command_scope_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_leases()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."sessionId" IS DISTINCT FROM OLD."sessionId"
     OR NEW."companyKey" IS DISTINCT FROM OLD."companyKey" THEN
    PERFORM 1
    FROM "CrmCompanyLease"
    WHERE "commandId" = OLD."id"
      AND (
        "sessionId" <> NEW."sessionId"
        OR "companyKey" <> NEW."companyKey"
      )
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'CrmDialCommand scope change would split its lease'
        USING ERRCODE = '23503',
              CONSTRAINT = 'CrmDialCommand_lease_scope_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_company_lease_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1
  FROM "CrmDialCommand"
  WHERE "id" = NEW."commandId"
    AND "sessionId" = NEW."sessionId"
    AND "companyKey" = NEW."companyKey"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmCompanyLease command/session/company mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmCompanyLease_command_scope_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_attempt_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1
  FROM "CrmDialCommand"
  WHERE "id" = NEW."commandId"
    AND "companyKey" = NEW."companyKey"
    AND "phoneKey" = NEW."phoneKey"
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmDialAttempt command/company/phone mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmDialAttempt_command_scope_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_attempts()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."companyKey" IS DISTINCT FROM OLD."companyKey"
     OR NEW."phoneKey" IS DISTINCT FROM OLD."phoneKey" THEN
    PERFORM 1
    FROM "CrmDialAttempt"
    WHERE "commandId" = OLD."id"
      AND (
        "companyKey" <> NEW."companyKey"
        OR "phoneKey" <> NEW."phoneKey"
      )
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'CrmDialCommand scope change would split its attempt'
        USING ERRCODE = '23503',
              CONSTRAINT = 'CrmDialCommand_attempt_scope_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_phone_number_client()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."contactId" IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1
  FROM "Contact"
  WHERE "id" = NEW."contactId"
    AND "clientId" = NEW."clientId"
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CrmPhoneNumber contact/client mismatch'
      USING ERRCODE = '23503',
            CONSTRAINT = 'CrmPhoneNumber_contact_client_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_contact_phone_clients()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."clientId" IS DISTINCT FROM OLD."clientId" THEN
    PERFORM 1
    FROM "CrmPhoneNumber"
    WHERE "contactId" = OLD."id"
      AND "clientId" <> NEW."clientId"
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION 'Contact client change would orphan CrmPhoneNumber'
        USING ERRCODE = '23503',
              CONSTRAINT = 'Contact_phone_number_client_consistency';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "CrmDialCommand_cross_subject_consistency"
BEFORE INSERT OR UPDATE OF
  "sessionId",
  "deviceId",
  "clientId",
  "salesLeadId",
  "phoneNumberId",
  "companyKey",
  "phoneKey"
ON "CrmDialCommand"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_command_refs();

CREATE TRIGGER "CrmDialSession_current_command_consistency"
BEFORE INSERT OR UPDATE OF "id", "currentCommandId", "deviceId"
ON "CrmDialSession"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_session_current_command();

CREATE TRIGGER "CrmDialCommand_session_pointer_consistency"
BEFORE UPDATE OF "id", "sessionId", "deviceId"
ON "CrmDialCommand"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_command_session_pointer();

CREATE TRIGGER "CrmDialSession_command_consistency"
BEFORE UPDATE OF "id", "deviceId"
ON "CrmDialSession"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_session_refs();

CREATE TRIGGER "SalesLead_command_consistency"
BEFORE UPDATE OF "id", "clientId"
ON "SalesLead"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_sales_lead_dial_commands();

CREATE TRIGGER "CrmPhoneNumber_command_consistency"
BEFORE UPDATE OF "id", "clientId", "companyKey", "phoneKey"
ON "CrmPhoneNumber"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_phone_dial_commands();

CREATE TRIGGER "CrmDialCommand_lease_consistency"
BEFORE UPDATE OF "id", "sessionId", "companyKey"
ON "CrmDialCommand"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_command_leases();

CREATE TRIGGER "CrmCompanyLease_command_scope_consistency"
BEFORE INSERT OR UPDATE OF "commandId", "sessionId", "companyKey"
ON "CrmCompanyLease"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_company_lease_refs();

CREATE TRIGGER "CrmDialAttempt_command_consistency"
BEFORE INSERT OR UPDATE OF "commandId", "companyKey", "phoneKey"
ON "CrmDialAttempt"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_attempt_refs();

CREATE TRIGGER "CrmDialCommand_attempt_consistency"
BEFORE UPDATE OF "id", "companyKey", "phoneKey"
ON "CrmDialCommand"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_command_attempts();

CREATE TRIGGER "CrmPhoneNumber_contact_client_consistency"
BEFORE INSERT OR UPDATE OF "contactId", "clientId"
ON "CrmPhoneNumber"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_phone_number_client();

CREATE TRIGGER "Contact_phone_number_client_consistency"
BEFORE UPDATE OF "id", "clientId"
ON "Contact"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_contact_phone_clients();

INSERT INTO "CrmDialSettings" ("id", "enabled", "timezone", "autoDialMobileOnly", "workdayStartMinute", "workdayEndMinute", "lunchStartMinute", "lunchEndMinute", "companyIntervalMinutes", "companyDistinctNumberLimit24h", "companyAttemptLimit24h", "unansweredLimit24h", "unansweredIntervalMinutes", "phoneAttemptLimit72h", "rateLimitCooldownDays", "shortCallThresholdSeconds", "wechatPauseSeconds", "wechatBlockDays", "refusalBlockDays", "temporaryRefusalBlockDays", "connectedCooldownHours", "defaultFollowUpDays", "commandTimeoutSeconds", "companyLeaseSeconds", "sessionIdleTimeoutMinutes") VALUES ('default', true, 'Asia/Shanghai', true, 540, 1080, 720, 840, 60, 2, 3, 2, 240, 3, 7, 10, 60, 14, 90, 30, 24, 3, 30, 180, 30) ON CONFLICT ("id") DO NOTHING;

-- 成功路径不泄漏 session 级锁超时；失败时连接关闭会释放。
RESET lock_timeout;
