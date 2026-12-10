import {
  PairingScannerController,
  pairingScanBlockedReason,
} from "./pairing-scan.js";
import {
  createDialSessionViewState,
  createMergedRefreshCoordinator,
  dialSessionActionErrorMessage,
  normalizeDialSessionError,
  renderDialSessionControls,
  sessionRefreshRetryDelay,
} from "./session-controls.js";
import {
  checkForDialerUpdate,
  createDialerUpdateController,
} from "./update.js";

const plugin = () => window.Capacitor?.Plugins?.LawLinkDialer;
const barcodeScannerPlugin = () =>
  window.Capacitor?.Plugins?.BarcodeScanner;
const scanPairingButton = document.querySelector("#scan-pairing-button");
const pairingAccount = document.querySelector("#pairing-account");
const pairingAccountName = document.querySelector(
  "#pairing-account-name",
);
const pairMessage = document.querySelector("#pair-message");
const pairingScanOverlay = document.querySelector("#pairing-scan-overlay");
const pairingScanMessage = document.querySelector("#pairing-scan-message");
const cancelPairingScanButton = document.querySelector(
  "#cancel-pairing-scan-button",
);
const cameraPermissionGuidance = document.querySelector(
  "#camera-permission-guidance",
);
const openCameraSettingsButton = document.querySelector(
  "#open-camera-settings-button",
);
const serviceMessage = document.querySelector("#service-message");
const statusTitle = document.querySelector("#status-title");
const serviceStatus = document.querySelector("#service-status");
const deviceDescription = document.querySelector("#device-description");
const pairingPanel = document.querySelector("#pairing-panel");
const pairingSummaryStatus = document.querySelector("#pairing-summary-status");
const permissionsButton = document.querySelector("#permissions-button");
const backgroundDialButton = document.querySelector("#background-dial-button");
const startButton = document.querySelector("#start-button");
const stopButton = document.querySelector("#stop-button");
const unpairButton = document.querySelector("#unpair-button");
const liveCallPanel = document.querySelector("#live-call-panel");
const callClient = document.querySelector("#call-client");
const callLegalRepresentative = document.querySelector(
  "#call-legal-representative",
);
const callPhase = document.querySelector("#call-phase");
const callPhone = document.querySelector("#call-phone");
const callDuration = document.querySelector("#call-duration");
const callResult = document.querySelector("#call-result");
const pendingRevocationCard = document.querySelector(
  "#pending-revocation-card",
);
const retryPendingRevocationButton = document.querySelector(
  "#retry-pending-revocation-button",
);
const retryPendingRevocationMessage = document.querySelector(
  "#retry-pending-revocation-message",
);
const pairingDesktopGuidance = document.querySelector(
  "#pairing-desktop-guidance",
);
const dialSessionStatus = document.querySelector("#dial-session-status");
const dialSessionPanel = document.querySelector("#dial-session-panel");
const dialSessionState = document.querySelector("#dial-session-state");
const dialSessionDetail = document.querySelector("#dial-session-detail");
const dialSessionHint = document.querySelector("#dial-session-hint");
const pauseSessionButton = document.querySelector("#pause-session-button");
const resumeSessionButton = document.querySelector("#resume-session-button");
const appUpdateCard = document.querySelector("#app-update-card");
const appUpdateVersion = document.querySelector("#app-update-version");
const appUpdateNotes = document.querySelector("#app-update-notes");
const downloadUpdateButton = document.querySelector(
  "#download-update-button",
);
const appUpdateMessage = document.querySelector("#app-update-message");
const appUpdateDiagnostic = document.querySelector(
  "#app-update-diagnostic",
);
let unpairConfirmationPending = false;
let unpairConfirmationTimer = 0;
let pairingInitialized = false;
let lastActiveCall = null;
let pairingDesktopGuidancePinned = false;
let lastDeviceStatus = null;
let pairingScannerController = null;
let dialSessionActionPending = false;
let dialSessionRefreshBusy = false;
let sessionRefreshNotBefore = 0;
let sessionRetryTimer = 0;
const dialSessionViewState = createDialSessionViewState();
const sessionRefreshCoordinator = createMergedRefreshCoordinator({
  refresh: (requestToken) => performRefreshStatus(requestToken),
  onBusyChange(busy) {
    dialSessionRefreshBusy = busy;
    updateDialSessionBusy();
  },
});

