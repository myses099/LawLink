import { prisma } from "@/lib/prisma";
import { revokeDialDeviceByToken } from "@/server/crm/dialer/devices";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  dialerRequestHeaders,
  readBearerToken,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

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

  try {
    await revokeDialDeviceByToken(prisma, { token });
    return dialerJson(
      {},
      200,
      dialerRequestHeaders(requestContext),
    );
  } catch (error) {
    return dialerErrorResponse(error, requestContext);
  }
}
