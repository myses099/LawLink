import { prisma } from "@/lib/prisma";
import { getNextDialCommand } from "@/server/crm/dialer/commands";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  dialerRequestHeaders,
  readBearerToken,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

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
  const deviceId = new URL(request.url).searchParams
    .get("deviceId")
    ?.trim();
  if (!deviceId) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "缺少设备编号" },
      400,
      dialerRequestHeaders(requestContext),
    );
  }

  try {
    const result = await getNextDialCommand(prisma, {
      deviceId,
      token,
      signal: request.signal,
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