async function readCurrentDialerVersion() {
  const nativePlugin = plugin();
  if (typeof nativePlugin?.getVersionInfo !== "function") {
    throw new Error("当前安装包不支持版本读取");
  }
  const info = await nativePlugin.getVersionInfo();
  return {
    versionCode: Number(info?.versionCode),
    versionName: String(info?.versionName || ""),
  };
}

async function installDialerUpdate(manifest, onProgress) {
  const nativePlugin = plugin();
  if (typeof nativePlugin?.downloadAndInstallUpdate !== "function") {
    throw new Error("当前安装包不支持在线更新");
  }
  let progressListener = null;
  try {
    if (typeof nativePlugin.addListener === "function") {
      progressListener = await nativePlugin.addListener(
        "updateProgress",
        (event) => {
          onProgress({
            phase: String(event?.phase || ""),
            percent:
              event?.percent === null ||
              event?.percent === undefined
                ? null
                : Number(event.percent),
          });
        },
      );
    }
    return await nativePlugin.downloadAndInstallUpdate({
      apkUrl: manifest.apkUrl,
      sha256: manifest.sha256,
      versionCode: manifest.versionCode,
    });
  } finally {
    await progressListener?.remove?.();
  }
}

const updateController = createDialerUpdateController({
  elements: {
    card: appUpdateCard,
    version: appUpdateVersion,
    notes: appUpdateNotes,
    button: downloadUpdateButton,
    message: appUpdateMessage,
    diagnostic: appUpdateDiagnostic,
  },
  check: () =>
    checkForDialerUpdate({
      readCurrentVersion: readCurrentDialerVersion,
    }),
  installUpdate: installDialerUpdate,
});

function resetUnpairConfirmation() {
  window.clearTimeout(unpairConfirmationTimer);
  unpairConfirmationPending = false;
  if (unpairButton) {
    unpairButton.textContent = "解除本机绑定";
  }
}

function errorMessage(error, fallback) {
  return typeof error?.message === "string" && error.message
    ? error.message
    : fallback;
}

function errorCode(error) {
  return error?.code || error?.errorCode || error?.data?.errorCode || "";
}

function showPairingDesktopGuidance(visible) {
  if (pairingDesktopGuidance) {
    pairingDesktopGuidance.hidden = !visible;
  }
}

function clearPairingDesktopGuidance() {
  pairingDesktopGuidancePinned = false;
  showPairingDesktopGuidance(false);
}

function showCameraPermissionGuidance(visible) {
  if (cameraPermissionGuidance) {
    cameraPermissionGuidance.hidden = !visible;
  }
}

function renderPairingAccount(accountName) {
  const safeAccountName =
    typeof accountName === "string" ? accountName.trim() : "";
  if (pairingAccount) {
    pairingAccount.hidden = !safeAccountName;
  }
  if (pairingAccountName) {
    pairingAccountName.textContent = safeAccountName;
  }
}

function pairingScanButtonLabel(
  scanBusy,
  blockedReason,
  scannerAvailable,
) {
  if (scanBusy) return "正在处理扫码…";
  if (blockedReason === "status-unknown") return "正在确认绑定状态";
  if (blockedReason === "local-state-error") {
    return "设备状态异常，暂不能扫码";
  }
  if (blockedReason === "pending-revocation") {
    return "撤销处理后可扫码";
  }
  if (blockedReason === "service-active") {
    return "停止后台服务后可扫码";
  }
  if (blockedReason === "paired") return "已绑定，需先解除";
  return scannerAvailable ? "扫码绑定" : "请在安卓 App 内扫码";
}

function renderPairingScanAvailability(status) {
  if (!scanPairingButton) return;
  const blockedReason = pairingScanBlockedReason(status);
  const scannerAvailable = Boolean(
    plugin() && barcodeScannerPlugin(),
  );
  const scanBusy =
    !pairingScannerController ||
    pairingScannerController.isBusy();
  scanPairingButton.disabled =
    scanBusy ||
    Boolean(blockedReason) ||
    !scannerAvailable;
  scanPairingButton.textContent = pairingScanButtonLabel(
    scanBusy,
    blockedReason,
    scannerAvailable,
  );
}

