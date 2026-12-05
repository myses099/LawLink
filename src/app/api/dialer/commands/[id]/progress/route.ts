import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { progressDialCommand } from "@/server/crm/dialer/commands";
import { createDialerCommandHooks } from "@/server/crm/dialer/hooks";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  dialerRequestHeaders,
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

const progressSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  event: z.enum(["DIALING", "CALL_ENDED", "PROGRESS"]),
  progressSeconds: z.number().int().min(0).max(86_400).optional(),
  durationSeconds: z.number().int().min(0).max(86_400).optional(),
  startedAt: optionalDate,
  endedAt: optionalDate,
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const requestContext = dialerRequestContext(request);
  const token = readBearerToken(request);
  if (!token) {
    return dialerJson(
      { error: "UNAUTHORIZED", message: "缺少设备凭证" },
      401,
      dialerRequestHeaders(requestContext),
    );
  }
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "请求格式无效" },
      400,
      dialerRequestHeaders(requestContext),
    );
  }
  const parsed = progressSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "通话进度参数无效" },
      400,
      dialerRequestHeaders(requestContext),
    );
  }
  const { id } = await context.params;

  try {
    const result = await progressDialCommand(prisma, {
      deviceId: parsed.data.deviceId,
      token,
      commandId: id,
      event: parsed.data.event,
      progressSeconds: parsed.data.progressSeconds,
      durationSeconds: parsed.data.durationSeconds,
      startedAt: parsed.data.startedAt,
      endedAt: parsed.data.endedAt,
      hooks: createDialerCommandHooks(),
    });
    return dialerJson(
      result,
      200,
      dialerRequestHeaders(requestContext),
    );
  } catch (error) {
    return dialerErrorResponse(error, requestContext);
  }
}
