ALTER TABLE "LeadPoolRule"
  ADD COLUMN "maxOwnershipDays" INTEGER DEFAULT 60,
  ADD COLUMN "dailySelfClaimLimit" INTEGER DEFAULT 50,
  ADD COLUMN "claimCooldownHours" INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN "maxFutureFollowUpDays" INTEGER NOT NULL DEFAULT 30;

UPDATE "LeadPoolRule"
SET "maxActiveLeads" = COALESCE("maxActiveLeads", 300)
WHERE "id" = 'default';

ALTER TABLE "LeadPoolRule"
  ALTER COLUMN "maxActiveLeads" SET DEFAULT 300;

ALTER TABLE "LeadPoolRule"
  ADD CONSTRAINT "LeadPoolRule_maxOwnershipDays_check"
    CHECK ("maxOwnershipDays" IS NULL OR "maxOwnershipDays" BETWEEN 1 AND 3650),
  ADD CONSTRAINT "LeadPoolRule_dailySelfClaimLimit_check"
    CHECK ("dailySelfClaimLimit" IS NULL OR "dailySelfClaimLimit" BETWEEN 1 AND 1000),
  ADD CONSTRAINT "LeadPoolRule_claimCooldownHours_check"
    CHECK ("claimCooldownHours" BETWEEN 0 AND 8760),
  ADD CONSTRAINT "LeadPoolRule_maxFutureFollowUpDays_check"
    CHECK ("maxFutureFollowUpDays" BETWEEN 1 AND 365);
