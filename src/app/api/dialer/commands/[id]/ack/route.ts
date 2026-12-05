import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ackDialCommand } from "@/server/crm/dialer/commands";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  readBearerToken,
  readJsonBody,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

const ackSchema = z.object({
  deviceId: z.string().trim().min(1).max(128),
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
  const parsed = ackSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "缺少设备编号" },
      400,
    );
  }
  const { id } = await context.params;

  try {
    const result = await ackDialCommand(prisma, {
      deviceId: parsed.data.deviceId,
      token,
      commandId: id,
    });
    return dialerJson(result);
  } catch (error) {
    return dialerErrorResponse(
      error,
      dialerRequestContext(request),
    );
  }
}
