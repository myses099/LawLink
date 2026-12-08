import { prisma } from "@/lib/prisma";
import { getDeviceDialSessionStatus } from "@/server/crm/dialer/sessions";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  dialerRequestHeaders,
  readBearerToken,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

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

export async function GET(request: Request) {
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
        message: "会话状态接口不接受身份参数",
      },
      400,
      dialerRequestHeaders(requestContext),
    );
  }

  try {
    const result = await getDeviceDialSessionStatus(prisma, {
      token,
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
