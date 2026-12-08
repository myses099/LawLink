ALTER TABLE "CrmDialSettings"
  ADD COLUMN "sweepRoundNumber" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "sweepRoundStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "sweepCursorSortKey" TEXT,
  ADD COLUMN "sweepCursorClientId" TEXT;

ALTER TABLE "CrmDialSettings"
  ADD CONSTRAINT "CrmDialSettings_sweepRoundNumber_check"
  CHECK ("sweepRoundNumber" BETWEEN 1 AND 2147483647);
