BEGIN;

CREATE TYPE "EquipmentCategory" AS ENUM ('PHONE', 'HEADSET', 'OTHER');
CREATE TYPE "EquipmentState" AS ENUM ('IN_STOCK', 'IN_USE', 'UNVERIFIED', 'MISSING');
CREATE TYPE "EquipmentHandoverKind" AS ENUM ('ISSUE', 'TRANSFER', 'RETURN');
CREATE TYPE "EquipmentHandoverState" AS ENUM ('PENDING', 'CONFIRMED', 'REJECTED', 'CANCELLED');
CREATE TYPE "EquipmentEventKind" AS ENUM ('REGISTERED', 'HANDOVER_REQUESTED', 'HANDOVER_CONFIRMED', 'HANDOVER_REJECTED', 'HANDOVER_CANCELLED', 'CHECK_SEEN', 'CHECK_MISSING', 'CHECK_DIFFERENCE');

CREATE TABLE "EquipmentAsset" (
    "id" TEXT NOT NULL,
    "tag" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" "EquipmentCategory" NOT NULL,
    "model" TEXT,
    "serial" TEXT,
    "location" TEXT NOT NULL,
    "accessories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "state" "EquipmentState" NOT NULL DEFAULT 'IN_STOCK',
    "holderId" TEXT,
    "dueOn" DATE,
    "issueNote" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EquipmentAsset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EquipmentAsset_tag_format" CHECK (length("tag") BETWEEN 1 AND 32 AND "tag" ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'),
    CONSTRAINT "EquipmentAsset_custody" CHECK (
      ("state" = 'IN_USE' AND "holderId" IS NOT NULL)
      OR ("state" IN ('IN_STOCK','UNVERIFIED') AND "holderId" IS NULL)
      OR ("state" = 'MISSING')
    ),
    CONSTRAINT "EquipmentAsset_due_on_custody" CHECK ("dueOn" IS NULL OR "holderId" IS NOT NULL)
);

CREATE TABLE "EquipmentHandover" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "kind" "EquipmentHandoverKind" NOT NULL,
    "state" "EquipmentHandoverState" NOT NULL DEFAULT 'PENDING',
    "initiatedById" TEXT NOT NULL,
    "fromUserId" TEXT,
    "toUserId" TEXT,
    "accessories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "dueOn" DATE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "decisionNote" TEXT,
    CONSTRAINT "EquipmentHandover_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "EquipmentHandover_parties" CHECK (
      ("kind" = 'ISSUE' AND "fromUserId" IS NULL AND "toUserId" IS NOT NULL)
      OR ("kind" = 'TRANSFER' AND "fromUserId" IS NOT NULL AND "toUserId" IS NOT NULL AND "fromUserId" <> "toUserId")
      OR ("kind" = 'RETURN' AND "fromUserId" IS NOT NULL AND "toUserId" IS NULL AND "dueOn" IS NULL)
    ),
    CONSTRAINT "EquipmentHandover_decision" CHECK (
      ("state" = 'PENDING' AND "decidedAt" IS NULL AND "decidedById" IS NULL)
      OR ("state" <> 'PENDING' AND "decidedAt" IS NOT NULL AND "decidedById" IS NOT NULL)
    )
);

CREATE TABLE "EquipmentEvent" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "handoverId" TEXT,
    "actorId" TEXT NOT NULL,
    "kind" "EquipmentEventKind" NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EquipmentEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EquipmentAsset_tag_key" ON "EquipmentAsset"("tag");
CREATE INDEX "EquipmentAsset_holderId_state_idx" ON "EquipmentAsset"("holderId", "state");
CREATE INDEX "EquipmentAsset_state_dueOn_idx" ON "EquipmentAsset"("state", "dueOn");
CREATE INDEX "EquipmentHandover_assetId_createdAt_idx" ON "EquipmentHandover"("assetId", "createdAt");
CREATE INDEX "EquipmentHandover_fromUserId_state_idx" ON "EquipmentHandover"("fromUserId", "state");
CREATE INDEX "EquipmentHandover_toUserId_state_idx" ON "EquipmentHandover"("toUserId", "state");
CREATE INDEX "EquipmentHandover_initiatedById_state_idx" ON "EquipmentHandover"("initiatedById", "state");
CREATE UNIQUE INDEX "EquipmentHandover_one_pending_per_asset" ON "EquipmentHandover"("assetId") WHERE "state" = 'PENDING';
CREATE INDEX "EquipmentEvent_assetId_createdAt_idx" ON "EquipmentEvent"("assetId", "createdAt");
CREATE INDEX "EquipmentEvent_handoverId_idx" ON "EquipmentEvent"("handoverId");

ALTER TABLE "EquipmentAsset" ADD CONSTRAINT "EquipmentAsset_holderId_fkey" FOREIGN KEY ("holderId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentHandover" ADD CONSTRAINT "EquipmentHandover_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "EquipmentAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentHandover" ADD CONSTRAINT "EquipmentHandover_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentHandover" ADD CONSTRAINT "EquipmentHandover_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentHandover" ADD CONSTRAINT "EquipmentHandover_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentHandover" ADD CONSTRAINT "EquipmentHandover_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentEvent" ADD CONSTRAINT "EquipmentEvent_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "EquipmentAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentEvent" ADD CONSTRAINT "EquipmentEvent_handoverId_fkey" FOREIGN KEY ("handoverId") REFERENCES "EquipmentHandover"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EquipmentEvent" ADD CONSTRAINT "EquipmentEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
