const SESSION_STATUSES = new Set([
  "ACTIVE",
  "PAUSED",
  "PAUSED_WECHAT",
]);

const SESSION_ERROR_LABELS = {
  AUTH_CONFIGURATION_ERROR: "服务端认证配置异常，请检查部署配置。",
  DEVICE_OFFLINE: "外呼手机当前离线。",
  FORBIDDEN: "当前账号没有外呼会话操作权限。",
  INVALID_DEVICE: "设备凭证无效或已被撤销，请重新绑定。",
  NOT_PAIRED: "尚未绑定设备，不能控制外呼会话。",
  REQUEST_FAILED: "无法连接外呼服务，请检查网络。",
  SERVICE_BUSY: "外呼服务繁忙，请稍后重试。",
  SESSION_CONFLICT: "当前通话尚未结束，暂时不能继续下一条。",
  SESSION_CONTROL_FAILED: "外呼会话操作未完成。",
  SESSION_STATUS_FAILED: "无法读取外呼会话状态。",
  SESSION_SYNC_MISMATCH: "操作结果与服务器会话不一致。",
};

function stringValue(value) {
  return typeof value === "string" && value.trim()
    ? value.trim()
    : "";
}

function finiteNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sessionErrorMessage(error) {
  return stringValue(error?.message) || "外呼会话请求失败。";
}

function normalizedSession(session) {
  if (!session || typeof session !== "object") return null;
  const status = stringValue(session.status).toUpperCase();
  if (!SESSION_STATUSES.has(status)) return null;
  return {
    status,
    pauseReason: stringValue(session.pauseReason) || null,
    currentCommandId: stringValue(session.currentCommandId) || null,
  };
}

export function normalizeDialSessionError(error) {
  if (!error) return null;
  const data =
    error.data && typeof error.data === "object" ? error.data : {};
  const dataRetryable =
    typeof data.retryable === "boolean" ? data.retryable : null;
  const dataStatusCode = finiteNumber(data.statusCode);
  const dataRetryAfterMillis = finiteNumber(data.retryAfterMillis);
  return {
    code:
      stringValue(data.errorCode) ||
      stringValue(data.code) ||
      stringValue(error.errorCode) ||
      stringValue(error.code),
    message: stringValue(data.message) || sessionErrorMessage(error),
    retryable:
      dataRetryable ??
      (typeof error.retryable === "boolean" ? error.retryable : false),
    statusCode:
      dataStatusCode ?? finiteNumber(error.statusCode),
    retryAfterMillis:
      dataRetryAfterMillis ??
      finiteNumber(error.retryAfterMillis),
  };
}

function expectedStatusForAction(action) {
  if (action === "pause") return "PAUSED";
  if (action === "resume") return "ACTIVE";
  return null;
}

export function sessionControlMatchesAction(action, session) {
  const current = normalizedSession(session);
  const expected = expectedStatusForAction(action);
  return Boolean(current && expected && current.status === expected);
}

export function createDialSessionViewState() {
  let session = null;
  let deviceOnline = null;
  let statusConfirmed = false;
  let error = null;

  return {
    get session() {
      return session;
    },
    get deviceOnline() {
      return deviceOnline;
    },
    get statusConfirmed() {
      return statusConfirmed;
    },
    get error() {
      return error;
    },
    reset() {
      session = null;
      deviceOnline = null;
      statusConfirmed = false;
      error = null;
    },
    acceptStatus(status) {
      session = normalizedSession(status?.session);
      deviceOnline =
        typeof status?.deviceOnline === "boolean"
          ? status.deviceOnline
          : null;
      statusConfirmed = deviceOnline !== null;
      error = null;
      return session;
    },
    acceptError(nextError) {
      error = normalizeDialSessionError(nextError);
      return session;
    },
    acceptControlResult(action, result) {
      const nextSession = normalizedSession(result?.session);
      const expectedStatus = expectedStatusForAction(action);
      if (
        !nextSession ||
        !expectedStatus ||
        nextSession.status !== expectedStatus
      ) {
        error = normalizeDialSessionError({
          message: "操作结果与服务器会话不一致",
          code: "SESSION_SYNC_MISMATCH",
          data: {
            errorCode: "SESSION_SYNC_MISMATCH",
            retryable: true,
          },
        });
        return {
          matched: false,
          expectedStatus,
          session: nextSession,
        };
      }
      session = nextSession;
      statusConfirmed = true;
      error = null;
      return {
        matched: true,
        expectedStatus,
        session: nextSession,
      };
    },
  };
}

