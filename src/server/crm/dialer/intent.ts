import type {
  LeadIntentLevel,
  PrismaClient,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { auditTx } from "@/server/audit";
import { lockDialerStateTx } from "./locks";

export async function setDialLeadIntentLevel(
  prisma: PrismaClient,
  input: {
    actorId: string;
    commandId: string;
    intentLevel: LeadIntentLevel;
  },
) {
  return prisma.$transaction(
    async (tx) => {
      await lockDialerStateTx(tx);
      const command = await tx.crmDialCommand.findUnique({
        where: { id: input.commandId },
        select: {
          id: true,
          requestedById: true,
          salesLead: {
            select: {
              id: true,
              intentLevel: true,
              closedAt: true,
            },
          },
        },
      });
      if (!command) throw new ActionError("外呼指令不存在");
      if (command.requestedById !== input.actorId) {
        throw new ActionError("只能标记本人外呼的客户等级");
      }
      if (command.salesLead.closedAt) {
        throw new ActionError("该销售机会已关闭，不能再修改意向等级");
      }
      if (command.salesLead.intentLevel === input.intentLevel) {
        return {
          changed: false,
          intentLevel: input.intentLevel,
        };
      }

      await tx.salesLead.update({
        where: { id: command.salesLead.id },
        data: {
          intentLevel: input.intentLevel,
          revision: { increment: 1 },
        },
      });
      await auditTx(tx, {
        userId: input.actorId,
        action: "CRM_DIAL_LEAD_INTENT",
        targetType: "SalesLead",
        targetId: command.salesLead.id,
        detail: {
          commandId: command.id,
          from: command.salesLead.intentLevel,
          to: input.intentLevel,
        },
      });
      return {
        changed: true,
        intentLevel: input.intentLevel,
      };
    },
    {
      isolationLevel: "Serializable",
      timeout: 15_000,
    },
  );
}
