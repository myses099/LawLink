"use server";

import { z } from "zod/v3";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import type { DialerCommandHooks } from "./commands";
import { applyDialCompletionTx } from "./attempts";
import {
  markDialSessionWechatPausedTx,
  recordDialBusinessResult,
} from "./outcomes";
import {
  endDialSession,
  pauseDialSession,
  resumeDialSession,
  startDialSession,
} from "./sessions";

const sessionIdSchema = z.string().cuid();
const deviceIdSchema = z.string().cuid();

export async function startDialSessionAction(input: {
  deviceId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  const deviceId = deviceIdSchema.parse(input.deviceId);
  return startDialSession(prisma, {
    actorId: session.user.id,
    deviceId,
  });
}

export async function pauseDialSessionAction(input: {
  sessionId: string;
  pauseReason?: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  return pauseDialSession(prisma, {
    actorId: session.user.id,
    sessionId: sessionIdSchema.parse(input.sessionId),
    pauseReason: input.pauseReason?.trim().slice(0, 200),
  });
}

export async function resumeDialSessionAction(input: {
  sessionId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  return resumeDialSession(prisma, {
    actorId: session.user.id,
    sessionId: sessionIdSchema.parse(input.sessionId),
  });
}

export async function endDialSessionAction(input: {
  sessionId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  return endDialSession(prisma, {
    actorId: session.user.id,
    sessionId: sessionIdSchema.parse(input.sessionId),
  });
}

const businessResultSchema = z.enum([
  "WECHAT_ADDED",
  "EXPLICIT_REFUSAL",
  "COMPLAINT",
  "FOLLOW_UP",
  "NO_INTENT",
  "OTHER",
]);

export async function recordDialBusinessResultAction(input: {
  commandId: string;
  result: z.infer<typeof businessResultSchema>;
  reachedDecisionMaker?: boolean;
}) {
  const { session } = await requireCrmSession("crm.write");
  return recordDialBusinessResult(prisma, {
    actorId: session.user.id,
    commandId: z.string().cuid().parse(input.commandId),
    result: businessResultSchema.parse(input.result),
    reachedDecisionMaker:
      input.reachedDecisionMaker === true,
  });
}

export async function dialerCommandHooks(): Promise<DialerCommandHooks> {
  return {
    onProgress: async ({
      tx,
      command,
      now,
    }) => {
      await markDialSessionWechatPausedTx(tx, {
        commandId: command.id,
        now,
      });
    },
    onCompleted: async ({
      tx,
      command,
      completion,
      now,
    }) => {
      await applyDialCompletionTx(tx, {
        commandId: command.id,
        technicalResult: completion.technicalResult,
        startedAt: completion.startedAt,
        endedAt: completion.endedAt,
        durationSeconds: completion.durationSeconds,
        failureCode: completion.failureCode,
        now,
      });
    },
  };
}
