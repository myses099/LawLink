SET lock_timeout = '5s';

CREATE INDEX "Notification_refType_refId_createdAt_idx"
ON "Notification"("refType", "refId", "createdAt");

RESET lock_timeout;
