"use server";

import { Prisma } from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { prisma } from "@/lib/prisma";
import { auditTx } from "@/server/audit";
import { requireCrmManagementSession } from "./management";

const REMINDER_DEDUPE_WINDOW_MS = 60 * 60 * 1000;
const MANUAL_REMINDER_REF_TYPE = "CrmFollowUpManualReminder";

export async function sendCrmFollowUpReminder(input: {
  followUpId: string;
}) {
  const session = await requireCrmManagementSession();
  const followUpId = input.followUpId.trim();
  if (!followUpId) {
    throw new ActionError("跟进任务编号无效");
  }

  await prisma.$transaction(async (tx) => {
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
            name: true,
          },
        },
      },
    });
    if (!followUp || followUp.status !== "PENDING") {
      throw new ActionError("跟进任务不存在或已处理");
    }

    // The lock is released when this transaction commits or rolls back.
    // Under READ COMMITTED, the next waiter then sees the committed reminder.
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${followUp.id}))`,
    );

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
  });

  return { ok: true as const };
}
