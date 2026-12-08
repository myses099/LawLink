SET lock_timeout = '5s';

ALTER TABLE "CrmDialDevice"
  ADD COLUMN "fingerprintHash" VARCHAR(64),
  ADD COLUMN "revocationReason" TEXT;

ALTER TABLE "CrmDialCommand"
  ADD COLUMN "legalRepresentativeSnapshot" TEXT;

WITH ranked_active_devices AS (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "userId"
      ORDER BY "lastHeartbeatAt" DESC NULLS LAST, "id" ASC
    ) AS row_number
  FROM
    "CrmDialDevice"
  WHERE
    "revokedAt" IS NULL
)
UPDATE "CrmDialDevice"
SET
  "revokedAt" = CURRENT_TIMESTAMP,
  "online" = false,
  "revocationReason" = 'DUPLICATE_CONSOLIDATION'
FROM ranked_active_devices
WHERE
  "CrmDialDevice"."id" = ranked_active_devices."id"
  AND ranked_active_devices.row_number > 1;

CREATE UNIQUE INDEX "CrmDialDevice_fingerprint_active_key"
  ON "CrmDialDevice" ("fingerprintHash")
  WHERE "revokedAt" IS NULL AND "fingerprintHash" IS NOT NULL;

CREATE UNIQUE INDEX "CrmDialDevice_user_active_key"
  ON "CrmDialDevice" ("userId")
  WHERE "revokedAt" IS NULL;

RESET lock_timeout;
