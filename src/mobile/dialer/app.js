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
let unpairConfirmationPending = false;
let unpairConfirmationTimer = 0;
let pairingInitialized = false;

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
    return;
  }
  try {
    const status = await nativePlugin.status();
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
      ? "后台拨号权限已开启"
      : "开启后台拨号权限";
    backgroundDialButton.disabled = status.backgroundDialGranted;
    deviceDescription.textContent = status.paired
      ? status.serviceRunning
        ? "外呼服务运行中，可回到电脑端控制拨号。"
        : status.permissionsGranted
          ? status.backgroundDialGranted
            ? status.callLogGranted
              ? "设备与权限已就绪，启动服务后即可接收电脑端指令。"
              : "基础外呼可用；通话记录权限未授权时，接通结果将标记为未知。"
            : "基础外呼可用；建议开启后台拨号权限，避免回到电脑端后无法拉起拨号。"
          : "设备已绑定，还需要完成电话与通知权限设置。"
      : "请在电脑端生成一次性配对码，再回到此手机完成绑定。";
    if (status.serverUrl && !serverInput.value) {
      serverInput.value = status.serverUrl;
    }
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
    pairInput.value = "";
    pairingInitialized = true;
    pairingPanel.open = false;
    await refreshStatus();
  } catch (error) {
    pairMessage.textContent = errorMessage(error, "设备配对失败。");
  } finally {
    setBusy(pairButton, false);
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
      "请在系统设置中允许“显示在其他应用上层”，返回后状态会自动刷新。";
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
    serviceMessage.textContent = errorMessage(error, "解除设备绑定失败。");
  } finally {
    setBusy(unpairButton, false);
  }
});

refreshStatus();
window.addEventListener("focus", refreshStatus);
