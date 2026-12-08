import {
  pairingScanBlockedReason,
  parsePairingPayload,
} from "./pairing-scan.js";

const plugin = () => window.Capacitor?.Plugins?.LawLinkDialer;
const barcodeScannerPlugin = () =>
  window.Capacitor?.Plugins?.BarcodeScanner;
const scanPairingButton = document.querySelector("#scan-pairing-button");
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
let unpairConfirmationPending = false;
let unpairConfirmationTimer = 0;
let pairingInitialized = false;
let lastActiveCall = null;
let pairingDesktopGuidancePinned = false;
let lastDeviceStatus = null;
let pairingScanStarting = false;
let pairingScanActive = false;
let pairingScanClosing = false;
let barcodeScannedListener = null;
let scanErrorListener = null;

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

function cameraPermissionGranted(permission) {
  return permission === "granted" || permission === "limited";
}

function renderPairingScanAvailability(status) {
  if (!scanPairingButton) return;
  const blockedReason = pairingScanBlockedReason(status);
  const scannerAvailable = Boolean(
    plugin() && barcodeScannerPlugin(),
  );
  scanPairingButton.disabled =
    pairingScanStarting ||
    pairingScanActive ||
    Boolean(blockedReason) ||
    !scannerAvailable;
  scanPairingButton.textContent =
    blockedReason === "pending-revocation"
      ? "撤销处理后可扫码"
      : blockedReason === "paired"
        ? "已绑定，需先解除"
        : scannerAvailable
          ? "扫码绑定"
          : "请在安卓 App 内扫码";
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

async function refreshStatus() {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    lastDeviceStatus = null;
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
    renderPendingRevocation(null);
    showPairingDesktopGuidance(false);
    return;
  }
  try {
    const status = await nativePlugin.status();
    lastDeviceStatus = status;
    const pendingRevocation = status.pendingDeviceRevocation;
    renderPendingRevocation(pendingRevocation);
    if (pendingRevocation) {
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
      unpairButton.disabled = true;
      deviceDescription.textContent =
        "本地存储失败，服务器设备撤销仍需处理。请先重试；无法恢复时到电脑后台撤销本设备。";
      renderActiveCall(null);
      return;
    }
    renderPairingScanAvailability(status);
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
  } catch (error) {
    serviceMessage.textContent = errorMessage(error, "读取设备状态失败。");
  }
}

async function stopPairingScan() {
  const scanner = barcodeScannerPlugin();
  const scannedListener = barcodeScannedListener;
  const errorListener = scanErrorListener;
  barcodeScannedListener = null;
  scanErrorListener = null;
  pairingScanActive = false;
  pairingScanClosing = true;

  document.body.classList.remove("barcode-scanner-active");
  if (pairingScanOverlay) {
    pairingScanOverlay.hidden = true;
  }
  renderPairingScanAvailability(lastDeviceStatus);

  for (const listener of [scannedListener, errorListener]) {
    if (!listener) continue;
    try {
      await listener.remove();
    } catch {
      // Camera shutdown must continue even if the WebView listener is gone.
    }
  }
  if (scanner) {
    try {
      await scanner.stopScan();
    } catch {
      // Permission refusal and repeated cleanup can make stopScan a no-op.
    }
  }
}

async function pairScannedToken(scannedToken) {
  const nativePlugin = plugin();
  if (!nativePlugin) {
    pairMessage.textContent = "请在安卓 LawLink 外呼 App 内完成配对。";
    return;
  }

  setBusy(scanPairingButton, true, "正在绑定…");
  pairMessage.textContent = "";
  showCameraPermissionGuidance(false);
  try {
    const result = await nativePlugin.pair({
      code: scannedToken,
      deviceName: "",
    });
    pairMessage.textContent = `${result.deviceName ?? "外呼手机"}绑定成功。`;
    clearPairingDesktopGuidance();
    pairingInitialized = true;
    pairingPanel.open = false;
  } catch (error) {
    const pairingErrorCode = errorCode(error);
    if (
      pairingErrorCode === "USER_ALREADY_HAS_DEVICE" ||
      pairingErrorCode === "DEVICE_ALREADY_BOUND"
    ) {
      pairMessage.textContent =
        "服务器上仍有设备绑定，请先到电脑端撤销后再配对。";
      pairingDesktopGuidancePinned = true;
      showPairingDesktopGuidance(true);
    } else if (
      pairingErrorCode === "PAIRING_LOCAL_STORAGE_FAILED" ||
      pairingErrorCode ===
        "PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING"
    ) {
      pairMessage.textContent =
        "设备未能安全保存到本机，服务器撤销流程待处理。";
    } else if (
      pairingErrorCode === "PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED"
    ) {
      pairMessage.textContent =
        "请先处理上方待撤销设备，或在电脑端撤销后再配对。";
    } else {
      pairMessage.textContent = errorMessage(error, "设备配对失败。");
    }
  } finally {
    setBusy(scanPairingButton, false);
    await refreshStatus();
  }
}

