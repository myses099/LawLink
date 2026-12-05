import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { completeDialCommand } from "@/server/crm/dialer/commands";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  readBearerToken,
  readJsonBody,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

const optionalDate = z
  .string()
  .datetime({ offset: true })
  .optional()
  .nullable()
  .transform((value) => (value ? new Date(value) : null));

const completeSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  technicalResult: z.enum([
    "NO_ANSWER",
    "SHORT_CALL",
    "CONNECTED",
    "FAILED",
    "UNKNOWN",
  ]),
  startedAt: optionalDate,
  endedAt: optionalDate,
  durationSeconds: z.number().int().min(0).max(86_400).default(0),
  failureCode: z.string().trim().max(100).optional().nullable(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const token = readBearerToken(request);
  if (!token) {
    return dialerJson(
      { error: "UNAUTHORIZED", message: "缺少设备凭证" },
      401,
    );
  }
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "请求格式无效" },
      400,
    );
  }
  const parsed = completeSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "通话结果参数无效" },
      400,
    );
  }
  const { id } = await context.params;

  try {
    const result = await completeDialCommand(prisma, {
      deviceId: parsed.data.deviceId,
      token,
      commandId: id,
      technicalResult: parsed.data.technicalResult,
      startedAt: parsed.data.startedAt,
      endedAt: parsed.data.endedAt,
      durationSeconds: parsed.data.durationSeconds,
      failureCode: parsed.data.failureCode,
    });
    return dialerJson(result);
  } catch (error) {
    return dialerErrorResponse(
      error,
      dialerRequestContext(request),
    );
  }
}
