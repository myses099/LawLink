export const DIAL_SETUP_FAILURE_CODES = [
  "SYSTEM_DIALER_NOT_OPENED",
  "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED",
  "LINE_BUSY",
  "DEFAULT_CALL_ACCOUNT_REQUIRED",
  "FULL_SCREEN_INTENT_PERMISSION_REQUIRED",
  "CALL_PERMISSION_REQUIRED",
  "NO_DIALER_HANDLER",
  "CALL_STATE_UNAVAILABLE",
  "CALL_DISPATCH_UNCERTAIN",
] as const;

export type DialSetupFailureCode =
  (typeof DIAL_SETUP_FAILURE_CODES)[number];

export const DEVICE_CALL_SETUP_FAILED_PAUSE_REASON =
  "DEVICE_CALL_SETUP_FAILED";

const setupFailureCodes = new Set<string>(DIAL_SETUP_FAILURE_CODES);

export function isDialSetupFailureCode(
  value: string | null | undefined,
): value is DialSetupFailureCode {
  return Boolean(value && setupFailureCodes.has(value));
}

export type DialSetupFailureGuidance = {
  title: string;
  detail: string;
};

export function dialSetupFailureGuidance(
  failureCode: string | null | undefined,
): DialSetupFailureGuidance | null {
  switch (failureCode) {
    case "SYSTEM_DIALER_NOT_OPENED":
    case "BACKGROUND_ACTIVITY_PERMISSION_REQUIRED":
      return {
        title: "系统电话启动失败，自动外呼已暂停",
        detail:
          "请检查小米“后台弹出界面”、悬浮窗、全屏通知和通知权限，处理后继续外呼。",
      };
    case "LINE_BUSY":
      return {
        title: "手机线路正忙，自动外呼已暂停",
        detail: "请结束现有通话后再继续，系统不会尝试连拨下一位。",
      };
    case "DEFAULT_CALL_ACCOUNT_REQUIRED":
      return {
        title: "未设置默认拨号卡，自动外呼已暂停",
        detail:
          "请设置默认拨号卡：在系统电话设置中选择默认 SIM，返回后继续外呼。",
      };
    case "FULL_SCREEN_INTENT_PERMISSION_REQUIRED":
      return {
        title: "全屏通知权限未就绪，自动外呼已暂停",
        detail:
          "请将外呼通知设为高优先级并允许全屏通知和通知权限，处理后继续外呼。",
      };
    case "CALL_PERMISSION_REQUIRED":
      return {
        title: "电话权限不可用，自动外呼已暂停",
        detail:
          "请授予电话权限和通话状态权限，并确认系统电话可正常使用后继续。",
      };
    case "NO_DIALER_HANDLER":
      return {
        title: "未找到系统电话应用，自动外呼已暂停",
        detail:
          "请启用或安装系统电话应用，确认可正常拨号后继续外呼。",
      };
    case "CALL_STATE_UNAVAILABLE":
      return {
        title: "无法读取电话线路状态，自动外呼已暂停",
        detail:
          "请检查通话状态权限和系统电话的电话线路状态，确认线路空闲后继续外呼。",
      };
    case "CALL_DISPATCH_UNCERTAIN":
      return {
        title: "电话派发状态不确定，自动外呼已暂停",
        detail:
          "派发状态不确定，应用或系统可能在启动电话时中断；请先核对手机最近通话，确认没有实际拨出后再继续外呼。",
      };
    default:
      return null;
  }
}

export type DialSetupFailureVisibilityInput = {
  sessionStatus: string | null;
  pauseReason: string | null;
  sessionDeviceId: string | null;
  pausedAt: string | null;
  selectedDeviceId: string | null;
  failureDeviceId: string | null;
  failureCompletedAt: string | null;
};

export function shouldShowDialSetupFailure(
  input: DialSetupFailureVisibilityInput | null,
): boolean {
  if (
    !input ||
    input.sessionStatus !== "PAUSED" ||
    input.pauseReason !== DEVICE_CALL_SETUP_FAILED_PAUSE_REASON ||
    !input.sessionDeviceId ||
    input.sessionDeviceId !== input.selectedDeviceId ||
    input.failureDeviceId !== input.selectedDeviceId ||
    !input.pausedAt ||
    !input.failureCompletedAt
  ) {
    return false;
  }
  const pausedAt = Date.parse(input.pausedAt);
  const completedAt = Date.parse(input.failureCompletedAt);
  return (
    Number.isFinite(pausedAt) &&
    Number.isFinite(completedAt) &&
    completedAt >= pausedAt
  );
}
