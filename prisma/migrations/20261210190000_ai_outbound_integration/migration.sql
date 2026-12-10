-- AI 外呼平台 A/B 意向客户同步台账。
-- 只保存手机号盲索引与末四位，不保存原始手机号、录音或逐字稿。

CREATE TYPE "AiOutboundLeadStatus" AS ENUM (
    'PENDING',
    'IMPORTED',
    'SKIPPED',
    'FAILED'
);

CREATE TABLE "AiOutboundLeadRecord" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'telrobot',
    "externalTaskId" TEXT NOT NULL,
    "externalRecordId" TEXT NOT NULL,
    "externalTaskName" TEXT NOT NULL,
    "phoneKey" VARCHAR(64) NOT NULL,
    "phoneLast4" VARCHAR(4) NOT NULL,
    "intentLevel" "LeadIntentLevel" NOT NULL,
    "intentionTag" TEXT NOT NULL,
    "summary" TEXT,
    "tags" TEXT[],
    "callStartedAt" TIMESTAMP(3) NOT NULL,
    "callAnsweredAt" TIMESTAMP(3),
    "durationMs" INTEGER NOT NULL,
    "status" "AiOutboundLeadStatus" NOT NULL DEFAULT 'PENDING',
    "clientId" TEXT,
    "salesLeadId" TEXT,
    "activityId" TEXT,
    "failureCode" TEXT,
    "failureMessage" TEXT,
    "importedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AiOutboundLeadRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiOutboundLeadRecord_provider_externalRecordId_key"
ON "AiOutboundLeadRecord"("provider", "externalRecordId");

CREATE UNIQUE INDEX "AiOutboundLeadRecord_activityId_key"
ON "AiOutboundLeadRecord"("activityId");

CREATE INDEX "AiOutboundLeadRecord_status_createdAt_idx"
ON "AiOutboundLeadRecord"("status", "createdAt");

CREATE INDEX "AiOutboundLeadRecord_externalTaskId_callStartedAt_idx"
ON "AiOutboundLeadRecord"("externalTaskId", "callStartedAt");

CREATE INDEX "AiOutboundLeadRecord_phoneKey_idx"
ON "AiOutboundLeadRecord"("phoneKey");

ALTER TABLE "AiOutboundLeadRecord"
ADD CONSTRAINT "AiOutboundLeadRecord_clientId_fkey"
FOREIGN KEY ("clientId") REFERENCES "Client"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AiOutboundLeadRecord"
ADD CONSTRAINT "AiOutboundLeadRecord_salesLeadId_fkey"
FOREIGN KEY ("salesLeadId") REFERENCES "SalesLead"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AiOutboundLeadRecord"
ADD CONSTRAINT "AiOutboundLeadRecord_activityId_fkey"
FOREIGN KEY ("activityId") REFERENCES "ClientActivity"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