function renderPendingRevocation(pending) {
  if (!pendingRevocationCard) return;
  pendingRevocationCard.hidden = !pending;
  if (!pending) {
    retryPendingRevocationMessage.textContent = "";
    showPairingDesktopGuidance(pairingDesktopGuidancePinned);
    return;
  }
  pairingDesktopGuidancePinned = true;
  showPairingDesktopGuidance(true);
}

function setBusy(button, busy, label) {
  if (!(button instanceof HTMLButtonElement)) return;
  button.disabled = busy;
  if (busy) {
    button.dataset.label = button.textContent ?? "";
    button.textContent = label;
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
}

const callPhaseLabels = {
  PREPARING: "准备中",
  CALLING: "正在拨号",
  IN_CALL: "电话占用中",
  FINISHING: "正在读取结果",
  COMPLETED: "已结束",
  FAILED: "失败",
};

const technicalResultLabels = {
  CONNECTED: "已接通",
  SHORT_CALL: "10 秒内挂断",
  NO_ANSWER: "未接通",
  UNKNOWN: "结果待确认",
  FAILED: "拨号失败",
};

function updateCallDuration() {
  if (!lastActiveCall?.startedAtMillis) {
    callDuration.textContent = "0 秒";
    return;
  }
  const endedAt = lastActiveCall.endedAtMillis || Date.now();
  const seconds = Math.max(
    0,
    Math.floor((endedAt - lastActiveCall.startedAtMillis) / 1000),
  );
  callDuration.textContent = `${seconds} 秒`;
}

function renderActiveCall(activeCall) {
  lastActiveCall = activeCall ?? null;
  if (!activeCall || Date.now() - (activeCall.updatedAtMillis || 0) > 300_000) {
    liveCallPanel.hidden = true;
    return;
  }

  liveCallPanel.hidden = false;
  callClient.textContent = activeCall.clientName || "外呼客户";
  callLegalRepresentative.textContent =
    `法定代表人：${activeCall.legalRepresentative || "未登记"}`;
  callPhone.textContent = activeCall.phoneLast4
    ? `手机尾号 ${activeCall.phoneLast4}`
    : "手机尾号 —";
  callPhase.textContent =
    callPhaseLabels[activeCall.phase] || "处理中";
  callPhase.dataset.state =
    activeCall.phase === "FAILED" ? "failed" : "running";
  const result =
    technicalResultLabels[activeCall.technicalResult] ||
    activeCall.message ||
    "正在读取本次呼叫状态。";
  callResult.textContent = result;
  updateCallDuration();
}

const dialSessionStateLabels = {
  pause: "进行中",
  resume: "已暂停",
  idle: "无会话",
  offline: "离线",
  blocked: "不可操作",
};

function updateDialSessionBusy() {
  if (!dialSessionPanel) return;
  dialSessionPanel.setAttribute(
    "aria-busy",
    String(dialSessionActionPending || dialSessionRefreshBusy),
  );
}

function renderDialSessionPanel() {
  const view = renderDialSessionControls({
    deviceStatus: lastDeviceStatus,
    deviceOnline: dialSessionViewState.deviceOnline,
    statusConfirmed: dialSessionViewState.statusConfirmed,
    session: dialSessionViewState.session,
    sessionError: dialSessionViewState.error,
    actionPending: dialSessionActionPending,
  });
  if (dialSessionStatus) {
    dialSessionStatus.textContent = view.label;
  }
  if (dialSessionState) {
    dialSessionState.textContent =
      dialSessionStateLabels[view.state] || "读取中";
    dialSessionState.dataset.state = view.state;
  }
  if (dialSessionDetail) {
    dialSessionDetail.textContent =
      view.detail || "会话状态与后台服务相互独立。";
  }
  if (dialSessionHint) {
    dialSessionHint.textContent = view.hint;
  }
  if (pauseSessionButton) {
    pauseSessionButton.hidden = view.pause.hidden;
    pauseSessionButton.disabled = view.pause.disabled;
  }
  if (resumeSessionButton) {
    resumeSessionButton.hidden = view.resume.hidden;
    resumeSessionButton.disabled = view.resume.disabled;
  }
  updateDialSessionBusy();
}

function applySessionRefreshResult(sessionResult) {
  if (dialSessionActionPending) return;
  if (sessionResult.status === "fulfilled") {
    const value = sessionResult.value;
    if (
      !Object.prototype.hasOwnProperty.call(value ?? {}, "session") ||
      typeof value?.deviceOnline !== "boolean"
    ) {
      dialSessionViewState.acceptError({
        message: "服务器会话状态缺少必要字段",
        code: "SESSION_STATUS_FAILED",
        data: {
          errorCode: "SESSION_STATUS_FAILED",
          retryable: true,
        },
      });
      return;
    }
    clearSessionRetryDelay();
    dialSessionViewState.acceptStatus({
      session: value.session,
      deviceOnline: value.deviceOnline,
    });
  } else {
    dialSessionViewState.acceptError(sessionResult.reason);
    honorSessionRetryAfter(sessionResult.reason);
  }
}

function clearSessionRetryDelay() {
  window.clearTimeout(sessionRetryTimer);
  sessionRetryTimer = 0;
  sessionRefreshNotBefore = 0;
}

function honorSessionRetryAfter(error) {
  const retryAfterMillis =
    normalizeDialSessionError(error)?.retryAfterMillis;
  const delayMillis =
    sessionRefreshRetryDelay(retryAfterMillis);
  if (!delayMillis) return;
  sessionRefreshNotBefore = Date.now() + delayMillis;
  window.clearTimeout(sessionRetryTimer);
  sessionRetryTimer = window.setTimeout(() => {
    sessionRetryTimer = 0;
    sessionRefreshNotBefore = 0;
    void refreshStatus({ force: true });
  }, delayMillis);
}

async function performRefreshStatus(requestToken) {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    lastDeviceStatus = null;
    dialSessionViewState.reset();
    statusTitle.textContent = "请在安卓 App 内使用";
    deviceDescription.textContent =
      "当前页面是外呼终端外壳，设备绑定和外呼服务只在安卓 App 中可用。";
    serviceStatus.textContent = "预览模式";
    serviceStatus.dataset.state = "unpaired";
    pairingSummaryStatus.textContent = "未绑定";
    pairingSummaryStatus.dataset.paired = "false";
    pairingPanel.open = true;
    startButton.hidden = true;
    stopButton.hidden = true;
    permissionsButton.hidden = true;
    renderPairingScanAvailability(null);
    renderPairingAccount("");
    renderPendingRevocation(null);
    showPairingDesktopGuidance(false);
    renderDialSessionPanel();
    return;
  }
  if (!sessionRefreshCoordinator.isCurrent(requestToken)) return;
  const runIfCurrent = (request) =>
    Promise.resolve().then(() => {
      if (!sessionRefreshCoordinator.isCurrent(requestToken)) {
        throw new Error("刷新请求已过期");
      }
      return request();
    });
  const [statusResult, sessionResult] = await Promise.allSettled([
    runIfCurrent(() => nativePlugin.status()),
    runIfCurrent(() => nativePlugin.sessionStatus()),
  ]);
  if (!sessionRefreshCoordinator.isCurrent(requestToken)) return;

  if (statusResult.status === "rejected") {
    lastDeviceStatus = null;
    dialSessionViewState.acceptError(statusResult.reason);
    honorSessionRetryAfter(statusResult.reason);
    renderPairingScanAvailability(null);
    serviceMessage.textContent = errorMessage(
      statusResult.reason,
      "读取设备状态失败。",
    );
    renderDialSessionPanel();
    return;
  }

  try {
    const status = statusResult.value;
    clearSessionRetryDelay();
    lastDeviceStatus = status;
    const pendingRevocation = status.pendingDeviceRevocation;
    renderPendingRevocation(pendingRevocation);
    if (pendingRevocation) {
      if (!dialSessionActionPending) {
        dialSessionViewState.reset();
      }
      statusTitle.textContent = "设备撤销待处理";
      serviceStatus.textContent = "待撤销";
      serviceStatus.dataset.state = "unpaired";
      pairingSummaryStatus.textContent = "待撤销处理";
      pairingSummaryStatus.dataset.paired = "false";
      pairingPanel.open = false;
      startButton.hidden = true;
      stopButton.hidden = true;
      permissionsButton.hidden = true;
      renderPairingScanAvailability(status);
      renderPairingAccount("");
      unpairButton.disabled = true;
      deviceDescription.textContent =
        "本地存储失败，服务器设备撤销仍需处理。请先重试；无法恢复时到电脑后台撤销本设备。";
      renderActiveCall(null);
      renderDialSessionPanel();
      return;
    }
    if (!status.paired) {
      if (!dialSessionActionPending) {
        dialSessionViewState.reset();
      }
    } else {
      applySessionRefreshResult(sessionResult);
    }
    renderPairingScanAvailability(status);
    renderPairingAccount(status.paired ? status.accountName : "");
    unpairButton.disabled = false;
    statusTitle.textContent = status.paired ? "设备已绑定" : "尚未配对";
    serviceStatus.dataset.state = !status.paired
      ? "unpaired"
      : status.serviceRunning
        ? "running"
        : "idle";
    serviceStatus.textContent = !status.paired
      ? "等待绑定"
      : status.serviceRunning
        ? "运行中"
        : "未启动";
    pairingSummaryStatus.textContent = status.paired ? "已绑定" : "未绑定";
    pairingSummaryStatus.dataset.paired = String(status.paired);
    if (!pairingInitialized) {
      pairingPanel.open = !status.paired;
      pairingInitialized = true;
    }
    startButton.hidden = !status.paired || status.serviceRunning;
    stopButton.hidden = !status.paired || !status.serviceRunning;
    permissionsButton.hidden = !status.paired || status.permissionsGranted;
    startButton.disabled = !status.paired || !status.permissionsGranted;
    startButton.textContent = status.permissionsGranted
      ? "启动后台服务"
      : "请先完成权限设置";
    backgroundDialButton.textContent = status.backgroundDialGranted
      ? status.backgroundActivityGranted === false
        ? "开启后台弹出界面权限"
        : "后台拨号权限已开启"
      : "开启后台拨号权限";
    const backgroundReady =
      status.backgroundDialGranted &&
      status.backgroundActivityGranted !== false;
    backgroundDialButton.disabled = backgroundReady;
    startButton.disabled =
      !status.paired ||
      !status.permissionsGranted ||
      !backgroundReady;
    deviceDescription.textContent = status.paired
      ? status.serviceRunning
        ? "外呼服务运行中，可回到电脑端控制拨号。"
        : status.permissionsGranted
          ? status.backgroundDialGranted
            ? status.backgroundActivityGranted === false
              ? "还需开启小米“后台弹出界面”权限，否则电脑下发后手机可能不会自动拨号。"
              : status.callLogGranted
                ? "设备与权限已就绪，启动服务后即可接收电脑端指令。"
                : "基础外呼可用；通话记录权限未授权时，接通结果将标记为未知。"
            : "基础外呼可用；建议开启后台拨号权限，避免回到电脑端后无法拉起拨号。"
          : "设备已绑定，还需要完成电话与通知权限设置。"
      : "请在电脑端生成绑定二维码，再用此手机扫码完成绑定。";
    renderActiveCall(status.activeCall);
    renderDialSessionPanel();
  } catch (error) {
    lastDeviceStatus = null;
    dialSessionViewState.acceptError(error);
    renderPairingScanAvailability(null);
    serviceMessage.textContent = errorMessage(error, "读取设备状态失败。");
    renderDialSessionPanel();
  }
}

