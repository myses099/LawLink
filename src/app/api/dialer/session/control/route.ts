import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { controlDeviceDialSession } from "@/server/crm/dialer/sessions";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  dialerRequestHeaders,
  readBearerToken,
  readJsonBody,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

const controlSchema = z
  .object({
    action: z.enum(["pause", "resume"]),
  })
  .strict();

const IDENTITY_OVERRIDE_KEYS = [
  "userId",
  "deviceId",
  "sessionId",
] as const;

function hasIdentityOverride(request: Request) {
  const searchParams = new URL(request.url).searchParams;
  return IDENTITY_OVERRIDE_KEYS.some((key) =>
    searchParams.has(key),
  );
}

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
  if (hasIdentityOverride(request)) {
    return dialerJson(
      {
        error: "INVALID_INPUT",
        message: "会话控制接口不接受身份参数",
      },
      400,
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
  const parsed = controlSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      {
        error: "INVALID_INPUT",
        message: "会话操作无效",
      },
      400,
      dialerRequestHeaders(requestContext),
    );
  }

  try {
    const result = await controlDeviceDialSession(prisma, {
      token,
      action: parsed.data.action,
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
