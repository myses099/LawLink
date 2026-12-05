SET lock_timeout = '5s';

UPDATE "CrmDialSettings"
SET
  "commandTimeoutSeconds" = 30,
  "companyLeaseSeconds" = GREATEST("companyLeaseSeconds", 60);

UPDATE "CrmCompanyLease" AS lease
SET "expiresAt" = command."expiresAt"
FROM "CrmDialCommand" AS command
WHERE lease."commandId" = command."id"
  AND lease."expiresAt" < command."expiresAt";

ALTER TABLE "CrmDialSettings"
ADD CONSTRAINT "CrmDialSettings_command_timeout_fixed"
CHECK ("commandTimeoutSeconds" = 30);

ALTER TABLE "CrmDialSettings"
ADD CONSTRAINT "CrmDialSettings_company_lease_covers_command"
CHECK (
  "companyLeaseSeconds" >= "commandTimeoutSeconds" + 30
);

CREATE OR REPLACE FUNCTION lawlink_validate_crm_company_lease_expiry()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "CrmDialCommand" AS command
    WHERE command."id" = NEW."commandId"
      AND NEW."expiresAt" < command."expiresAt"
  ) THEN
    RAISE EXCEPTION 'CrmCompanyLease expiry must cover its command'
      USING ERRCODE = '23514',
            CONSTRAINT = 'CrmCompanyLease_expiry_consistency';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION lawlink_validate_crm_dial_command_lease_coverage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt"
     AND EXISTS (
       SELECT 1
       FROM "CrmCompanyLease" AS command
       WHERE command."commandId" = NEW."id"
         AND NEW."expiresAt" > command."expiresAt"
     ) THEN
    RAISE EXCEPTION 'CrmDialCommand expiry cannot exceed its lease'
      USING ERRCODE = '23514',
            CONSTRAINT = 'CrmDialCommand_lease_coverage';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "CrmCompanyLease_expiry_consistency"
ON "CrmCompanyLease";

CREATE TRIGGER "CrmCompanyLease_expiry_consistency"
BEFORE INSERT OR UPDATE OF "commandId", "expiresAt"
ON "CrmCompanyLease"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_company_lease_expiry();

DROP TRIGGER IF EXISTS "CrmDialCommand_lease_coverage"
ON "CrmDialCommand";

CREATE TRIGGER "CrmDialCommand_lease_coverage"
BEFORE UPDATE OF "expiresAt"
ON "CrmDialCommand"
FOR EACH ROW
EXECUTE FUNCTION lawlink_validate_crm_dial_command_lease_coverage();

RESET lock_timeout;