function refreshStatus({ force = false } = {}) {
  if (force) {
    clearSessionRetryDelay();
  }
  if (!force && Date.now() < sessionRefreshNotBefore) {
    return Promise.resolve();
  }
  return sessionRefreshCoordinator.schedule({ force });
}

function focusDialSessionOutcome(action) {
  const target =
    action === "pause"
      ? resumeSessionButton
      : pauseSessionButton;
  const focusTarget =
    target instanceof HTMLButtonElement &&
    !target.hidden &&
    !target.disabled
      ? target
      : dialSessionStatus;
  focusTarget?.focus({ preventScroll: true });
}

async function performDialSessionAction(action) {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent =
      "请在安卓 LawLink 外呼 App 内控制外呼会话。";
    return;
  }
  if (dialSessionActionPending) return;
  const button =
    action === "pause" ? pauseSessionButton : resumeSessionButton;
  if (
    !(button instanceof HTMLButtonElement) ||
    button.hidden ||
    button.disabled
  ) {
    return;
  }

  dialSessionActionPending = true;
  sessionRefreshCoordinator.invalidate();
  clearSessionRetryDelay();
  dialSessionViewState.acceptError(null);
  renderDialSessionPanel();
  setBusy(
    button,
    true,
    action === "pause" ? "正在暂停…" : "正在继续…",
  );
  serviceMessage.textContent = "";
  let matched = false;
  try {
    const response =
      action === "pause"
        ? await nativePlugin.pauseSession()
        : await nativePlugin.resumeSession();
    const result = dialSessionViewState.acceptControlResult(
      action,
      response,
    );
    matched = result.matched;
    serviceMessage.textContent = matched
      ? action === "pause"
        ? "已暂停外呼，后续不再下发新号码；当前系统电话不会被自动挂断。"
        : "已继续外呼，恢复下发下一条；当前系统电话不会被自动挂断。"
      : "会话同步异常：操作结果与服务器会话不一致，正在重新同步。";
  } catch (error) {
    dialSessionViewState.acceptError(error);
    honorSessionRetryAfter(error);
    serviceMessage.textContent =
      `${dialSessionActionErrorMessage(error, action)} 操作结果未确认，正在重新同步。`;
  } finally {
    dialSessionActionPending = false;
    setBusy(button, false);
    renderDialSessionPanel();
    if (matched) {
      focusDialSessionOutcome(action);
    }
  }
  sessionRefreshCoordinator.invalidate();
  await refreshStatus({ force: true });
}

