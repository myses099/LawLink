import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { recoverStaleActiveDialCommand } from "@/server/crm/dialer/commands";
import { recordDialDeviceHeartbeat } from "@/server/crm/dialer/devices";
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

const heartbeatSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  appVersion: z.string().trim().max(50).optional(),
  activeCommandId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .nullable(),
});

export async function POST(request: Request) {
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
  const parsed = heartbeatSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "设备信息不完整" },
      400,
      dialerRequestHeaders(requestContext),
    );
  }

  try {
    const recoveredCommand =
      await recoverStaleActiveDialCommand(prisma, {
        deviceId: parsed.data.deviceId,
        token,
        activeCommandId: parsed.data.activeCommandId,
        hooks: createDialerCommandHooks(),
      });
    const result = await recordDialDeviceHeartbeat(prisma, {
      ...parsed.data,
      token,
    });
    return dialerJson(
      {
        ...result,
        recoveredCommandId:
          recoveredCommand?.command.id ?? null,
      },
      200,
      dialerRequestHeaders(requestContext),
    );
  } catch (error) {
    return dialerErrorResponse(error, requestContext);
  }
}
