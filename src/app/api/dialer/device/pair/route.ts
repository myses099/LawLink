import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { exchangeDialDevicePairingCode } from "@/server/crm/dialer/devices";
import {
  dialerErrorResponse,
  dialerJson,
  dialerRequestContext,
  readJsonBody,
} from "@/server/crm/dialer/http";

export const runtime = "nodejs";

const pairSchema = z.object({
  code: z.string().trim().min(4).max(40),
  deviceName: z.string().trim().min(1).max(100),
  platform: z.literal("ANDROID").default("ANDROID"),
  appVersion: z.string().trim().max(50).optional(),
});

export async function POST(request: Request) {
  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "请求格式无效" },
      400,
    );
  }
  const parsed = pairSchema.safeParse(parsedBody.body);
  if (!parsed.success) {
    return dialerJson(
      { error: "INVALID_INPUT", message: "配对信息不完整" },
      400,
    );
  }

  try {
    const result = await exchangeDialDevicePairingCode(
      prisma,
      parsed.data,
    );
    return dialerJson(result);
  } catch (error) {
    return dialerErrorResponse(
      error,
      dialerRequestContext(request),
    );
  }
}