function showPairingScanMessage(message) {
  if (pairingScanMessage) {
    pairingScanMessage.textContent = message;
  }
}

function showPairingBlockedMessage(reason) {
  pairMessage.textContent =
    reason === "pending-revocation"
      ? "请先完成服务器设备撤销，再扫码绑定新的设备凭证。"
      : reason === "service-active"
        ? "请先停止后台服务，再扫码更换绑定设备。"
        : reason === "paired"
          ? "本机已经绑定。如需更换，请先解除本机绑定。"
          : reason === "local-state-error"
            ? "设备本地状态异常，暂时不能扫码。"
            : "正在读取设备状态，请稍后重试。";
}

function showPairingError(error) {
  const pairingErrorCode = errorCode(error);
  if (
    pairingErrorCode === "USER_ALREADY_HAS_DEVICE" ||
    pairingErrorCode === "DEVICE_ALREADY_BOUND"
  ) {
    pairMessage.textContent =
      "服务器上仍有设备绑定，请先到电脑端撤销后再配对。";
    pairingDesktopGuidancePinned = true;
    showPairingDesktopGuidance(true);
    return;
  }
  if (
    pairingErrorCode === "PAIRING_LOCAL_STORAGE_FAILED" ||
    pairingErrorCode ===
      "PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING"
  ) {
    pairMessage.textContent =
      "设备未能安全保存到本机，服务器撤销流程待处理。";
    return;
  }
  if (
    pairingErrorCode === "PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED"
  ) {
    pairMessage.textContent =
      "请先处理上方待撤销设备，或在电脑端撤销后再配对。";
    return;
  }
  pairMessage.textContent = errorMessage(error, "设备配对失败。");
}

