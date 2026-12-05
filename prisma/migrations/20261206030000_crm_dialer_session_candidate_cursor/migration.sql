SET lock_timeout = '5s';

ALTER TABLE "CrmDialSession"
ADD COLUMN "candidateOffset" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "CrmDialSession"
ADD CONSTRAINT "CrmDialSession_candidate_offset_nonnegative"
CHECK ("candidateOffset" >= 0);

RESET lock_timeout;
