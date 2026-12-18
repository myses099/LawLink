BEGIN;

-- 1. 可维护的设备类别与保管方式
CREATE TYPE "EquipmentCustodyMode" AS ENUM ('ASSIGNED', 'LOAN', 'FIXED');
CREATE TYPE "EquipmentRequestState" AS ENUM ('PENDING', 'APPROVED', 'COMPLETED', 'REJECTED', 'CANCELLED');
CREATE TYPE "EquipmentLossStatus" AS ENUM ('OPEN', 'CLOSED');
CREATE TYPE "EquipmentLossType" AS ENUM ('LOST', 'STOLEN', 'OTHER');
CREATE TYPE "EquipmentLossResolution" AS ENUM ('FOUND', 'NO_LIABILITY', 'REPAIR_OR_REPLACE', 'WARRANTY_OR_INSURANCE', 'COMPENSATION', 'WRITE_OFF');

CREATE TABLE "EquipmentCategoryOption" (
  "id" TEXT NOT NULL,
  "groupName" VARCHAR(30) NOT NULL,
  "name" VARCHAR(40) NOT NULL,
  "normalizedName" VARCHAR(40) NOT NULL,
  "defaultCustodyMode" "EquipmentCustodyMode" NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EquipmentCategoryOption_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EquipmentCategoryOption_normalizedName_key"
  ON "EquipmentCategoryOption"("normalizedName");
CREATE INDEX "EquipmentCategoryOption_active_sortOrder_idx"
  ON "EquipmentCategoryOption"("active", "sortOrder");

INSERT INTO "EquipmentCategoryOption" (
  "id", "groupName", "name", "normalizedName", "defaultCustodyMode", "active", "sortOrder", "updatedAt"
) VALUES
  ('eqcat_phone', '通信办公', '工作手机', '工作手机', 'ASSIGNED', true, 10, CURRENT_TIMESTAMP),
  ('eqcat_headset', '通信办公', '耳机套装', '耳机套装', 'ASSIGNED', true, 20, CURRENT_TIMESTAMP),
  ('eqcat_walkie', '通信办公', '对讲机', '对讲机', 'LOAN', true, 30, CURRENT_TIMESTAMP),
  ('eqcat_router', '网络设备', '路由器', '路由器', 'LOAN', true, 40, CURRENT_TIMESTAMP),
  ('eqcat_switch', '网络设备', '交换机', '交换机', 'LOAN', true, 50, CURRENT_TIMESTAMP),
  ('eqcat_ap', '网络设备', '无线 AP', '无线 ap', 'LOAN', true, 60, CURRENT_TIMESTAMP),
  ('eqcat_smart_speaker', '会议与音频', '智能音箱', '智能音箱', 'LOAN', true, 70, CURRENT_TIMESTAMP),
  ('eqcat_conference_camera', '会议与音频', '会议摄像头', '会议摄像头', 'LOAN', true, 80, CURRENT_TIMESTAMP),
  ('eqcat_microphone', '会议与音频', '麦克风', '麦克风', 'LOAN', true, 90, CURRENT_TIMESTAMP),
  ('eqcat_projector', '会议与音频', '投影仪', '投影仪', 'LOAN', true, 100, CURRENT_TIMESTAMP),
  ('eqcat_printer', '办公设备', '打印机', '打印机', 'FIXED', true, 110, CURRENT_TIMESTAMP),
  ('eqcat_scanner', '办公设备', '扫描仪', '扫描仪', 'FIXED', true, 120, CURRENT_TIMESTAMP),
  ('eqcat_shredder', '办公设备', '碎纸机', '碎纸机', 'FIXED', true, 130, CURRENT_TIMESTAMP),
  ('eqcat_coffee_machine', '生活电器', '咖啡机', '咖啡机', 'FIXED', true, 140, CURRENT_TIMESTAMP),
  ('eqcat_water_heater', '生活电器', '热水器', '热水器', 'FIXED', true, 150, CURRENT_TIMESTAMP),
  ('eqcat_fridge', '生活电器', '冰箱', '冰箱', 'FIXED', true, 160, CURRENT_TIMESTAMP),
  ('eqcat_microwave', '生活电器', '微波炉', '微波炉', 'FIXED', true, 170, CURRENT_TIMESTAMP),
  ('eqcat_air_purifier', '生活电器', '空气净化器', '空气净化器', 'FIXED', true, 180, CURRENT_TIMESTAMP),
  ('eqcat_other', '其他', '其他设备', '其他设备', 'LOAN', true, 999, CURRENT_TIMESTAMP);

ALTER TABLE "EquipmentAsset"
  ADD COLUMN "categoryId" TEXT,
  ADD COLUMN "custodyMode" "EquipmentCustodyMode",
  ADD COLUMN "department" TEXT,
  ADD COLUMN "responsibleUserId" TEXT,
  ADD COLUMN "purchaseDate" DATE,
  ADD COLUMN "purchasePriceCents" INTEGER,
  ADD COLUMN "supplier" TEXT,
  ADD COLUMN "purchaseReference" TEXT,
  ADD COLUMN "warrantyExpiresOn" DATE,
  ADD COLUMN "usefulLifeMonths" INTEGER,
  ADD COLUMN "residualRateBps" INTEGER;

UPDATE "EquipmentAsset"
SET
  "categoryId" = CASE "category"::text
    WHEN 'PHONE' THEN 'eqcat_phone'
    WHEN 'HEADSET' THEN 'eqcat_headset'
    ELSE 'eqcat_other'
  END,
  "custodyMode" = CASE "category"::text
    WHEN 'PHONE' THEN 'ASSIGNED'::"EquipmentCustodyMode"
    WHEN 'HEADSET' THEN 'ASSIGNED'::"EquipmentCustodyMode"
    ELSE 'LOAN'::"EquipmentCustodyMode"
  END;

ALTER TABLE "EquipmentAsset"
  ALTER COLUMN "categoryId" SET NOT NULL,
  ALTER COLUMN "custodyMode" SET NOT NULL;

ALTER TABLE "EquipmentAsset"
  ADD CONSTRAINT "EquipmentAsset_categoryId_fkey"
    FOREIGN KEY ("categoryId") REFERENCES "EquipmentCategoryOption"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentAsset_responsibleUserId_fkey"
    FOREIGN KEY ("responsibleUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentAsset_purchase_price_nonnegative"
    CHECK ("purchasePriceCents" IS NULL OR "purchasePriceCents" >= 0),
  ADD CONSTRAINT "EquipmentAsset_useful_life_positive"
    CHECK ("usefulLifeMonths" IS NULL OR "usefulLifeMonths" > 0),
  ADD CONSTRAINT "EquipmentAsset_residual_rate_range"
    CHECK ("residualRateBps" IS NULL OR ("residualRateBps" >= 0 AND "residualRateBps" <= 10000)),
  ADD CONSTRAINT "EquipmentAsset_purchase_dates_order"
    CHECK ("warrantyExpiresOn" IS NULL OR "purchaseDate" IS NULL OR "warrantyExpiresOn" >= "purchaseDate"),
  ADD CONSTRAINT "EquipmentAsset_fixed_responsible"
    CHECK ("custodyMode" <> 'FIXED' OR "responsibleUserId" IS NOT NULL),
  ADD CONSTRAINT "EquipmentAsset_fixed_custody"
    CHECK ("custodyMode" <> 'FIXED' OR "holderId" IS NULL);

CREATE INDEX "EquipmentAsset_categoryId_idx" ON "EquipmentAsset"("categoryId");
CREATE INDEX "EquipmentAsset_custodyMode_state_idx" ON "EquipmentAsset"("custodyMode", "state");
CREATE INDEX "EquipmentAsset_responsibleUserId_idx" ON "EquipmentAsset"("responsibleUserId");

ALTER TABLE "EquipmentAsset" DROP COLUMN "category";
DROP TYPE "EquipmentCategory";

-- 2. 员工借用申请：批准后仍通过 EquipmentHandover 完成本人签收
CREATE TABLE "EquipmentRequest" (
  "id" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "requesterId" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "dueOn" DATE NOT NULL,
  "state" "EquipmentRequestState" NOT NULL DEFAULT 'PENDING',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedAt" TIMESTAMP(3),
  "decidedById" TEXT,
  "decisionNote" TEXT,
  "handoverId" TEXT,
  "completedAt" TIMESTAMP(3),
  CONSTRAINT "EquipmentRequest_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentRequest_decision_fields" CHECK (
    ("state" = 'PENDING' AND "decidedAt" IS NULL AND "decidedById" IS NULL)
    OR ("state" <> 'PENDING' AND "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL)
  ),
  CONSTRAINT "EquipmentRequest_completed_fields" CHECK (
    ("state" = 'COMPLETED' AND "completedAt" IS NOT NULL AND "handoverId" IS NOT NULL)
    OR ("state" <> 'COMPLETED')
  )
);

CREATE UNIQUE INDEX "EquipmentRequest_handoverId_key" ON "EquipmentRequest"("handoverId");
CREATE INDEX "EquipmentRequest_assetId_state_idx" ON "EquipmentRequest"("assetId", "state");
CREATE INDEX "EquipmentRequest_requesterId_state_idx" ON "EquipmentRequest"("requesterId", "state");
CREATE INDEX "EquipmentRequest_state_createdAt_idx" ON "EquipmentRequest"("state", "createdAt");
CREATE UNIQUE INDEX "EquipmentRequest_one_active_per_asset"
  ON "EquipmentRequest"("assetId") WHERE "state" IN ('PENDING', 'APPROVED');

ALTER TABLE "EquipmentRequest"
  ADD CONSTRAINT "EquipmentRequest_assetId_fkey"
    FOREIGN KEY ("assetId") REFERENCES "EquipmentAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentRequest_requesterId_fkey"
    FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentRequest_decidedById_fkey"
    FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentRequest_handoverId_fkey"
    FOREIGN KEY ("handoverId") REFERENCES "EquipmentHandover"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. 丢失事件与报失时的采购价值快照
CREATE TABLE "EquipmentLossCase" (
  "id" TEXT NOT NULL,
  "assetId" TEXT NOT NULL,
  "reporterId" TEXT NOT NULL,
  "status" "EquipmentLossStatus" NOT NULL DEFAULT 'OPEN',
  "lossType" "EquipmentLossType" NOT NULL DEFAULT 'LOST',
  "description" TEXT NOT NULL,
  "lastSeenLocation" TEXT,
  "resolution" "EquipmentLossResolution",
  "resolutionNote" TEXT,
  "compensationAmountCents" INTEGER,
  "bookNetValueCents" INTEGER,
  "snapshotPurchasePriceCents" INTEGER,
  "snapshotPurchaseDate" DATE,
  "snapshotWarrantyExpiresOn" DATE,
  "snapshotUsefulLifeMonths" INTEGER,
  "snapshotResidualRateBps" INTEGER,
  "snapshotReferenceValueCents" INTEGER,
  "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "closedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EquipmentLossCase_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentLossCase_amounts_nonnegative" CHECK (
    ("compensationAmountCents" IS NULL OR "compensationAmountCents" >= 0)
    AND ("bookNetValueCents" IS NULL OR "bookNetValueCents" >= 0)
  ),
  CONSTRAINT "EquipmentLossCase_closed_fields" CHECK (
    ("status" = 'OPEN' AND "resolution" IS NULL AND "closedAt" IS NULL)
    OR ("status" = 'CLOSED' AND "resolution" IS NOT NULL AND "closedAt" IS NOT NULL
      AND "approvedById" IS NOT NULL AND "approvedAt" IS NOT NULL)
  )
);

CREATE INDEX "EquipmentLossCase_assetId_status_idx" ON "EquipmentLossCase"("assetId", "status");
CREATE INDEX "EquipmentLossCase_status_createdAt_idx" ON "EquipmentLossCase"("status", "createdAt");
CREATE UNIQUE INDEX "EquipmentLossCase_one_open_per_asset"
  ON "EquipmentLossCase"("assetId") WHERE "status" = 'OPEN';

ALTER TABLE "EquipmentLossCase"
  ADD CONSTRAINT "EquipmentLossCase_assetId_fkey"
    FOREIGN KEY ("assetId") REFERENCES "EquipmentAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentLossCase_reporterId_fkey"
    FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "EquipmentLossCase_approvedById_fkey"
    FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
