SET lock_timeout = '5s';

ALTER TABLE "CrmDialSession"
ADD COLUMN "candidateCursor" TEXT;

ALTER TABLE "CrmDialSession"
DROP CONSTRAINT "CrmDialSession_candidate_offset_nonnegative";

ALTER TABLE "CrmDialSession"
DROP COLUMN "candidateOffset";

RESET lock_timeout;
