import { NextResponse } from "next/server";
import { DialerApiError } from "./errors";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
} as const;

export function dialerJson(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export function dialerErrorResponse(error: unknown) {
  if (error instanceof DialerApiError) {
    return dialerJson(
      { error: error.code, message: error.message },
      error.status,
    );
  }
  return dialerJson(
    {
      error: "INTERNAL_ERROR",
      message: "外呼服务暂时不可用，请稍后重试",
    },
    500,
  );
}

export function readBearerToken(request: Request) {
  const authorization = request.headers.get("authorization")?.trim();
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization);
  return match?.[1] ?? null;
}

export async function readJsonBody(request: Request) {
  try {
    return { ok: true as const, body: await request.json() };
  } catch {
    return { ok: false as const };
  }
}