async function nativePairScannedToken(scannedToken) {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    throw new Error("请在安卓 LawLink 外呼 App 内完成配对。");
  }
  return nativePlugin.pair({
    code: scannedToken,
    deviceName: "",
  });
}

const cancelReasons = new Set([
  "cancel",
  "visibilitychange",
  "pagehide",
  "back",
  "escape",
]);
const focusReturnReasons = new Set(["cancel", "back", "escape"]);

pairingScannerController = new PairingScannerController({
  scanner: barcodeScannerPlugin,
  nativePair: nativePairScannedToken,
  getStatus: () => lastDeviceStatus,
  refreshStatus: () => refreshStatus(),
  callbacks: {
    onBusyChange() {
      renderPairingScanAvailability(lastDeviceStatus);
    },
    onCameraVisible(visible) {
      document.documentElement.classList.toggle(
        "barcode-scanner-active",
        visible,
      );
      document.body.classList.toggle(
        "barcode-scanner-active",
        visible,
      );
      if (pairingScanOverlay) {
        pairingScanOverlay.hidden = !visible;
      }
      if (visible) {
        pairingPanel.open = true;
      }
    },
    onCameraPermissionGuidance(visible) {
      showCameraPermissionGuidance(visible);
    },
    onProgress(phase) {
      showPairingScanMessage(
        phase === "permissions"
          ? "正在检查相机权限…"
          : phase === "starting"
            ? "正在启动相机…"
            : "请将二维码放入取景框，识别成功后将自动绑定。",
      );
    },
    onBlocked(reason) {
      showPairingBlockedMessage(reason);
    },
    onUnavailable() {
      pairMessage.textContent =
        "请在安卓 LawLink 外呼 App 内扫码绑定。";
    },
    onPermissionDenied() {
      showCameraPermissionGuidance(true);
      pairMessage.textContent =
        "相机权限未开启。请进入系统设置允许相机权限后再扫码。";
    },
    onInvalidPayload() {
      showPairingScanMessage(
        "这不是有效的 LawLink 绑定二维码，请继续扫描。",
      );
    },
    onScanError(message) {
      pairMessage.textContent = `扫码失败：${message}`;
    },
    onPairSuccess(result) {
      pairMessage.textContent =
        `${result?.deviceName ?? "外呼手机"}绑定成功。`;
      renderPairingAccount(result?.accountName);
      clearPairingDesktopGuidance();
      pairingInitialized = true;
      pairingPanel.open = false;
    },
    onPairError(error) {
      showPairingError(error);
    },
    onSessionEnd(reason) {
      if (cancelReasons.has(reason)) {
        pairMessage.textContent = "已取消扫码。";
      }
    },
    onFocusReturn(reason) {
      if (!focusReturnReasons.has(reason)) return;
      scanPairingButton?.focus({ preventScroll: true });
    },
  },
});

