const SESSION_STATUSES = new Set([
  "ACTIVE",
  "PAUSED",
  "PAUSED_WECHAT",
]);

const SESSION_ERROR_LABELS = {
  DEVICE_OFFLINE: "外呼手机当前离线，暂时不能继续。",
  FORBIDDEN: "当前账号没有外呼会话操作权限。",
  INVALID_DEVICE: "设备凭证无效或已被撤销，请重新绑定。",
  NOT_PAIRED: "尚未绑定设备，不能控制外呼会话。",
  SESSION_CONFLICT: "当前通话尚未结束，暂时不能继续下一条。",
  AUTH_CONFIGURATION_ERROR: "服务端认证配置异常，请检查部署配置。",
};

function sessionErrorCode(error) {
  return (
    error?.errorCode ||
    error?.code ||
    error?.data?.errorCode ||
    error?.data?.code ||
    ""
  );
}

function sessionErrorMessage(error) {
  return typeof error?.message === "string" && error.message
    ? error.message
    : "外呼会话请求失败。";
}

function normalizedSession(session) {
  if (!session || typeof session !== "object") return null;
  const status =
    typeof session.status === "string"
      ? session.status.trim().toUpperCase()
      : "";
  if (!SESSION_STATUSES.has(status)) return null;
  return {
    status,
    pauseReason:
      typeof session.pauseReason === "string" &&
      session.pauseReason.trim()
        ? session.pauseReason.trim()
        : null,
    currentCommandId:
      typeof session.currentCommandId === "string" &&
      session.currentCommandId.trim()
        ? session.currentCommandId.trim()
        : null,
  };
}

function normalizedError(error) {
  if (!error) return null;
  return {
    code: sessionErrorCode(error),
    message: sessionErrorMessage(error),
    retryable: error?.retryable === true,
    statusCode:
      typeof error?.statusCode === "number" ? error.statusCode : null,
  };
}

export function createDialSessionViewState() {
  let session = null;
  let error = null;
  return {
    get session() {
      return session;
    },
    get error() {
      return error;
    },
    reset() {
      session = null;
      error = null;
    },
    acceptSession(nextSession) {
      session = normalizedSession(nextSession);
      error = null;
      return session;
    },
    acceptError(nextError) {
      error = normalizedError(nextError);
      return session;
    },
  };
}

export function createLatestRequestGate() {
  let latest = 0;
  return {
    begin() {
      latest += 1;
      return latest;
    },
    invalidate() {
      latest += 1;
      return latest;
    },
    isCurrent(token) {
      return token === latest;
    },
  };
}

function sessionStateLabel(session) {
  if (!session) return "暂无外呼会话";
  if (session.status === "ACTIVE") return "外呼会话进行中";
  if (session.status === "PAUSED_WECHAT") {
    return "外呼已因微信节点暂停";
  }
  return "外呼已暂停";
}

function pauseReasonLabel(session) {
  if (!session || session.status === "ACTIVE") return "";
  if (session.status === "PAUSED_WECHAT") {
    return "暂停原因：已添加微信，等待人工继续。";
  }
  if (session.pauseReason === "MANUAL_PAUSE") {
    return "暂停原因：手动暂停。";
  }
  if (session.pauseReason) {
    return `暂停原因：${session.pauseReason}`;
  }
  return "暂停原因：外呼会话已暂停。";
}

function deviceBlockedHint(deviceStatus) {
  if (!deviceStatus) {
    return "正在读取设备状态，暂不能控制外呼会话。";
  }
  if (deviceStatus.localStateAvailable === false) {
    return "设备本地状态不可用，请检查本地凭证后再控制外呼会话。";
  }
  if (deviceStatus.pendingDeviceRevocation) {
    return "服务器设备撤销待处理，暂不能控制外呼会话。";
  }
  if (!deviceStatus.paired) {
    return "设备尚未绑定，请先完成扫码绑定。";
  }
  if (
    deviceStatus.permissionsGranted === false ||
    deviceStatus.backgroundDialGranted === false ||
    deviceStatus.backgroundActivityGranted === false
  ) {
    return "电话、通知或后台拨号权限尚未就绪，暂不能控制外呼会话。";
  }
  return "";
}

function sessionErrorHint(error) {
  if (!error) return "";
  const specific = SESSION_ERROR_LABELS[error.code] || error.message;
  return `${specific} 界面保留上次状态，稍后将自动刷新服务器状态。`;
}

export function renderDialSessionControls({
  deviceStatus,
  session,
  sessionError,
  actionPending = false,
}) {
  const current = normalizedSession(session);
  const error = normalizedError(sessionError);
  const blockedHint = deviceBlockedHint(deviceStatus);
  const action =
    current?.status === "ACTIVE"
      ? "pause"
      : current &&
          (current.status === "PAUSED" ||
            current.status === "PAUSED_WECHAT")
        ? "resume"
        : null;
  const controlDisabled =
    actionPending || Boolean(error) || Boolean(blockedHint);
  const hint =
    (error && sessionErrorHint(error)) ||
    blockedHint ||
    (action === "pause"
      ? "暂停只停止下发下一条，不会挂断当前系统电话。"
      : action === "resume"
        ? "继续只恢复下发下一条，不会自动拨号或挂断当前系统电话。"
        : "暂无外呼会话；会话开始后可在这里暂停或继续。");
  let state = action || "idle";
  if (blockedHint) state = "blocked";
  if (error?.code === "DEVICE_OFFLINE" || error?.retryable) {
    state = "offline";
  } else if (error) {
    state = "blocked";
  }

  return {
    state,
    label: sessionStateLabel(current),
    detail: pauseReasonLabel(current),
    hint,
    action,
    pause: {
      hidden: action !== "pause",
      disabled: action !== "pause" || controlDisabled,
    },
    resume: {
      hidden: action !== "resume",
      disabled: action !== "resume" || controlDisabled,
    },
  };
}

export function dialSessionActionErrorMessage(error, action) {
  const code = sessionErrorCode(error);
  return (
    SESSION_ERROR_LABELS[code] ||
    sessionErrorMessage(error) ||
    (action === "pause"
      ? "暂停外呼失败，服务器状态未改变。"
      : "继续外呼失败，服务器状态未改变。")
  );
}
