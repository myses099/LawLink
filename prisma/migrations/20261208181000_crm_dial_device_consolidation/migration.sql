SET lock_timeout = '5s';

LOCK TABLE
  "CrmDialDevice",
  "CrmDialSession",
  "CrmDialCommand",
  "CrmCompanyLease"
IN SHARE ROW EXCLUSIVE MODE;

CREATE TEMP TABLE "crm_dial_device_duplicate_ids"
ON COMMIT DROP AS
SELECT "id"
FROM (
  SELECT
    "id",
    ROW_NUMBER() OVER (
      PARTITION BY "userId"
      ORDER BY
        (
          "lastHeartbeatAt" IS NOT NULL
          AND "lastHeartbeatAt"
            >= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
              - INTERVAL '90 seconds'
          AND "lastHeartbeatAt"
            <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        ) DESC,
        "lastHeartbeatAt" DESC NULLS LAST,
        CASE
          WHEN "appVersion" ~ '^[0-9]+(\.[0-9]+)*$'
            THEN regexp_split_to_array(
              "appVersion",
              '\.'
            )::numeric[]
          ELSE NULL
        END DESC NULLS LAST,
        "appVersion" COLLATE "C" DESC NULLS LAST,
        "createdAt" DESC,
        "id" DESC
    ) AS "rowNumber"
  FROM
    "CrmDialDevice"
  WHERE
    "revokedAt" IS NULL
) AS "ranked"
WHERE "rowNumber" > 1;

CREATE TEMP TABLE "crm_dial_device_revocation_command_ids" (
  "id" TEXT PRIMARY KEY
)
ON COMMIT DROP;

INSERT INTO "crm_dial_device_revocation_command_ids" (
  "id"
)
SELECT
  "id"
FROM
  "CrmDialCommand"
WHERE
  "deviceId" IN (
    SELECT "id"
    FROM "crm_dial_device_duplicate_ids"
  )
  AND "status" IN (
    'PENDING',
    'RECEIVED',
    'DIALING',
    'CALL_ENDED'
  );

UPDATE "CrmDialCommand"
SET
  "status" = 'CANCELED',
  "failureCode" = 'DEVICE_REVOKED',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE
  "id" IN (
    SELECT "id"
    FROM "crm_dial_device_revocation_command_ids"
  );

DELETE FROM "CrmCompanyLease"
WHERE
  "commandId" IN (
    SELECT "id"
    FROM "crm_dial_device_revocation_command_ids"
  );

UPDATE "CrmDialSession"
SET
  "currentCommandId" = NULL,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE
  "currentCommandId" IN (
    SELECT "id"
    FROM "crm_dial_device_revocation_command_ids"
  );

UPDATE "CrmDialSession"
SET
  "status" = 'PAUSED',
  "pauseReason" = 'DEVICE_REVOKED',
  "pausedAt" = CURRENT_TIMESTAMP,
  "lastActivityAt" = CURRENT_TIMESTAMP,
  "updatedAt" = CURRENT_TIMESTAMP
WHERE
  "deviceId" IN (
    SELECT "id"
    FROM "crm_dial_device_duplicate_ids"
  )
  AND "endedAt" IS NULL
  AND "status" IN (
    'ACTIVE',
    'PAUSED',
    'PAUSED_WECHAT'
  );

UPDATE "CrmDialDevice"
SET
  "revokedAt" = CURRENT_TIMESTAMP,
  "online" = false,
  "revocationReason" = 'DUPLICATE_CONSOLIDATION',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE
  "id" IN (
    SELECT "id"
    FROM "crm_dial_device_duplicate_ids"
  );

DROP TABLE "crm_dial_device_revocation_command_ids";
DROP TABLE "crm_dial_device_duplicate_ids";

CREATE UNIQUE INDEX "CrmDialDevice_fingerprint_active_key"
  ON "CrmDialDevice" ("fingerprintHash")
  WHERE "revokedAt" IS NULL AND "fingerprintHash" IS NOT NULL;

CREATE UNIQUE INDEX "CrmDialDevice_user_active_key"
  ON "CrmDialDevice" ("userId")
  WHERE "revokedAt" IS NULL;

RESET lock_timeout;
