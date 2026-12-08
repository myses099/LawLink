ALTER TABLE "LeadPoolRule"
  DROP CONSTRAINT "LeadPoolRule_max_active_leads_range",
  ADD CONSTRAINT "LeadPoolRule_max_active_leads_range"
    CHECK ("maxActiveLeads" IS NULL OR "maxActiveLeads" BETWEEN 1 AND 3000);

ALTER TABLE "LeadPoolRule"
  ALTER COLUMN "maxActiveLeads" SET DEFAULT 3000,
  ALTER COLUMN "dailySelfClaimLimit" SET DEFAULT 1000;

UPDATE "LeadPoolRule"
SET
  "maxActiveLeads" = 3000,
  "dailySelfClaimLimit" = 1000,
  "version" = "version" + 1,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "id" = 'default';
