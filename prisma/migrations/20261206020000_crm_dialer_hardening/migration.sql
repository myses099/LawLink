SET lock_timeout = '5s';

CREATE INDEX "CrmDialCommand_pending_expiresAt_idx"
ON "CrmDialCommand"("expiresAt")
WHERE "status" = 'PENDING';

CREATE UNIQUE INDEX "CrmOperationReceipt_dial_pair_operationId_key"
ON "CrmOperationReceipt"("operationId")
WHERE "action" = 'CRM_DIAL_DEVICE_PAIR';

RESET lock_timeout;
