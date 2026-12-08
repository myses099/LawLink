const plugin = () => window.Capacitor?.Plugins?.LawLinkDialer;
const pairButton = document.querySelector("#pair-button");
const pairInput = document.querySelector("#pairing-code");
const serverInput = document.querySelector("#server-url");
const pairMessage = document.querySelector("#pair-message");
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
const pendingRevocationDeviceId = document.querySelector(
  "#pending-revocation-device-id",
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
const defaultServerUrl = "https://lawlink.hlhlawyer.cn";
let unpairConfirmationPending = false;
let unpairConfirmationTimer = 0;
let pairingInitialized = false;
let lastActiveCall = null;
let currentPendingRevocation = null;
let pairingDesktopGuidancePinned = false;

if (serverInput && !serverInput.value) {
  serverInput.value = defaultServerUrl;
}

function resetUnpairConfirmation() {
  window.clearTimeout(unpairConfirmationTimer);
  unpairConfirmationPending = false;
  if (unpairButton) {
    unpairButton.textContent = "解除本机绑定";
  }
}

function normalizeCode(value) {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

function normalizeServerUrl(value) {
  return value.trim().replace(/\/+$/, "");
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

function renderPendingRevocation(pending) {
  currentPendingRevocation = pending ?? null;
  if (!pendingRevocationCard) return;
  pendingRevocationCard.hidden = !pending;
  if (!pending) {
    retryPendingRevocationMessage.textContent = "";
    showPairingDesktopGuidance(pairingDesktopGuidancePinned);
    return;
  }
  pairingDesktopGuidancePinned = true;
  showPairingDesktopGuidance(true);
  pendingRevocationDeviceId.textContent =
    pending.deviceId || "设备编号不可用";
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
    renderPendingRevocation(null);
    showPairingDesktopGuidance(false);
    return;
  }
  try {
    const status = await nativePlugin.status();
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
      pairButton.disabled = true;
      unpairButton.disabled = true;
      deviceDescription.textContent =
        "本地存储失败，服务器设备撤销仍需处理。请先重试；无法恢复时到电脑后台撤销本设备。";
      renderActiveCall(null);
      return;
    }
    pairButton.disabled = false;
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
      ? "启动外呼服务"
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
      : "请在电脑端生成一次性配对码，再回到此手机完成绑定。";
    if (status.serverUrl && !serverInput.value) {
      serverInput.value = status.serverUrl;
    }
    renderActiveCall(status.activeCall);
  } catch (error) {
    serviceMessage.textContent = errorMessage(error, "读取设备状态失败。");
  }
}

pairInput?.addEventListener("input", () => {
  pairInput.value = normalizeCode(pairInput.value);
});

pairButton?.addEventListener("click", async () => {
  const nativePlugin = plugin();
  const code = normalizeCode(pairInput?.value ?? "");
  const serverUrl = normalizeServerUrl(serverInput?.value ?? "");
  let parsedServerUrl = null;
  try {
    parsedServerUrl = new URL(serverUrl);
  } catch {
    parsedServerUrl = null;
  }
  if (parsedServerUrl?.protocol !== "https:") {
    pairMessage.textContent = "请输入有效的 HTTPS 服务器地址。";
    serverInput?.focus();
    return;
  }
  if (!/^[A-Z0-9]{12}$/.test(code)) {
    pairMessage.textContent = "请输入电脑端生成的 12 位配对码。";
    pairInput?.focus();
    return;
  }
  if (!nativePlugin) {
    pairMessage.textContent = "请在安卓 LawLink 外呼 App 内完成配对。";
    return;
  }

  setBusy(pairButton, true, "正在绑定…");
  pairMessage.textContent = "";
  try {
    const result = await nativePlugin.pair({
      serverUrl,
      code,
      deviceName: "",
    });
    pairMessage.textContent = `${result.deviceName ?? "外呼手机"}绑定成功。`;
    clearPairingDesktopGuidance();
    pairInput.value = "";
    pairingInitialized = true;
    pairingPanel.open = false;
    await refreshStatus();
  } catch (error) {
    const code = errorCode(error);
    if (code === "USER_ALREADY_HAS_DEVICE" || code === "DEVICE_ALREADY_BOUND") {
      pairMessage.textContent =
        "服务器上仍有设备绑定，请先到电脑端撤销后再配对。";
      pairingDesktopGuidancePinned = true;
      showPairingDesktopGuidance(true);
    } else if (
      code === "PAIRING_LOCAL_STORAGE_FAILED" ||
      code === "PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING"
    ) {
      pairMessage.textContent =
        "设备未能安全保存到本机，服务器撤销流程待处理。";
      await refreshStatus();
    } else if (code === "PAIRING_BLOCKED_UNTIL_SERVICE_STOPPED") {
      pairMessage.textContent =
        "请先处理上方待撤销设备，或在电脑端撤销后再配对。";
      await refreshStatus();
    } else {
      pairMessage.textContent = errorMessage(error, "设备配对失败。");
    }
  } finally {
    setBusy(pairButton, false);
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
    serviceMessage.textContent = "外呼服务已启动，可回到电脑端操作。";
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
    serviceMessage.textContent = "外呼服务已暂停，当前系统电话不会被强制挂断。";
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
    serviceMessage.textContent = "设备绑定已解除，可重新生成配对码。";
    pairingInitialized = true;
    pairingPanel.open = true;
    await refreshStatus();
  } catch (error) {
    if (errorCode(error) === "PENDING_DEVICE_REVOCATION") {
      const deviceId =
        error?.data?.deviceId ||
        currentPendingRevocation?.deviceId ||
        "当前设备";
      serviceMessage.textContent =
        `服务器设备撤销仍待处理（${deviceId}）。请使用上方重试按钮；无法恢复时到电脑后台撤销本设备。`;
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
