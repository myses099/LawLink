SET lock_timeout = '5s';

ALTER TABLE "CrmDialDevice"
  ADD COLUMN "fingerprintHash" VARCHAR(64),
  ADD COLUMN "revocationReason" TEXT;

ALTER TABLE "CrmDialCommand"
  ADD COLUMN "legalRepresentativeSnapshot" TEXT;

RESET lock_timeout;
