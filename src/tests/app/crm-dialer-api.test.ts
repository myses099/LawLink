// @vitest-environment node
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {},
  exchangeDialDevicePairingCode: vi.fn(),
  recordDialDeviceHeartbeat: vi.fn(),
  revokeDialDeviceByToken: vi.fn(),
  getNextDialCommand: vi.fn(),
  ackDialCommand: vi.fn(),
  progressDialCommand: vi.fn(),
  completeDialCommand: vi.fn(),
  recoverStaleActiveDialCommand: vi.fn(),
  getDeviceDialSessionStatus: vi.fn(),
  controlDeviceDialSession: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/crm/dialer/devices", () => ({
  DIAL_DEVICE_FINGERPRINT_PATTERN: /^[0-9a-f]{64}$/,
  exchangeDialDevicePairingCode:
    mocks.exchangeDialDevicePairingCode,
  recordDialDeviceHeartbeat: mocks.recordDialDeviceHeartbeat,
  revokeDialDeviceByToken: mocks.revokeDialDeviceByToken,
}));
vi.mock("@/server/crm/dialer/commands", () => ({
  getNextDialCommand: mocks.getNextDialCommand,
  ackDialCommand: mocks.ackDialCommand,
  progressDialCommand: mocks.progressDialCommand,
  completeDialCommand: mocks.completeDialCommand,
  recoverStaleActiveDialCommand:
    mocks.recoverStaleActiveDialCommand,
}));
vi.mock("@/server/crm/dialer/sessions", () => ({
  getDeviceDialSessionStatus:
    mocks.getDeviceDialSessionStatus,
  controlDeviceDialSession: mocks.controlDeviceDialSession,
}));

import { POST as pairDevice } from "@/app/api/dialer/device/pair/route";
import { POST as heartbeat } from "@/app/api/dialer/device/heartbeat/route";
import { POST as revokeDevice } from "@/app/api/dialer/device/revoke/route";
import { GET as nextCommand } from "@/app/api/dialer/commands/next/route";
import { POST as acknowledgeCommand } from "@/app/api/dialer/commands/[id]/ack/route";
import { POST as reportProgress } from "@/app/api/dialer/commands/[id]/progress/route";
import { POST as completeCommand } from "@/app/api/dialer/commands/[id]/complete/route";
import { GET as getSessionStatus } from "@/app/api/dialer/session/status/route";
import { POST as controlSession } from "@/app/api/dialer/session/control/route";
import { runtime as pairRuntime } from "@/app/api/dialer/device/pair/route";
import { runtime as heartbeatRuntime } from "@/app/api/dialer/device/heartbeat/route";
import { runtime as revokeRuntime } from "@/app/api/dialer/device/revoke/route";
import { runtime as nextRuntime } from "@/app/api/dialer/commands/next/route";
import { runtime as ackRuntime } from "@/app/api/dialer/commands/[id]/ack/route";
import { runtime as progressRuntime } from "@/app/api/dialer/commands/[id]/progress/route";
import { runtime as completeRuntime } from "@/app/api/dialer/commands/[id]/complete/route";
import { runtime as sessionStatusRuntime } from "@/app/api/dialer/session/status/route";
import { runtime as sessionControlRuntime } from "@/app/api/dialer/session/control/route";
import * as sessionStatusRoute from "@/app/api/dialer/session/status/route";
import * as sessionControlRoute from "@/app/api/dialer/session/control/route";
import {
  DialerApiError,
} from "@/server/crm/dialer/errors";

const TOKEN = "device-secret-token";
const DEVICE_ID = "device-a";
const FINGERPRINT_HASH = "a".repeat(64);
const REQUEST_ID = "018f6b8e-7cde-7abc-8def-0123456789ab";
const SESSION_CUID = "cmxalv4qz000330pd1tmgka3g";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function jsonRequest(
  url: string,
  body: unknown,
  init: {
    method?: string;
    token?: string;
  } = {},
) {
  return new Request(url, {
    method: init.method ?? "POST",
    headers: {
      "content-type": "application/json",
      ...(init.token
        ? { authorization: `Bearer ${init.token}` }
        : {}),
    },
    body: JSON.stringify(body),
  });
}

function params(id = "command-a") {
  return { params: Promise.resolve({ id }) };
}

