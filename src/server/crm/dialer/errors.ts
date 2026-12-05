export type DialerApiErrorCode =
  | "INVALID_INPUT"
  | "INVALID_PAIRING_CODE"
  | "INVALID_DEVICE"
  | "COMMAND_NOT_FOUND"
  | "COMMAND_EXPIRED"
  | "ILLEGAL_COMMAND_TRANSITION"
  | "FORBIDDEN";

export class DialerApiError extends Error {
  readonly code: DialerApiErrorCode;
  readonly status: number;

  constructor(
    code: DialerApiErrorCode,
    status: number,
    message: string,
  ) {
    super(message);
    this.name = "DialerApiError";
    this.code = code;
    this.status = status;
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
