-- CRM 自动跟进提醒扫描：按待办状态与到期日发现候选，
-- 并按机会公海状态、关闭状态与负责人复核有效任务。
CREATE INDEX "ClientFollowUp_status_dueAt_idx"
ON "ClientFollowUp"("status", "dueAt");

CREATE INDEX "SalesLead_poolStatus_closedAt_ownerId_idx"
ON "SalesLead"("poolStatus", "closedAt", "ownerId");
