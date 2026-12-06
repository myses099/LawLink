"use server";

import { Prisma } from "@prisma/client";
import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import { prisma } from "@/lib/prisma";
import { crmScopeFor } from "@/lib/roles/catalog";
import { resolveRoleUser } from "@/lib/roles/service";
import { auditTx } from "@/server/audit";
import { requireCrmManagementSession } from "./management";

const REMINDER_DEDUPE_WINDOW_MS = 60 * 60 * 1000;
const MANUAL_REMINDER_REF_TYPE = "CrmFollowUpManualReminder";
const INVALID_FOLLOW_UP_MESSAGE = "跟进任务编号无效";
const UNAVAILABLE_FOLLOW_UP_MESSAGE =
  "该跟进任务当前不可催办，请刷新后重试";

const reminderInputSchema = z
  .object({
    followUpId: z.string().cuid(),
  })
  .strict();

function hasCrmReadForAssignedLead(
  roleUser: Awaited<ReturnType<typeof resolveRoleUser>>,
  ownerId: string | null,
  assigneeId: string,
) {
  if (!roleUser.enabled) return false;
  const scope = crmScopeFor(roleUser, "crm.read");
  return (
    scope === "ALL" ||
    (scope === "OWN" && ownerId === assigneeId)
  );
}

export async function sendCrmFollowUpReminder(input: unknown) {
  const parsed = reminderInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ActionError(INVALID_FOLLOW_UP_MESSAGE);
  }
  const { followUpId } = parsed.data;
  const session = await requireCrmManagementSession();

  await prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw(Prisma.sql`
        SELECT 1 AS "locked"
        FROM pg_advisory_xact_lock(
          hashtextextended(
            'lawlink:crm:follow-up-reminder:v1:' || ${followUpId},
            0
          )
        )
      `);

      const [lockedFollowUp] = await tx.$queryRaw<
        Array<{ id: string; salesLeadId: string }>
      >(Prisma.sql`
        SELECT "id", "salesLeadId"
        FROM "ClientFollowUp"
        WHERE "id" = ${followUpId}
        FOR UPDATE
      `);
      if (!lockedFollowUp) {
        throw new ActionError(UNAVAILABLE_FOLLOW_UP_MESSAGE);
      }

      const [lockedSalesLead] = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT "id"
          FROM "SalesLead"
          WHERE "id" = ${lockedFollowUp.salesLeadId}
          FOR UPDATE
        `,
      );
      if (!lockedSalesLead) {
        throw new ActionError(UNAVAILABLE_FOLLOW_UP_MESSAGE);
      }

      const followUp = await tx.clientFollowUp.findUnique({
        where: { id: followUpId },
        select: {
          id: true,
          salesLeadId: true,
          assigneeId: true,
          title: true,
          dueAt: true,
          status: true,
          salesLead: {
            select: {
              id: true,
              title: true,
              ownerId: true,
              closedAt: true,
              poolStatus: true,
              client: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
          assignee: {
            select: {
              id: true,
              active: true,
              role: true,
            },
          },
        },
      });
      if (!followUp || !followUp.assignee) {
        throw new ActionError(UNAVAILABLE_FOLLOW_UP_MESSAGE);
      }

      const assigneeRole = await resolveRoleUser(
        followUp.assigneeId,
        followUp.assignee.role,
        tx,
      );
      if (
        followUp.status !== "PENDING" ||
        followUp.salesLead.closedAt !== null ||
        !["OWNED", "WARNING"].includes(followUp.salesLead.poolStatus) ||
        followUp.salesLead.ownerId !== followUp.assigneeId ||
        !followUp.assignee.active ||
        !assigneeRole.enabled ||
        !hasCrmReadForAssignedLead(
          assigneeRole,
          followUp.salesLead.ownerId,
          followUp.assigneeId,
        )
      ) {
        throw new ActionError(UNAVAILABLE_FOLLOW_UP_MESSAGE);
      }

      const recentReminder = await tx.notification.findFirst({
        where: {
          refType: MANUAL_REMINDER_REF_TYPE,
          refId: followUp.id,
          createdAt: {
            gte: new Date(Date.now() - REMINDER_DEDUPE_WINDOW_MS),
          },
        },
        select: { id: true },
      });
      if (recentReminder) {
        throw new ActionError("该跟进任务一小时内已催办，请稍后再试");
      }

      const priority =
        followUp.dueAt.getTime() < Date.now() ? "HIGH" : "NORMAL";

      await tx.notification.create({
        data: {
          userId: followUp.assigneeId,
          type: "SYSTEM",
          priority,
          title: "主管催办：客户跟进",
          content: `${followUp.salesLead.client.name}：${followUp.title}`,
          href: `/crm/leads/${followUp.salesLeadId}`,
          refType: MANUAL_REMINDER_REF_TYPE,
          refId: followUp.id,
        },
      });

      await auditTx(tx, {
        userId: session.user.id,
        action: "CRM_FOLLOW_UP_REMIND",
        targetType: "SalesLead",
        targetId: followUp.salesLeadId,
        detail: {
          followUpId: followUp.id,
          assigneeId: followUp.assigneeId,
          dueAt: followUp.dueAt.toISOString(),
          priority,
        },
      });
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 15_000,
    },
  );

  return { ok: true as const };
}