describe("外呼设备与指令 API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.recoverStaleActiveDialCommand.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("所有外呼 API 明确使用 Node.js runtime", () => {
    expect([
      pairRuntime,
      heartbeatRuntime,
      revokeRuntime,
      nextRuntime,
      ackRuntime,
      progressRuntime,
      completeRuntime,
      sessionStatusRuntime,
      sessionControlRuntime,
    ]).toEqual(Array(9).fill("nodejs"));
    expect(pairDevice).toBeTypeOf("function");
    expect(heartbeat).toBeTypeOf("function");
    expect(revokeDevice).toBeTypeOf("function");
    expect(nextCommand).toBeTypeOf("function");
    expect(acknowledgeCommand).toBeTypeOf("function");
    expect(reportProgress).toBeTypeOf("function");
    expect(completeCommand).toBeTypeOf("function");
    expect(getSessionStatus).toBeTypeOf("function");
    expect(controlSession).toBeTypeOf("function");
    expect(sessionStatusRoute).not.toHaveProperty("POST");
    expect(sessionControlRoute).not.toHaveProperty("GET");
  });

  it("会话状态只按 bearer 设备身份返回最小字段", async () => {
    const session = {
      status: "PAUSED_WECHAT",
      pauseReason: "CALL_REACHED_60_SECONDS",
      currentCommandId: "command-a",
    };
    mocks.getDeviceDialSessionStatus.mockResolvedValue({
      session,
      deviceOnline: false,
    });
    const request = new Request(
      "https://firm.test/api/dialer/session/status",
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );

    const response = await getSessionStatus(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("x-request-id")).toMatch(UUID_PATTERN);
    await expect(response.json()).resolves.toEqual({
      session,
      deviceOnline: false,
    });
    expect(mocks.getDeviceDialSessionStatus).toHaveBeenCalledWith(
      mocks.prisma,
      { token: TOKEN },
    );
  });

  it("会话状态对无会话返回 null，并统一处理缺少或无效设备凭证", async () => {
    mocks.getDeviceDialSessionStatus.mockResolvedValue({
      session: null,
      deviceOnline: true,
    });
    const empty = await getSessionStatus(
      new Request("https://firm.test/api/dialer/session/status", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    expect(empty.status).toBe(200);
    await expect(empty.json()).resolves.toEqual({
      session: null,
      deviceOnline: true,
    });

    const missing = await getSessionStatus(
      new Request("https://firm.test/api/dialer/session/status"),
    );
    expect(missing.status).toBe(401);
    await expect(missing.json()).resolves.toEqual({
      error: "UNAUTHORIZED",
      message: "缺少设备凭证",
    });

    mocks.getDeviceDialSessionStatus.mockRejectedValue(
      new DialerApiError(
        "INVALID_DEVICE",
        401,
        "设备凭证无效或已撤销",
      ),
    );
    const invalid = await getSessionStatus(
      new Request("https://firm.test/api/dialer/session/status", {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    expect(invalid.status).toBe(401);
    const invalidPayload = JSON.stringify(await invalid.json());
    expect(invalidPayload).toContain("INVALID_DEVICE");
    expect(invalidPayload).not.toContain(TOKEN);
    expect(invalidPayload).not.toContain(DEVICE_ID);
  });

  it("设备可暂停和继续自己账号的最新会话", async () => {
    mocks.controlDeviceDialSession
      .mockResolvedValueOnce({
        session: {
          status: "PAUSED",
          pauseReason: "MANUAL_PAUSE",
          currentCommandId: null,
        },
      })
      .mockResolvedValueOnce({
        session: {
          status: "ACTIVE",
          pauseReason: null,
          currentCommandId: null,
        },
      });

    for (const action of ["pause", "resume"] as const) {
      const response = await controlSession(
        jsonRequest(
          "https://firm.test/api/dialer/session/control",
          { action },
          { token: TOKEN },
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain(
        "no-store",
      );
    }

    expect(mocks.controlDeviceDialSession).toHaveBeenNthCalledWith(
      1,
      mocks.prisma,
      { token: TOKEN, action: "pause" },
    );
    expect(mocks.controlDeviceDialSession).toHaveBeenNthCalledWith(
      2,
      mocks.prisma,
      { token: TOKEN, action: "resume" },
    );
  });

  it("会话控制拒绝 body/query 身份参数且不接受任意 action", async () => {
    const statusQueryOverride = await getSessionStatus(
      new Request(
        "https://firm.test/api/dialer/session/status?userId=user-b&deviceId=device-b&sessionId=session-b",
        {
          headers: { authorization: `Bearer ${TOKEN}` },
        },
      ),
    );
    expect(statusQueryOverride.status).toBe(400);

    const bodyOverride = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        {
          action: "pause",
          userId: "user-b",
          deviceId: "device-b",
          sessionId: "session-b",
        },
        { token: TOKEN },
      ),
    );
    expect(bodyOverride.status).toBe(400);
    await expect(bodyOverride.json()).resolves.toMatchObject({
      error: "INVALID_INPUT",
    });

    const queryOverride = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control?sessionId=session-b",
        { action: "pause" },
        { token: TOKEN },
      ),
    );
    expect(queryOverride.status).toBe(400);

    for (const body of [{ action: "stop" }, {}, null]) {
      const response = await controlSession(
        jsonRequest(
          "https://firm.test/api/dialer/session/control",
          body,
          { token: TOKEN },
        ),
      );
      expect(response.status).toBe(400);
    }
    expect(mocks.controlDeviceDialSession).not.toHaveBeenCalled();
  });

  it("活动通话未结束时继续返回可重试冲突且不泄露内部信息", async () => {
    mocks.controlDeviceDialSession.mockRejectedValue(
      new DialerApiError(
        "SESSION_CONFLICT",
        409,
        "当前通话尚未结束，不能继续下一条外呼",
        { retryable: true },
      ),
    );

    const response = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "resume" },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "SESSION_CONFLICT",
      message: "当前通话尚未结束，不能继续下一条外呼",
      retryable: true,
    });
  });

  it("设备离线返回明确的 retryable DEVICE_OFFLINE", async () => {
    mocks.controlDeviceDialSession.mockRejectedValue(
      new DialerApiError(
        "DEVICE_OFFLINE",
        409,
        "外呼手机当前离线，暂时不能继续",
        { retryable: true },
      ),
    );

    const response = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "resume" },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "DEVICE_OFFLINE",
      message: "外呼手机当前离线，暂时不能继续",
      retryable: true,
    });
  });

  it("非法状态转换继续使用 ILLEGAL_COMMAND_TRANSITION", async () => {
    mocks.controlDeviceDialSession.mockRejectedValue(
      new DialerApiError(
        "ILLEGAL_COMMAND_TRANSITION",
        409,
        "外呼会话状态不允许此操作",
      ),
    );

    const response = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "resume" },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "ILLEGAL_COMMAND_TRANSITION",
      message: "外呼会话状态不允许此操作",
    });
  });

  it("Serializable 冲突耗尽后返回 retryable SESSION_CONFLICT 而非 500", async () => {
    mocks.controlDeviceDialSession.mockRejectedValue(
      new DialerApiError(
        "SESSION_CONFLICT",
        409,
        "外呼会话并发冲突，请稍后重试",
        { retryable: true },
      ),
    );

    const response = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "pause" },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "SESSION_CONFLICT",
      message: "外呼会话并发冲突，请稍后重试",
      retryable: true,
    });
  });

  it("会话控制缺少凭证、无效 JSON 或设备无效时使用统一错误响应", async () => {
    const missing = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "pause" },
      ),
    );
    expect(missing.status).toBe(401);
    expect(mocks.controlDeviceDialSession).not.toHaveBeenCalled();

    const invalidJson = await controlSession(
      new Request(
        "https://firm.test/api/dialer/session/control",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: "{",
        },
      ),
    );
    expect(invalidJson.status).toBe(400);
    await expect(invalidJson.json()).resolves.toEqual({
      error: "INVALID_INPUT",
      message: "请求格式无效",
    });

    mocks.controlDeviceDialSession.mockRejectedValue(
      new DialerApiError(
        "INVALID_DEVICE",
        401,
        "设备凭证无效或已撤销",
      ),
    );
    const invalidDevice = await controlSession(
      jsonRequest(
        "https://firm.test/api/dialer/session/control",
        { action: "pause" },
        { token: TOKEN },
      ),
    );
    expect(invalidDevice.status).toBe(401);
    expect(JSON.stringify(await invalidDevice.json())).not.toContain(
      TOKEN,
    );
  });

  it("手机可用一次性码兑换设备令牌，且返回禁止缓存", async () => {
    mocks.exchangeDialDevicePairingCode.mockResolvedValue({
      token: TOKEN,
      device: { id: DEVICE_ID, name: "销售手机" },
    });

    const response = await pairDevice(
      jsonRequest("https://firm.test/api/dialer/device/pair", {
        code: "ABCD2345EFGH",
        deviceName: "销售手机",
        fingerprintHash: FINGERPRINT_HASH,
        platform: "ANDROID",
        appVersion: "1.0.0",
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toMatch(
      UUID_PATTERN,
    );
    expect(response.headers.get("cache-control")).toContain(
      "no-store",
    );
    await expect(response.json()).resolves.toMatchObject({
      token: TOKEN,
      device: { id: DEVICE_ID },
    });
    expect(
      mocks.exchangeDialDevicePairingCode,
    ).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        code: "ABCD2345EFGH",
        deviceName: "销售手机",
        fingerprintHash: FINGERPRINT_HASH,
      }),
    );
  });

  it("配对接口拒绝缺失或非法设备指纹且不调用兑换服务", async () => {
    for (const fingerprintHash of [
      undefined,
      "A".repeat(64),
      "a".repeat(63),
      `${"a".repeat(63)}g`,
    ]) {
      const response = await pairDevice(
        jsonRequest(
          "https://firm.test/api/dialer/device/pair",
          {
            code: "ABCD2345EFGH",
            deviceName: "非法指纹手机",
            ...(fingerprintHash === undefined
              ? {}
              : { fingerprintHash }),
            platform: "ANDROID",
          },
        ),
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "INVALID_INPUT",
        message:
          "设备指纹缺失或格式无效，请升级外呼 App 后重试",
      });
    }
    expect(
      mocks.exchangeDialDevicePairingCode,
    ).not.toHaveBeenCalled();
  });

  it("心跳必须同时提供 bearer 和 deviceId，错误令牌不回显", async () => {
    const missingToken = await heartbeat(
      jsonRequest(
        "https://firm.test/api/dialer/device/heartbeat",
        {
          deviceId: DEVICE_ID,
          appVersion: "1.0.0",
        },
      ),
    );
    expect(missingToken.status).toBe(401);
    expect(mocks.recordDialDeviceHeartbeat).not.toHaveBeenCalled();

    mocks.recordDialDeviceHeartbeat.mockRejectedValue(
      new DialerApiError(
        "INVALID_DEVICE",
        401,
        "设备凭证无效或已撤销",
      ),
    );
    const forged = await heartbeat(
      jsonRequest(
        "https://firm.test/api/dialer/device/heartbeat",
        { deviceId: DEVICE_ID, appVersion: "1.0.0" },
        { token: "forged-token" },
      ),
    );
    expect(forged.status).toBe(401);
    expect(JSON.stringify(await forged.json())).not.toContain(
      "forged-token",
    );
  });

  it("心跳前收敛掉线期间悬挂的活动指令", async () => {
    mocks.recoverStaleActiveDialCommand.mockResolvedValue({
      command: { id: "command-recovered" },
    });
    mocks.recordDialDeviceHeartbeat.mockResolvedValue({
      device: { id: DEVICE_ID },
      serverTime: new Date().toISOString(),
    });

    const response = await heartbeat(
      jsonRequest(
        "https://firm.test/api/dialer/device/heartbeat",
        {
          deviceId: DEVICE_ID,
          appVersion: "1.0.0",
          activeCommandId: "command-active",
        },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      recoveredCommandId: "command-recovered",
    });
    expect(
      mocks.recoverStaleActiveDialCommand,
    ).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        deviceId: DEVICE_ID,
        token: TOKEN,
        activeCommandId: "command-active",
      }),
    );
  });

  it("设备只能凭 bearer 撤销自身并返回空 JSON", async () => {
    mocks.revokeDialDeviceByToken.mockResolvedValue({
      device: { id: "device-owned-by-token" },
    });

    const response = await revokeDevice(
      jsonRequest(
        "https://firm.test/api/dialer/device/revoke",
        {
          deviceId: "another-users-device",
          token: "must-not-be-read-from-body",
        },
        { token: TOKEN },
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain(
      "no-store",
    );
    await expect(response.json()).resolves.toEqual({});
    expect(mocks.revokeDialDeviceByToken).toHaveBeenCalledWith(
      mocks.prisma,
      { token: TOKEN },
    );
    expect(mocks.revokeDialDeviceByToken).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        deviceId: "another-users-device",
      }),
    );
  });

  it("设备撤销缺少 token 或 token 无效时统一返回 401 且不泄露凭证", async () => {
    const missing = await revokeDevice(
      jsonRequest(
        "https://firm.test/api/dialer/device/revoke",
        {},
      ),
    );
    expect(missing.status).toBe(401);
    expect(mocks.revokeDialDeviceByToken).not.toHaveBeenCalled();

    mocks.revokeDialDeviceByToken.mockRejectedValue(
      new DialerApiError(
        "INVALID_DEVICE",
        401,
        "设备凭证无效或已撤销",
      ),
    );
    const invalid = await revokeDevice(
      new Request(
        "https://firm.test/api/dialer/device/revoke",
        {
          method: "POST",
          headers: { authorization: `Bearer ${TOKEN}` },
        },
      ),
    );
    expect(invalid.status).toBe(401);
    const payload = JSON.stringify(await invalid.json());
    expect(payload).toContain("INVALID_DEVICE");
    expect(payload).not.toContain(TOKEN);
    expect(payload).not.toContain(DEVICE_ID);
  });

  it("next 使用 bearer 和 deviceId 长轮询且返回完整拨号号码", async () => {
    mocks.getNextDialCommand.mockResolvedValue({
      command: {
        id: "command-a",
        status: "PENDING",
        phone: "13800000001",
        phoneLast4: "0001",
        legalRepresentative: "张三",
      },
    });
    const request = new Request(
      `https://firm.test/api/dialer/commands/next?deviceId=${DEVICE_ID}`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );

    const response = await nextCommand(request);

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toMatch(
      UUID_PATTERN,
    );
    await expect(response.json()).resolves.toMatchObject({
      command: {
        id: "command-a",
        phone: "13800000001",
        legalRepresentative: "张三",
      },
    });
    expect(mocks.getNextDialCommand).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        deviceId: DEVICE_ID,
        token: TOKEN,
        signal: request.signal,
      }),
    );
  });

  it("SERVICE_BUSY 返回带 retryable 的 503", async () => {
    mocks.getNextDialCommand.mockRejectedValue(
      new DialerApiError(
        "SERVICE_BUSY",
        503,
        "外呼服务繁忙，请稍后重试",
      ),
    );
    const response = await nextCommand(
      new Request(
        `https://firm.test/api/dialer/commands/next?deviceId=${DEVICE_ID}`,
        {
          headers: { authorization: `Bearer ${TOKEN}` },
        },
      ),
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: "SERVICE_BUSY",
      retryable: true,
    });
  });

  it("未知异常只记录脱敏结构化字段", async () => {
    const log = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.getNextDialCommand.mockRejectedValue(
      new Error(
        `database failed token=${TOKEN} phone=13800000001`,
      ),
    );
    const response = await nextCommand(
      new Request(
        `https://firm.test/api/dialer/commands/next?deviceId=${DEVICE_ID}`,
        {
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "x-request-id": REQUEST_ID,
            "x-dialer-session-id": SESSION_CUID,
          },
        },
      ),
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("x-request-id")).toBe(REQUEST_ID);
    expect(log).toHaveBeenCalledTimes(1);
    const logged = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(Object.keys(logged).sort()).toEqual([
      "errorClass",
      "errorCode",
      "requestId",
      "sessionId",
    ]);
    expect(logged).toEqual({
      errorClass: "Error",
      errorCode: null,
      requestId: REQUEST_ID,
      sessionId: SESSION_CUID,
    });
    expect(JSON.stringify(logged)).not.toContain(TOKEN);
    expect(JSON.stringify(logged)).not.toContain("13800000001");
  });

  it("畸形手机号形式的 request/session id 被忽略且不回显", async () => {
    const log = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    mocks.getNextDialCommand.mockRejectedValue(new Error("failed"));
    const response = await nextCommand(
      new Request(
        `https://firm.test/api/dialer/commands/next?deviceId=${DEVICE_ID}`,
        {
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "x-request-id": "13800000001",
            "x-dialer-session-id": "13800000002",
          },
        },
      ),
    );

    const responseRequestId = response.headers.get("x-request-id");
    expect(responseRequestId).toMatch(UUID_PATTERN);
    const logged = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(logged).toEqual({
      errorClass: "Error",
      errorCode: null,
      requestId: responseRequestId,
      sessionId: null,
    });
    expect(JSON.stringify(logged)).not.toContain("1380000000");
  });

  it("ack、progress、complete 从动态路由取指令并通过服务校验设备", async () => {
    mocks.ackDialCommand.mockResolvedValue({
      command: { id: "command-a", status: "RECEIVED" },
    });
    const ack = await acknowledgeCommand(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/ack",
        { deviceId: DEVICE_ID },
        { token: TOKEN },
      ),
      params(),
    );
    expect(ack.status).toBe(200);
    expect(mocks.ackDialCommand).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        deviceId: DEVICE_ID,
        token: TOKEN,
        commandId: "command-a",
      }),
    );

    mocks.progressDialCommand.mockResolvedValue({
      command: { id: "command-a", status: "DIALING" },
    });
    const progress = await reportProgress(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/progress",
        {
          deviceId: DEVICE_ID,
          event: "DIALING",
          progressSeconds: 0,
        },
        { token: TOKEN },
      ),
      params(),
    );
    expect(progress.status).toBe(200);
    expect(mocks.progressDialCommand).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        commandId: "command-a",
        event: "DIALING",
      }),
    );

    mocks.completeDialCommand.mockResolvedValue({
      command: { id: "command-a", status: "COMPLETED" },
    });
    const complete = await completeCommand(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/complete",
        {
          deviceId: DEVICE_ID,
          technicalResult: "CONNECTED",
          startedAt: "2026-12-05T02:00:00.000Z",
          endedAt: "2026-12-05T02:00:20.000Z",
          durationSeconds: 20,
        },
        { token: TOKEN },
      ),
      params(),
    );
    expect(complete.status).toBe(200);
    expect(mocks.completeDialCommand).toHaveBeenCalledWith(
      mocks.prisma,
      expect.objectContaining({
        commandId: "command-a",
        technicalResult: "CONNECTED",
        durationSeconds: 20,
      }),
    );
  });

  it("非法状态转换和其他用户/设备指令返回可识别的 409/403", async () => {
    mocks.ackDialCommand.mockRejectedValue(
      new DialerApiError(
        "ILLEGAL_COMMAND_TRANSITION",
        409,
        "指令状态不允许此操作",
      ),
    );
    const illegal = await acknowledgeCommand(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/ack",
        { deviceId: DEVICE_ID },
        { token: TOKEN },
      ),
      params(),
    );
    expect(illegal.status).toBe(409);
    await expect(illegal.json()).resolves.toEqual({
      error: "ILLEGAL_COMMAND_TRANSITION",
      message: "指令状态不允许此操作",
    });

    mocks.completeDialCommand.mockRejectedValue(
      new DialerApiError(
        "FORBIDDEN",
        403,
        "无权操作其他设备指令",
      ),
    );
    const forbidden = await completeCommand(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/complete",
        {
          deviceId: DEVICE_ID,
          technicalResult: "CONNECTED",
          durationSeconds: 20,
        },
        { token: TOKEN },
      ),
      params(),
    );
    expect(forbidden.status).toBe(403);
  });

  it("无效 JSON、缺失 deviceId 和非法进度返回 400", async () => {
    const invalidJson = await heartbeat(
      new Request(
        "https://firm.test/api/dialer/device/heartbeat",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          body: "{",
        },
      ),
    );
    expect(invalidJson.status).toBe(400);

    const missingDevice = await nextCommand(
      new Request(
        "https://firm.test/api/dialer/commands/next",
        {
          headers: {
            authorization: `Bearer ${TOKEN}`,
          },
        },
      ),
    );
    expect(missingDevice.status).toBe(400);

    const invalidProgress = await reportProgress(
      jsonRequest(
        "https://firm.test/api/dialer/commands/command-a/progress",
        {
          deviceId: DEVICE_ID,
          event: "COMPLETE",
        },
        { token: TOKEN },
      ),
      params(),
    );
    expect(invalidProgress.status).toBe(400);
  });
});
