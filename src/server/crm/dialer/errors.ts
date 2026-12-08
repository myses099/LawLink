export type DialerApiErrorCode =
  | "INVALID_INPUT"
  | "INVALID_PAIRING_CODE"
  | "INVALID_DEVICE"
  | "COMMAND_NOT_FOUND"
  | "COMMAND_EXPIRED"
  | "ILLEGAL_COMMAND_TRANSITION"
  | "DEVICE_OFFLINE"
  | "SESSION_CONFLICT"
  | "FORBIDDEN"
  | "DEVICE_BOUND_TO_ANOTHER_USER"
  | "DEVICE_ALREADY_BOUND"
  | "USER_ALREADY_HAS_DEVICE"
  | "SERVICE_BUSY";

export type DialerDeviceBindingErrorCode =
  | "DEVICE_BOUND_TO_ANOTHER_USER"
  | "DEVICE_ALREADY_BOUND"
  | "USER_ALREADY_HAS_DEVICE";

export class DialerApiError extends Error {
  readonly code: DialerApiErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    code: DialerApiErrorCode,
    status: number,
    message: string,
    options: { retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "DialerApiError";
    this.code = code;
    this.status = status;
    this.retryable = options.retryable === true;
  }
}

export function invalidDeviceError() {
  return new DialerApiError(
    "INVALID_DEVICE",
    401,
    "设备凭证无效或已撤销",
  );
}

export function illegalCommandTransitionError() {
  return new DialerApiError(
    "ILLEGAL_COMMAND_TRANSITION",
    409,
    "指令状态不允许此操作",
  );
}

export function dialerServiceBusyError() {
  return new DialerApiError(
    "SERVICE_BUSY",
    503,
    "外呼服务繁忙，请稍后重试",
    { retryable: true },
  );
}
