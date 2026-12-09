import { readFileSync } from "node:fs";
import path from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startDialSessionAction: vi.fn(),
  pauseDialSessionAction: vi.fn(),
  resumeDialSessionAction: vi.fn(),
  endDialSessionAction: vi.fn(),
  confirmDialog: vi.fn(async () => true),
  createDialDevicePairingCodeAction: vi.fn(),
  revokeDialDeviceAction: vi.fn(),
  recordDialBusinessResultAction: vi.fn(),
  markDialDecisionMakerAction: vi.fn(),
  setDialLeadIntentLevelAction: vi.fn(),
  qrCodeToDataURL: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("@/components/patterns/confirm-dialog", () => ({
  confirmDialog: mocks.confirmDialog,
}));
vi.mock("@/server/crm/dialer/actions", () => ({
  startDialSessionAction: mocks.startDialSessionAction,
  pauseDialSessionAction: mocks.pauseDialSessionAction,
  resumeDialSessionAction: mocks.resumeDialSessionAction,
  endDialSessionAction: mocks.endDialSessionAction,
  createDialDevicePairingCodeAction: mocks.createDialDevicePairingCodeAction,
  revokeDialDeviceAction: mocks.revokeDialDeviceAction,
  recordDialBusinessResultAction: mocks.recordDialBusinessResultAction,
  markDialDecisionMakerAction: mocks.markDialDecisionMakerAction,
  setDialLeadIntentLevelAction: mocks.setDialLeadIntentLevelAction,
}));
vi.mock("qrcode", () => ({
  default: { toDataURL: mocks.qrCodeToDataURL },
  toDataURL: mocks.qrCodeToDataURL,
}));

import {
  CallConsole,
  type DialConsoleCall,
  type DialConsoleSession,
} from "@/app/(app)/crm/call-console/_components/call-console";
import type { DialConsoleDevice } from "@/app/(app)/crm/call-console/_components/device-pairing";
import type { CrmDialSessionStatus } from "@/lib/crm/dialer/constants";
import {
  loadCallConsoleData,
  type CallConsoleLoaderDatabase,
} from "@/server/crm/dialer/call-console-data";

const DEVICE: DialConsoleDevice = {
  id: "cmdevice00000000000000001",
  name: "销售外呼手机",
  platform: "ANDROID",
  appVersion: "1.0.0",
  online: true,
  lastHeartbeatAt: "2026-12-07T03:00:00.000Z",
};

const SESSION: DialConsoleSession = {
  id: "cmsession000000000000001",
  deviceId: DEVICE.id,
  status: "ACTIVE",
  processedCount: 8,
  unansweredCount: 3,
  connectedCount: 2,
  wechatCount: 1,
  pauseReason: null,
  pausedAt: null,
};

const CALL: DialConsoleCall = {
  commandId: "cmcommand000000000000001",
  clientName: "示例科技有限公司",
  phoneMasked: "138****0001",
  phoneLast4: "0001",
  legalRepresentative: "张三",
  intentLevel: null,
  commandStatus: "DIALING",
  technicalResult: null,
  durationSeconds: 18,
  reachedDecisionMaker: false,
  businessResult: null,
  permanentlyBlocked: false,
  canMarkOutcome: false,
  canMarkDecisionMaker: false,
};

const PENDING_CALL: DialConsoleCall = {
  ...CALL,
  commandId: "cmcommand000000000000002",
  clientName: "待处理客户有限公司",
  phoneMasked: "139****0002",
  phoneLast4: "0002",
  commandStatus: "COMPLETED",
  technicalResult: "CONNECTED",
  durationSeconds: 42,
  canMarkOutcome: true,
  canMarkDecisionMaker: true,
};

const CALL_CONSOLE_NOW = new Date("2026-12-09T06:00:00.000Z");

type FakeDeviceRow = {
  id: string;
  name: string;
  platform: string;
  appVersion: string | null;
  lastHeartbeatAt: Date | null;
  updatedAt: Date;
  userId: string;
  revokedAt: Date | null;
};

type FakeSessionRow = {
  id: string;
  deviceId: string;
  startedById: string;
  status: CrmDialSessionStatus;
  pauseReason: string | null;
  pausedAt: Date | null;
  processedCount: number;
  connectedCount: number;
  wechatCount: number;
  startedAt: Date;
  endedAt: Date | null;
};

