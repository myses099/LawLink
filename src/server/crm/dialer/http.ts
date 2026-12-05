import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { DialerApiError } from "./errors";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, max-age=0",
} as const;

export function dialerJson(
  body: unknown,
  status = 200,
  additionalHeaders: Record<string, string> = {},
) {
  return NextResponse.json(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...additionalHeaders,
    },
  });
}

export type DialerErrorContext = {
  requestId: string;
  sessionId: string | null;
};

function safeLogIdentifier(value: string | null | undefined) {
  const normalized = value?.trim();
  return normalized && /^[A-Za-z0-9._:-]{1,128}$/.test(normalized)
    ? normalized
    : null;
}

export function dialerRequestContext(
  request: Request,
): DialerErrorContext {
  return {
    requestId:
      safeLogIdentifier(request.headers.get("x-request-id")) ??
      randomUUID(),
    sessionId: safeLogIdentifier(
      request.headers.get("x-dialer-session-id"),
    ),
  };
}

function errorCode(error: unknown) {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (typeof error.code === "string" ||
      typeof error.code === "number")
  ) {
    return String(error.code);
  }
  return null;
}

export function dialerErrorResponse(
  error: unknown,
  context: DialerErrorContext = {
    requestId: randomUUID(),
    sessionId: null,
  },
) {
  if (error instanceof DialerApiError) {
    const retryable =
      error.code === "SERVICE_BUSY" || error.retryable;
    return dialerJson(
      {
        error: error.code,
        message: error.message,
        ...(retryable ? { retryable: true } : {}),
      },
      error.status,
      retryable ? { "Retry-After": "1" } : {},
    );
  }
  if (errorCode(error) === "P2024") {
    return dialerJson(
      {
        error: "SERVICE_BUSY",
        message: "外呼服务繁忙，请稍后重试",
        retryable: true,
      },
      503,
      { "Retry-After": "1" },
    );
  }
  console.error(
    JSON.stringify({
      errorClass:
        error instanceof Error
          ? error.constructor.name
          : typeof error,
      errorCode: errorCode(error),
      requestId: context.requestId,
      sessionId: context.sessionId,
    }),
  );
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