export function createMergedRefreshCoordinator({
  refresh,
  onBusyChange = () => undefined,
}) {
  let epoch = 0;
  let current = null;
  let tail = null;
  let busy = false;

  function isCurrent(token) {
    return token === epoch;
  }

  function notifyBusy(nextBusy) {
    if (busy === nextBusy) return;
    busy = nextBusy;
    try {
      onBusyChange(nextBusy);
    } catch {
      // Observers must not corrupt coordinator state.
    }
  }

  function deferred() {
    let resolve = () => undefined;
    let reject = () => undefined;
    const promise = new Promise((nextResolve, nextReject) => {
      resolve = nextResolve;
      reject = nextReject;
    });
    return { promise, resolve, reject };
  }

  function launchGeneration(external = null) {
    const token = epoch + 1;
    epoch = token;
    const completion = external ?? deferred();
    const generation = {
      token,
      promise: completion.promise,
    };
    current = generation;
    notifyBusy(true);
    const execution = (async () => {
      try {
        await refresh(token);
      } finally {
        finishGeneration(generation);
      }
    })();
    execution.then(completion.resolve, completion.reject);
    return generation;
  }

  function finishGeneration(generation) {
    if (current !== generation) return;
    if (tail) {
      const next = tail;
      tail = null;
      launchGeneration(next);
      return;
    }
    current = null;
    notifyBusy(false);
  }

  function createTail() {
    const next = deferred();
    tail = next;
    return next;
  }

  return {
    schedule({ force = false } = {}) {
      if (tail) return tail.promise;
      if (current) {
        if (force && !isCurrent(current.token)) {
          return createTail().promise;
        }
        return current.promise;
      }
      return launchGeneration().promise;
    },
    invalidate() {
      epoch += 1;
      return epoch;
    },
    isCurrent,
    get busy() {
      return busy;
    },
  };
}

export function sessionRefreshRetryDelay(retryAfterMillis) {
  const requested = finiteNumber(retryAfterMillis);
  if (requested === null || requested <= 0) return 0;
  return Math.min(15_000, Math.max(1_500, requested));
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
  return "";
}

function dialingPermissionsReady(deviceStatus) {
  return Boolean(
    deviceStatus?.permissionsGranted === true &&
      deviceStatus?.backgroundDialGranted === true &&
      deviceStatus?.backgroundActivityGranted !== false,
  );
}

function sessionErrorHint(error) {
  if (!error) return "";
  const specific = SESSION_ERROR_LABELS[error.code] || error.message;
  return `${specific} 界面保留上次状态，正在重新同步。`;
}

export function renderDialSessionControls({
  deviceStatus,
  deviceOnline,
  statusConfirmed,
  session,
  sessionError,
  actionPending = false,
}) {
  const current = normalizedSession(session);
  const error = normalizeDialSessionError(sessionError);
  const blockedHint = deviceBlockedHint(deviceStatus);
  const onlineKnown = typeof deviceOnline === "boolean";
  const confirmed = statusConfirmed === true && onlineKnown;
  const action =
    current?.status === "ACTIVE"
      ? "pause"
      : current &&
          (current.status === "PAUSED" ||
            current.status === "PAUSED_WECHAT")
        ? "resume"
        : null;
  const baseBlocked =
    actionPending ||
    Boolean(error) ||
    Boolean(blockedHint) ||
    !confirmed;
  const pauseDisabled = action !== "pause" || baseBlocked;
  const resumeDisabled =
    action !== "resume" ||
    baseBlocked ||
    deviceOnline !== true ||
    !dialingPermissionsReady(deviceStatus);
  const offlineHint =
    deviceOnline === false
      ? action === "pause"
        ? "外呼手机当前离线；暂停仍可用于停止下发下一条，不会挂断当前系统电话。"
        : "外呼手机当前离线，暂时不能继续。"
      : "";
  const permissionHint =
    action === "resume" &&
    deviceOnline === true &&
    !dialingPermissionsReady(deviceStatus)
      ? "电话、通知或后台拨号权限尚未就绪，暂时不能继续。"
      : "";
  const confirmationHint =
    !confirmed && !blockedHint
      ? "正在确认服务器会话状态，暂不能控制外呼。"
      : "";
  const hint =
    (error && sessionErrorHint(error)) ||
    blockedHint ||
    confirmationHint ||
    offlineHint ||
    permissionHint ||
    (action === "pause"
      ? "暂停只停止下发下一条，不会挂断当前系统电话。"
      : action === "resume"
        ? "继续只恢复下发下一条，不会自动拨号或挂断当前系统电话。"
        : "暂无外呼会话；会话开始后可在这里暂停或继续。");
  let state = action || "idle";
  if (error?.code === "DEVICE_OFFLINE" || error?.retryable) {
    state = "offline";
  } else if (error) {
    state = "blocked";
  } else if (blockedHint) {
    state = "blocked";
  } else if (!confirmed || deviceOnline === false) {
    state = "offline";
  }

  return {
    state,
    label: sessionStateLabel(current),
    detail: pauseReasonLabel(current),
    hint,
    action,
    offline: deviceOnline === false,
    statusConfirmed: confirmed,
    pause: {
      hidden: action !== "pause",
      disabled: pauseDisabled,
    },
    resume: {
      hidden: action !== "resume",
      disabled: resumeDisabled,
    },
  };
}

export function dialSessionActionErrorMessage(error, action) {
  const normalized = normalizeDialSessionError(error);
  const code = normalized?.code || "";
  return (
    SESSION_ERROR_LABELS[code] ||
    normalized?.message ||
    (action === "pause"
      ? "暂停外呼请求失败。"
      : "继续外呼请求失败。")
  );
}