scanPairingButton?.addEventListener("click", () => {
  void pairingScannerController.start();
});

cancelPairingScanButton?.addEventListener("click", () => {
  void pairingScannerController.cancel("cancel");
});

openCameraSettingsButton?.addEventListener("click", async () => {
  const scanner = barcodeScannerPlugin();
  if (!scanner) {
    pairMessage.textContent = "请在安卓 LawLink 外呼 App 内打开系统设置。";
    return;
  }
  setBusy(openCameraSettingsButton, true, "正在打开设置…");
  try {
    await scanner.openSettings();
    pairMessage.textContent =
      "请在系统设置中允许相机权限，然后返回重新扫码。";
  } catch (error) {
    pairMessage.textContent = errorMessage(
      error,
      "无法打开系统设置，请手动进入应用权限页面。",
    );
  } finally {
    setBusy(openCameraSettingsButton, false);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void updateController.refresh();
  }
  if (
    document.visibilityState === "hidden" &&
    pairingScannerController.isBusy()
  ) {
    void pairingScannerController.cancel("visibilitychange");
  }
});

downloadUpdateButton?.addEventListener("click", () => {
  void updateController.installUpdate();
});

window.addEventListener("pagehide", () => {
  if (pairingScannerController.isBusy()) {
    void pairingScannerController.cancel("pagehide");
  }
});

window.addEventListener("popstate", () => {
  if (pairingScannerController.isBusy()) {
    void pairingScannerController.cancel("back");
  }
});

window.addEventListener("backbutton", () => {
  if (pairingScannerController.isBusy()) {
    void pairingScannerController.cancel("back");
  }
});

window.addEventListener("keydown", (event) => {
  if (
    event.key === "Escape" &&
    pairingScannerController.isBusy()
  ) {
    void pairingScannerController.cancel("escape");
  }
});

retryPendingRevocationButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    retryPendingRevocationMessage.textContent =
      "请在安卓 LawLink 外呼 App 内重试。";
    return;
  }
  setBusy(retryPendingRevocationButton, true, "正在重试…");
  retryPendingRevocationMessage.textContent = "";
  try {
    await nativePlugin.retryPendingRevocation();
    clearPairingDesktopGuidance();
    retryPendingRevocationMessage.textContent =
      "服务器设备撤销已完成，可以重新配对。";
    await refreshStatus();
  } catch {
    retryPendingRevocationMessage.textContent =
      "重试仍未完成，请检查网络后再次尝试。无法恢复时到电脑后台撤销本设备。";
    pairingDesktopGuidancePinned = true;
    showPairingDesktopGuidance(true);
    await refreshStatus();
  } finally {
    setBusy(retryPendingRevocationButton, false);
  }
});

permissionsButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent = "请在安卓 App 内授予权限。";
    return;
  }
  setBusy(permissionsButton, true, "等待授权…");
  serviceMessage.textContent = "";
  try {
    const result = await nativePlugin.requestDialerPermissions();
    serviceMessage.textContent = result?.callLogGranted
      ? "电话、通知和通话记录权限已就绪。"
      : "基础外呼权限已就绪；通话记录权限未授予，结果将标记为未知。";
    await refreshStatus();
  } catch (error) {
    serviceMessage.textContent = errorMessage(
      error,
      "权限未授予，外呼服务不能启动。",
    );
  } finally {
    setBusy(permissionsButton, false);
  }
});

backgroundDialButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent = "请在安卓 App 内设置后台拨号权限。";
    return;
  }
  setBusy(backgroundDialButton, true, "正在打开设置…");
  serviceMessage.textContent = "";
  try {
    await nativePlugin.openBackgroundDialSettings();
    serviceMessage.textContent =
      "请允许“显示在其他应用上层”，小米手机还需在“其他权限”中开启“后台弹出界面”。";
  } catch (error) {
    serviceMessage.textContent = errorMessage(
      error,
      "无法打开后台拨号权限设置。",
    );
  } finally {
    setBusy(backgroundDialButton, false);
  }
});

startButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent = "请在安卓 App 内启动外呼服务。";
    return;
  }
  setBusy(startButton, true, "正在启动…");
  serviceMessage.textContent = "";
  try {
    await nativePlugin.start();
    serviceMessage.textContent = "后台服务已启动，可回到电脑端操作。";
    await refreshStatus();
  } catch (error) {
    serviceMessage.textContent = errorMessage(error, "外呼服务启动失败。");
  } finally {
    setBusy(startButton, false);
  }
});

stopButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent = "当前没有可停止的安卓外呼服务。";
    return;
  }
  setBusy(stopButton, true, "正在停止…");
  serviceMessage.textContent = "";
  try {
    await nativePlugin.stop();
    serviceMessage.textContent = "后台服务已停止，当前系统电话不会被强制挂断。";
    await refreshStatus();
  } catch (error) {
    serviceMessage.textContent = errorMessage(error, "外呼服务停止失败。");
  } finally {
    setBusy(stopButton, false);
  }
});

pauseSessionButton?.addEventListener("click", () => {
  void performDialSessionAction("pause");
});

resumeSessionButton?.addEventListener("click", () => {
  void performDialSessionAction("resume");
});

unpairButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    serviceMessage.textContent = "请在安卓 App 内解除设备绑定。";
    return;
  }
  if (!unpairConfirmationPending) {
    unpairConfirmationPending = true;
    unpairButton.textContent = "再次点击确认解除";
    serviceMessage.textContent = "解除后这台手机必须重新配对。请再次点击确认。";
    unpairConfirmationTimer = window.setTimeout(resetUnpairConfirmation, 5_000);
    return;
  }
  resetUnpairConfirmation();
  setBusy(unpairButton, true, "正在解除…");
  serviceMessage.textContent = "";
  try {
    await nativePlugin.clearPairing();
    serviceMessage.textContent = "设备绑定已解除，可从电脑重新生成绑定二维码。";
    pairingInitialized = true;
    pairingPanel.open = true;
    await refreshStatus();
  } catch (error) {
    if (errorCode(error) === "PENDING_DEVICE_REVOCATION") {
      serviceMessage.textContent =
        "当前销售账号对应的当前设备仍待服务器撤销。请使用上方重试按钮；无法恢复时到电脑后台撤销本设备。";
      pairingDesktopGuidancePinned = true;
      showPairingDesktopGuidance(true);
      await refreshStatus();
    } else {
      serviceMessage.textContent = errorMessage(error, "解除设备绑定失败。");
    }
  } finally {
    setBusy(unpairButton, false);
  }
});

refreshStatus();
updateController.start();
window.setInterval(refreshStatus, 1_500);
window.setInterval(updateCallDuration, 1_000);
window.setInterval(() => {
  void updateController.refresh();
}, 6 * 60 * 60 * 1_000);
window.addEventListener("focus", () => {
  void refreshStatus();
  void updateController.refresh();
});