function fakeDevice(
  overrides: Partial<FakeDeviceRow> = {},
): FakeDeviceRow {
  return {
    id: DEVICE.id,
    name: DEVICE.name,
    platform: DEVICE.platform,
    appVersion: DEVICE.appVersion,
    lastHeartbeatAt: new Date(CALL_CONSOLE_NOW.getTime() - 30_000),
    updatedAt: new Date(CALL_CONSOLE_NOW.getTime() - 60_000),
    userId: "user-current",
    revokedAt: null,
    ...overrides,
  };
}

function fakeSession(
  overrides: Partial<FakeSessionRow> = {},
): FakeSessionRow {
  return {
    id: "cmsession000000000000010",
    deviceId: DEVICE.id,
    startedById: "user-current",
    status: "PAUSED",
    pauseReason: "销售手动暂停",
    pausedAt: new Date(CALL_CONSOLE_NOW.getTime() - 30_000),
    processedCount: 3,
    connectedCount: 1,
    wechatCount: 0,
    startedAt: new Date(CALL_CONSOLE_NOW.getTime() - 60_000),
    endedAt: null,
    ...overrides,
  };
}

function fakeCallConsoleDatabase(input: {
  devices: FakeDeviceRow[];
  sessions: FakeSessionRow[];
}) {
  const calls: string[] = [];
  const findMany = vi.fn(async (raw: unknown) => {
    calls.push("device");
    const query = raw as {
      where: { userId: string; revokedAt: null };
      orderBy: Array<{
        lastHeartbeatAt?: "desc";
        updatedAt?: "desc";
        id?: "asc";
      }>;
      take: number;
    };
    return input.devices
      .filter(
        (device) =>
          device.userId === query.where.userId &&
          device.revokedAt === query.where.revokedAt,
      )
      .sort((left, right) => {
        const heartbeatDifference =
          (right.lastHeartbeatAt?.getTime() ?? -Infinity) -
          (left.lastHeartbeatAt?.getTime() ?? -Infinity);
        if (heartbeatDifference !== 0) return heartbeatDifference;
        const updatedDifference =
          right.updatedAt.getTime() - left.updatedAt.getTime();
        if (updatedDifference !== 0) return updatedDifference;
        return left.id.localeCompare(right.id);
      })
      .slice(0, query.take)
      .map((device) => ({
        id: device.id,
        name: device.name,
        platform: device.platform,
        appVersion: device.appVersion,
        lastHeartbeatAt: device.lastHeartbeatAt,
      }));
  });
  const findFirst = vi.fn(async (raw: unknown) => {
    calls.push("session");
    const query = raw as {
      where: {
        startedById: string;
        deviceId: string;
        status: { in: CrmDialSessionStatus[] };
        endedAt: null;
      };
      orderBy: Array<{ startedAt?: "desc"; id?: "desc" }>;
    };
    const session =
      input.sessions
        .filter(
          (candidate) =>
            candidate.startedById === query.where.startedById &&
            candidate.deviceId === query.where.deviceId &&
            candidate.endedAt === query.where.endedAt &&
            query.where.status.in.includes(candidate.status),
        )
        .sort((left, right) => {
          const startedDifference =
            right.startedAt.getTime() - left.startedAt.getTime();
          if (startedDifference !== 0) return startedDifference;
          return right.id.localeCompare(left.id);
        })[0] ?? null;
    return session
      ? {
          id: session.id,
          deviceId: session.deviceId,
          status: session.status,
          pauseReason: session.pauseReason,
          pausedAt: session.pausedAt,
          processedCount: session.processedCount,
          connectedCount: session.connectedCount,
          wechatCount: session.wechatCount,
        }
      : null;
  });

  return {
    calls,
    findMany,
    findFirst,
    database: {
      crmDialDevice: { findMany },
      crmDialSession: { findFirst },
    } as unknown as CallConsoleLoaderDatabase,
  };
}

