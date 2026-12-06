-- This file is executed after `prisma migrate deploy` by
-- `scripts/prisma-migrate-deploy.mjs`, outside Prisma's migration transaction.
SET lock_timeout = '5s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS "ClientActivity_createdById_outcome_visitAt_idx"
ON "ClientActivity"("createdById", "outcome", "visitAt");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "Notification_refType_refId_createdAt_idx"
ON "Notification"("refType", "refId", "createdAt");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "ClientFollowUp_status_dueAt_idx"
ON "ClientFollowUp"("status", "dueAt");

CREATE INDEX CONCURRENTLY IF NOT EXISTS "SalesLead_poolStatus_closedAt_ownerId_idx"
ON "SalesLead"("poolStatus", "closedAt", "ownerId");
