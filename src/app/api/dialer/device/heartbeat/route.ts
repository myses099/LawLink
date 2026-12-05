import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { recordDialDeviceHeartbeat } from "@/server/crm/dialer/devices";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  readBearerToken,
  readJsonBody,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

const heartbeatSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
  appVersion: z.string().trim().max(50).optional(),
});

export async function POST(request: Request) {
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
  const parsed = heartbeatSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "设备信息不完整" },
      400,
    );
  }

  try {
    const result = await recordDialDeviceHeartbeat(prisma, {
      ...parsed.data,
      token,
    });
    return dialerJson(result);
  } catch (error) {
    return dialerErrorResponse(
      error,
      dialerRequestContext(request),
    );
  }
}