async function handleBarcodesScanned(event) {
  if (!pairingScanActive || pairingScanClosing) return;
  const barcodes = Array.isArray(event?.barcodes)
    ? event.barcodes
    : event?.barcode
      ? [event.barcode]
      : [];
  let scannedToken = null;
  for (const barcode of barcodes) {
    scannedToken = parsePairingPayload(barcode?.rawValue);
    if (scannedToken) break;
  }
  if (!scannedToken) {
    pairingScanMessage.textContent =
      "这不是有效的 LawLink 绑定二维码，请继续扫描。";
    return;
  }

  pairingScanClosing = true;
  await stopPairingScan();
  await pairScannedToken(scannedToken);
}

async function handleScanError(event) {
  if (!pairingScanActive || pairingScanClosing) return;
  pairingScanClosing = true;
  await stopPairingScan();
  pairMessage.textContent =
    typeof event?.message === "string" && event.message
      ? `扫码失败：${event.message}`
      : "扫码失败，请重新打开相机后再试。";
  await refreshStatus();
}

async function startPairingScan() {
  if (pairingScanStarting || pairingScanActive) return;
  const nativePlugin = plugin();
  const scanner = barcodeScannerPlugin();
  if (!nativePlugin || !scanner) {
    pairMessage.textContent = "请在安卓 LawLink 外呼 App 内扫码绑定。";
    return;
  }

  const blockedReason = pairingScanBlockedReason(lastDeviceStatus);
  if (blockedReason === "pending-revocation") {
    pairMessage.textContent =
      "请先完成服务器设备撤销，再扫码绑定新的设备凭证。";
    return;
  }
  if (blockedReason === "paired") {
    pairMessage.textContent =
      "本机已经绑定。如需更换，请先解除本机绑定。";
    return;
  }

  pairingScanStarting = true;
  scanPairingButton.disabled = true;
  scanPairingButton.textContent = "正在检查相机…";
  pairMessage.textContent = "";
  showCameraPermissionGuidance(false);
  try {
    const current = await scanner.checkPermissions();
    let cameraPermission = current?.camera;
    if (!cameraPermissionGranted(cameraPermission)) {
      const requested = await scanner.requestPermissions();
      cameraPermission = requested?.camera;
    }
    if (!cameraPermissionGranted(cameraPermission)) {
      showCameraPermissionGuidance(true);
      pairMessage.textContent =
        "相机权限未开启。请进入系统设置允许相机权限后再扫码。";
      return;
    }

    pairingPanel.open = true;
    pairingScanClosing = false;
    pairingScanActive = true;
    pairingScanMessage.textContent =
      "请将二维码放入取景框，识别成功后将自动绑定。";
    document.body.classList.add("barcode-scanner-active");
    if (pairingScanOverlay) {
      pairingScanOverlay.hidden = false;
    }

    barcodeScannedListener = await scanner.addListener(
      "barcodesScanned",
      handleBarcodesScanned,
    );
    scanErrorListener = await scanner.addListener(
      "scanError",
      handleScanError,
    );
    await scanner.startScan();
  } catch (error) {
    pairingScanClosing = true;
    await stopPairingScan();
    pairMessage.textContent = errorMessage(
      error,
      "无法启动扫码相机，请检查相机权限后重试。",
    );
  } finally {
    pairingScanStarting = false;
    if (!pairingScanActive) {
      renderPairingScanAvailability(lastDeviceStatus);
    }
  }
}

scanPairingButton?.addEventListener("click", startPairingScan);

cancelPairingScanButton?.addEventListener("click", async () => {
  if (!pairingScanActive) return;
  pairingScanClosing = true;
  await stopPairingScan();
  pairMessage.textContent = "已取消扫码。";
  await refreshStatus();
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
  if (document.visibilityState !== "hidden" || !pairingScanActive) {
    return;
  }
  pairingScanClosing = true;
  void stopPairingScan();
});

window.addEventListener("pagehide", () => {
  if (!pairingScanActive) return;
  pairingScanClosing = true;
  void stopPairingScan();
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
  setBusy(stopButton, true, "正在暂停…");
  serviceMessage.textContent = "";
  try {
    await nativePlugin.stop();
    serviceMessage.textContent = "后台服务已停止，当前系统电话不会被强制挂断。";
    await refreshStatus();
  } catch (error) {
    serviceMessage.textContent = errorMessage(error, "外呼服务暂停失败。");
  } finally {
    setBusy(stopButton, false);
  }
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
window.setInterval(refreshStatus, 1_500);
window.setInterval(updateCallDuration, 1_000);
window.addEventListener("focus", refreshStatus);
