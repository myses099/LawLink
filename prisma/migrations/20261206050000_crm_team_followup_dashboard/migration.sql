SET lock_timeout = '5s';

CREATE INDEX "ClientActivity_createdById_outcome_visitAt_idx"
ON "ClientActivity"("createdById", "outcome", "visitAt");

RESET lock_timeout;
