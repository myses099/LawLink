SET lock_timeout = '5s';

CREATE INDEX "Client_idNumberBlind_type_idx"
ON "Client"("idNumberBlind", "type");

RESET lock_timeout;
