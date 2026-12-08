"use server";

import QRCode from "qrcode";
import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import {
  createDialDevicePairingCode,
  revokeDialDevice,
} from "./devices";
import {
  markDialAttemptDecisionMaker,
  recordDialBusinessResult,
} from "./outcomes";
import { setDialLeadIntentLevel } from "./intent";
import {
  endDialSession,
  pauseDialSession,
  resumeDialSession,
  startDialSession,
} from "./sessions";

const sessionIdSchema = z.string().cuid();
const deviceIdSchema = z.string().cuid();
const DIAL_QR_GENERATION_ERROR_MESSAGE =
  "二维码生成失败，请稍后重试";

export async function createDialDevicePairingCodeAction() {
  const { session } = await requireCrmSession("crm.write");
  const pairing = await createDialDevicePairingCode(prisma, {
    userId: session.user.id,
  });
  let qrDataUrl: string;
  try {
    qrDataUrl = await QRCode.toDataURL(
      pairing.qrPayload,
      {
        errorCorrectionLevel: "M",
        margin: 2,
        width: 320,
      },
    );
  } catch {
    throw new ActionError(DIAL_QR_GENERATION_ERROR_MESSAGE);
  }
  return {
    qrDataUrl,
    expiresAt: pairing.expiresAt,
  };
}

export async function revokeDialDeviceAction(input: {
  deviceId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  return revokeDialDevice(prisma, {
    deviceId: deviceIdSchema.parse(input.deviceId),
    byUserId: session.user.id,
  });
}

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
    reachedDecisionMaker: input.reachedDecisionMaker,
  });
}

export async function markDialDecisionMakerAction(input: {
  commandId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  return markDialAttemptDecisionMaker(prisma, {
    actorId: session.user.id,
    commandId: z.string().cuid().parse(input.commandId),
  });
}

export async function setDialLeadIntentLevelAction(input: {
  commandId: string;
  intentLevel: "A" | "B" | "C" | "D";
}) {
  const { session } = await requireCrmSession("crm.write");
  return setDialLeadIntentLevel(prisma, {
    actorId: session.user.id,
    commandId: z.string().cuid().parse(input.commandId),
    intentLevel: z.enum(["A", "B", "C", "D"]).parse(input.intentLevel),
  });
}