describe("电脑端自动外呼控制台", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.confirmDialog.mockResolvedValue(true);
    mocks.recordDialBusinessResultAction.mockResolvedValue({
      changed: true,
    });
    mocks.markDialDecisionMakerAction.mockResolvedValue({
      changed: true,
    });
    mocks.setDialLeadIntentLevelAction.mockResolvedValue({
      changed: true,
      intentLevel: "A",
    });
  });

  it("loader 在无设备时返回空状态且不查询会话", async () => {
    const fake = fakeCallConsoleDatabase({
      devices: [],
      sessions: [fakeSession()],
    });

    const result = await loadCallConsoleData(
      fake.database,
      { id: "user-current" },
      CALL_CONSOLE_NOW,
    );

    expect(result).toEqual({
      deviceState: "NONE",
      device: null,
      session: null,
    });
    expect(fake.calls).toEqual(["device"]);
    expect(fake.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-current",
          revokedAt: null,
        },
        orderBy: [
          { lastHeartbeatAt: "desc" },
          { updatedAt: "desc" },
          { id: "asc" },
        ],
        take: 2,
      }),
    );
    expect(fake.findFirst).not.toHaveBeenCalled();
  });

  it("loader 只加载当前设备的开放会话", async () => {
    const currentDevice = fakeDevice();
    const oldSession = fakeSession({
      id: "cmsession-old",
      deviceId: "cmdevice-old",
      status: "PAUSED",
      startedAt: new Date(CALL_CONSOLE_NOW.getTime() - 120_000),
    });
    const currentSession = fakeSession({
      id: "cmsession-current",
      status: "PAUSED_WECHAT",
      startedAt: new Date(CALL_CONSOLE_NOW.getTime() - 30_000),
    });
    const fake = fakeCallConsoleDatabase({
      devices: [currentDevice],
      sessions: [oldSession, currentSession],
    });

    const result = await loadCallConsoleData(
      fake.database,
      { id: "user-current" },
      CALL_CONSOLE_NOW,
    );

    expect(result.deviceState).toBe("CURRENT");
    expect(result.device).toMatchObject({
      id: currentDevice.id,
      online: true,
    });
    expect(result.session?.id).toBe(currentSession.id);
    expect(fake.calls).toEqual(["device", "session"]);
    expect(fake.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          startedById: "user-current",
          deviceId: currentDevice.id,
          status: {
            in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
          },
          endedAt: null,
        },
      }),
    );
  });

  it("loader 在存在两台未撤销设备时返回冲突且不查询会话", async () => {
    const fake = fakeCallConsoleDatabase({
      devices: [
        fakeDevice({ id: "cmdevice-current" }),
        fakeDevice({
          id: "cmdevice-duplicate",
          lastHeartbeatAt: new Date(
            CALL_CONSOLE_NOW.getTime() - 20_000,
          ),
        }),
      ],
      sessions: [fakeSession()],
    });

    const result = await loadCallConsoleData(
      fake.database,
      { id: "user-current" },
      CALL_CONSOLE_NOW,
    );

    expect(result).toEqual({
      deviceState: "CONFLICT",
      device: null,
      session: null,
    });
    expect(fake.calls).toEqual(["device"]);
    expect(fake.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2 }),
    );
    expect(fake.findFirst).not.toHaveBeenCalled();
  });

  it("旧设备的暂停会话不会阻止新设备开始自动外呼", async () => {
    const currentDevice = fakeDevice({ id: "cmdevice-new" });
    const oldPausedSession = fakeSession({
      id: "cmsession-old-paused",
      deviceId: "cmdevice-old",
      status: "PAUSED",
    });
    const fake = fakeCallConsoleDatabase({
      devices: [currentDevice],
      sessions: [oldPausedSession],
    });

    const result = await loadCallConsoleData(
      fake.database,
      { id: "user-current" },
      CALL_CONSOLE_NOW,
    );

    expect(result.deviceState).toBe("CURRENT");
    expect(result.session).toBeNull();

    render(
      <CallConsole
        canWrite
        device={result.device}
        session={null}
        call={null}
      />,
    );
    expect(
      screen.getByRole("button", { name: "开始自动外呼" }),
    ).toBeEnabled();
  });

  it("只有一台当前设备时不渲染设备下拉框", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={SESSION}
        call={CALL}
      />,
    );

    expect(
      screen.queryByRole("combobox", { name: "外呼手机" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("销售外呼手机")).toBeVisible();
  });

  it("检测到多条有效设备时显示支持错误，不选择或展示任一设备", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        deviceConflict
        session={null}
        call={null}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "检测到多条有效设备绑定",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "联系管理员",
    );
    expect(screen.queryByText("销售外呼手机")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "外呼手机" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "开始自动外呼" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "生成绑定二维码" }),
    ).not.toBeInTheDocument();
  });

  it("显示设备在线状态、当前客户、脱敏号码、会话计数和控制按钮", () => {
    render(
      <CallConsole canWrite device={DEVICE} session={SESSION} call={CALL} />,
    );

    expect(screen.getByText("手机在线")).toBeVisible();
    expect(screen.getByText("示例科技有限公司")).toBeVisible();
    expect(screen.getByText("138****0001")).toBeVisible();
    expect(screen.getByText(/本次统计/)).toBeVisible();
    expect(screen.getByRole("button", { name: "暂停" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "结束" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: /拨号|拨打/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("设备与配对"));
    expect(screen.getByText(/最近心跳/)).toBeVisible();

    fireEvent.click(screen.getByText(/本次统计/));
    expect(screen.getByText("未接")).toBeVisible();
    expect(screen.getByText("微信暂停")).toBeVisible();
  });

  it("手机离线时禁止继续，恢复在线后允许继续", () => {
    const { rerender } = render(
      <CallConsole
        canWrite
        device={{ ...DEVICE, online: false }}
        session={{ ...SESSION, status: "PAUSED" }}
        call={null}
      />,
    );
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{
          ...SESSION,
          status: "PAUSED",
          pauseReason: "DEVICE_CALL_SETUP_FAILED",
          pausedAt: "2026-12-09T04:00:00.000Z",
        }}
        call={null}
      />,
    );
    expect(screen.getByRole("button", { name: "继续" })).toBeEnabled();
  });

  it.each([
    [
      "SYSTEM_DIALER_NOT_OPENED",
      "检查小米“后台弹出界面”、悬浮窗、全屏通知和通知权限",
    ],
    [
      "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
      "检查小米“后台弹出界面”、悬浮窗、全屏通知和通知权限",
    ],
    ["LINE_BUSY", "结束现有通话后再继续"],
    ["DEFAULT_CALL_ACCOUNT_REQUIRED", "设置默认拨号卡"],
    ["FULL_SCREEN_INTENT_PERMISSION_REQUIRED", "全屏通知和通知权限"],
    ["CALL_PERMISSION_REQUIRED", "电话权限"],
    ["NO_DIALER_HANDLER", "系统电话应用"],
    ["CALL_STATE_UNAVAILABLE", "通话状态权限"],
    ["CALL_DISPATCH_UNCERTAIN", "派发状态不确定"],
  ])("设备电话启动失败 %s 显示安全处理指引", (failureCode, guide) => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{
          ...SESSION,
          status: "PAUSED",
          pauseReason: "DEVICE_CALL_SETUP_FAILED",
          pausedAt: "2026-12-09T04:00:00.000Z",
        }}
        call={null}
        setupFailure={{
          deviceId: DEVICE.id,
          failureCode,
          completedAt: "2026-12-09T04:00:01.000Z",
        }}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(guide);
    expect(
      screen.queryByText("示例科技有限公司"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("138****0001")).not.toBeInTheDocument();
  });

  it("告警在会话恢复、无会话或暂停时间之后无失败时消失", () => {
    const setupFailure = {
      deviceId: DEVICE.id,
      failureCode: "LINE_BUSY" as const,
      completedAt: "2026-12-09T04:00:01.000Z",
    };
    const pausedSession = {
      ...SESSION,
      status: "PAUSED" as const,
      pauseReason: "DEVICE_CALL_SETUP_FAILED",
      pausedAt: "2026-12-09T04:00:00.000Z",
    };
    const { rerender } = render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={pausedSession}
        call={null}
        setupFailure={setupFailure}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "结束现有通话后再继续",
    );

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...pausedSession, status: "ACTIVE" }}
        call={null}
        setupFailure={setupFailure}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={pausedSession}
        call={null}
        setupFailure={{
          ...setupFailure,
          completedAt: "2026-12-09T03:59:59.000Z",
        }}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={null}
        call={null}
        setupFailure={setupFailure}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("服务端动作失败时不向销售暴露 React 内部错误码", async () => {
    mocks.pauseDialSessionAction.mockRejectedValue(
      Object.assign(new Error("Minified React error #441"), {
        digest: "test-digest",
      }),
    );
    render(
      <CallConsole canWrite device={DEVICE} session={SESSION} call={CALL} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "外呼状态更新未完成，请刷新页面后重试。",
      ),
    );
    expect(
      screen.queryByText(/Minified React error #441/),
    ).not.toBeInTheDocument();
  });

  it("未选择在线手机时禁止开始自动外呼", () => {
    render(
      <CallConsole
        canWrite
        device={{ ...DEVICE, online: false }}
        session={null}
        call={null}
      />,
    );
    expect(screen.getByRole("button", { name: "开始自动外呼" })).toBeDisabled();
  });

  it("无设备时禁用开始，绑定一台设备后直接使用当前设备", () => {
    const { rerender } = render(
      <CallConsole canWrite device={null} session={null} call={null} />,
    );
    expect(screen.getByRole("button", { name: "开始自动外呼" })).toBeDisabled();

    rerender(
      <CallConsole canWrite device={DEVICE} session={null} call={null} />,
    );
    expect(screen.getByRole("button", { name: "开始自动外呼" })).toBeEnabled();
  });

  it("设备详情只展示当前设备，不再渲染可选设备列表", () => {
    render(
      <CallConsole
        canWrite
        device={{ ...DEVICE, appVersion: "1.1" }}
        session={null}
        call={null}
      />,
    );

    expect(screen.getAllByText(/000001/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/000002/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", { name: "外呼手机" }),
    ).not.toBeInTheDocument();
  });

  it("显示法定代表人并支持一键标记 A/B/C/D，未标记时提示默认 D", async () => {
    render(
      <CallConsole canWrite device={DEVICE} session={SESSION} call={CALL} />,
    );

    expect(screen.getByText("法定代表人：张三")).toBeVisible();
    expect(screen.getByText(/未标记，通话完成后默认 D/)).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "标记为 A 级意向" }),
    );
    await waitFor(() =>
      expect(mocks.setDialLeadIntentLevelAction).toHaveBeenCalledWith({
        commandId: CALL.commandId,
        intentLevel: "A",
      }),
    );
  });

  it("开始、暂停、继续和结束都调用对应服务动作", async () => {
    mocks.startDialSessionAction.mockResolvedValue({});
    mocks.pauseDialSessionAction.mockResolvedValue({});
    mocks.resumeDialSessionAction.mockResolvedValue({});
    mocks.endDialSessionAction.mockResolvedValue({});

    const { rerender } = render(
      <CallConsole canWrite device={DEVICE} session={null} call={null} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "开始自动外呼" }));
    await waitFor(() =>
      expect(mocks.startDialSessionAction).toHaveBeenCalledWith({
        deviceId: DEVICE.id,
      }),
    );

    rerender(
      <CallConsole canWrite device={DEVICE} session={SESSION} call={null} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await waitFor(() =>
      expect(mocks.pauseDialSessionAction).toHaveBeenCalledWith({
        sessionId: SESSION.id,
        pauseReason: "销售手动暂停",
      }),
    );

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED" }}
        call={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "继续" }));
    await waitFor(() =>
      expect(mocks.resumeDialSessionAction).toHaveBeenCalledWith({
        sessionId: SESSION.id,
      }),
    );

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "结束" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "结束" }));
    await waitFor(() =>
      expect(mocks.endDialSessionAction).toHaveBeenCalledWith({
        sessionId: SESSION.id,
      }),
    );
  });

  it("只读账号可查看状态，但不能控制会话、配对或撤销设备", () => {
    render(
      <CallConsole
        canWrite={false}
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED_WECHAT" }}
        call={{
          ...CALL,
          technicalResult: "CONNECTED",
          durationSeconds: 63,
          canMarkOutcome: true,
          canMarkDecisionMaker: true,
        }}
      />,
    );

    expect(screen.getByText("手机在线")).toBeVisible();
    expect(screen.getByText(/当前账号可查看外呼状态/)).toBeVisible();
    expect(screen.getByRole("button", { name: "刷新设备状态" })).toBeEnabled();
    for (const name of [
      "开始自动外呼",
      "生成绑定二维码",
      "撤销 销售外呼手机",
      "已加微信",
      "暂未加成功",
      "客户拒绝",
      "投诉",
      "这是负责人",
    ]) {
      expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
    }
  });

  it("生成设备绑定二维码且不显示短码或二维码载荷明文", async () => {
    const dataUrl = "data:image/png;base64,QR_TEST_IMAGE";
    mocks.createDialDevicePairingCodeAction.mockResolvedValue({
      qrDataUrl: dataUrl,
      expiresAt: new Date("2026-12-08T10:05:00.000Z"),
    });
    render(
      <CallConsole canWrite device={null} session={null} call={null} />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "生成绑定二维码" }),
    );

    await waitFor(() =>
      expect(
        mocks.createDialDevicePairingCodeAction,
      ).toHaveBeenCalledTimes(1),
    );
    const image = await screen.findByRole("img", {
      name: "设备绑定二维码",
    });
    expect(image).toHaveAttribute("src", dataUrl);
    expect(mocks.qrCodeToDataURL).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/lawlink-pair:v1:/),
    ).not.toBeInTheDocument();
  });

  it.each([
    [
      "开发式内部错误",
      new Error("qrcode internal secret: module implementation detail"),
    ],
    [
      "生产式脱敏错误",
      Object.assign(
        new Error(
          "Minified React error #441: qrcode internal secret",
        ),
        { digest: "test-digest" },
      ),
    ],
  ])("二维码生成遇到%s只显示固定安全文案", async (_label, error) => {
    mocks.createDialDevicePairingCodeAction.mockRejectedValue(error);
    render(
      <CallConsole canWrite device={null} session={null} call={null} />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "生成绑定二维码" }),
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "二维码生成失败，请稍后重试",
      ),
    );
    expect(
      screen.queryByText(/qrcode internal secret|Minified React error/),
    ).not.toBeInTheDocument();
  });

  it("设备配对客户端组件不直接依赖 qrcode 或二维码明文载荷", () => {
    const source = readFileSync(
      path.join(
        process.cwd(),
        "src/app/(app)/crm/call-console/_components/device-pairing.tsx",
      ),
      "utf8",
    );

    expect(source).not.toContain('from "qrcode"');
    expect(source).not.toContain("toDataURL");
    expect(source).not.toContain("qrPayload");
  });

  it("电脑端只查询最近电话启动失败码和安全字段", () => {
    const source = readFileSync(
      path.join(
        process.cwd(),
        "src/app/(app)/crm/call-console/page.tsx",
      ),
      "utf8",
    );
    const queryStart = source.indexOf("const setupFailureRow =");
    const queryEnd = source.indexOf(
      "const wechatPauseSeconds",
      queryStart,
    );
    expect(queryStart).toBeGreaterThan(-1);
    expect(queryEnd).toBeGreaterThan(queryStart);
    const query = source.slice(queryStart, queryEnd);

    expect(query).toContain("DIAL_SETUP_FAILURE_CODES");
    expect(query).toContain("failureCode");
    expect(query).toContain("sessionId: dialSession.id");
    expect(query).toContain("deviceId: dialSession.deviceId");
    expect(query).toContain("completedAt: { gte: pausedAt }");
    expect(query).toContain("deviceId: true");
    expect(query).not.toContain("clientNameSnapshot");
    expect(query).not.toContain("normalizedPhone");
    expect(query).not.toContain("legalRepresentative");
  });

  it("撤销设备先使用统一确认框，确认后再调用服务", async () => {
    mocks.revokeDialDeviceAction.mockResolvedValue({});
    render(
      <CallConsole canWrite device={DEVICE} session={null} call={null} />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "撤销 销售外呼手机",
      }),
    );

    await waitFor(() =>
      expect(mocks.confirmDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "撤销销售外呼手机？",
          confirmText: "撤销设备",
          danger: true,
        }),
      ),
    );
    await waitFor(() =>
      expect(mocks.revokeDialDeviceAction).toHaveBeenCalledWith({
        deviceId: DEVICE.id,
      }),
    );
  });

  it("微信处理首屏只显示常用动作，更多处理按需展开", async () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED_WECHAT" }}
        call={{
          ...CALL,
          commandStatus: "DIALING",
          technicalResult: "CONNECTED",
          durationSeconds: 63,
          canMarkOutcome: true,
          canMarkDecisionMaker: true,
        }}
      />,
    );

    expect(screen.getByText("接通后快捷处理")).toBeVisible();
    for (const label of ["已加微信", "暂未加成功", "客户拒绝"]) {
      expect(screen.getByRole("button", { name: label })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "投诉" })).not.toBeVisible();
    expect(
      screen.queryByRole("button", { name: "继续跟进" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "已加微信" }));
    await waitFor(() =>
      expect(mocks.recordDialBusinessResultAction).toHaveBeenCalledWith({
        commandId: CALL.commandId,
        result: "WECHAT_ADDED",
      }),
    );
    fireEvent.click(screen.getByText("更多处理"));
    const decisionMakerButton = screen.getByRole("button", {
      name: "这是负责人",
    });
    await waitFor(() => expect(decisionMakerButton).toBeEnabled());
    fireEvent.click(decisionMakerButton);
    await waitFor(() =>
      expect(mocks.markDialDecisionMakerAction).toHaveBeenCalledWith({
        commandId: CALL.commandId,
      }),
    );
  });

  it("未验证接通时满 60 秒只提示人工确认，不宣称系统已接通", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={SESSION}
        call={{
          ...CALL,
          commandStatus: "DIALING",
          technicalResult: null,
          durationSeconds: 63,
          canMarkOutcome: true,
        }}
      />,
    );

    expect(
      screen.getByText("通话已满 60 秒，请确认已与客户通话"),
    ).toBeVisible();
    fireEvent.click(screen.getByText("更多处理"));
    expect(screen.getByText(/系统无法从振铃时长判断是否接通/)).toBeVisible();
    expect(screen.getByRole("button", { name: "已加微信" })).toBeVisible();
  });

  it("接通后优先显示常用动作，更多处理中保留投诉和负责人", () => {
    const { rerender } = render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED_WECHAT" }}
        call={{
          ...PENDING_CALL,
          businessResult: null,
        }}
      />,
    );

    for (const label of ["已加微信", "客户拒绝", "继续跟进"]) {
      expect(screen.getByRole("button", { name: label })).toBeVisible();
    }
    expect(screen.queryByRole("button", { name: "投诉" })).not.toBeVisible();

    fireEvent.click(screen.getByText("更多处理"));
    expect(screen.getByRole("button", { name: "投诉" })).toBeVisible();
    expect(screen.getByRole("button", { name: "这是负责人" })).toBeVisible();

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED_WECHAT" }}
        call={{
          ...PENDING_CALL,
          businessResult: "WECHAT_ADDED",
          canMarkOutcome: false,
          canMarkDecisionMaker: true,
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "这是负责人" })).toBeEnabled();
  });

  it("手机上报通话结束后立即切换为接通结果模式", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED_WECHAT" }}
        call={{
          ...PENDING_CALL,
          commandStatus: "CALL_ENDED",
          businessResult: null,
        }}
      />,
    );

    expect(screen.getByRole("button", { name: "继续跟进" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "暂未加成功" }),
    ).not.toBeInTheDocument();
  });

  it("当前通话和上一通待处理结果可以在页面同时显示", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={SESSION}
        call={CALL}
        pendingOutcome={PENDING_CALL}
      />,
    );

    expect(screen.getByText("示例科技有限公司")).toBeVisible();
    expect(screen.getByText("待处理客户有限公司")).toBeVisible();
    expect(screen.getByText("上一通待处理")).toBeVisible();
    expect(screen.getByRole("button", { name: "继续跟进" })).toBeVisible();
  });

  it("切换到下一通待处理结果时重置上一通本地保存状态", async () => {
    mocks.recordDialBusinessResultAction.mockResolvedValue({
      changed: true,
    });
    const { rerender } = render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={SESSION}
        call={CALL}
        pendingOutcome={PENDING_CALL}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "已加微信" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "已加微信" })).toBeDisabled(),
    );

    rerender(
      <CallConsole
        canWrite
        device={DEVICE}
        session={SESSION}
        call={CALL}
        pendingOutcome={{
          ...PENDING_CALL,
          commandId: "cmcommand000000000000003",
          clientName: "下一通客户有限公司",
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "已加微信" })).toBeEnabled();
  });

  it("永久禁呼或成交客户不显示外呼入口", () => {
    render(
      <CallConsole
        canWrite
        device={DEVICE}
        session={{ ...SESSION, status: "PAUSED" }}
        call={{
          ...CALL,
          permanentlyBlocked: true,
          commandStatus: "COMPLETED",
        }}
      />,
    );

    expect(screen.getByText(/系统不展示外呼入口/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /拨号|拨打/ }),
    ).not.toBeInTheDocument();
  });
});
