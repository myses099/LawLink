const plugin = () => window.Capacitor?.Plugins?.LawLinkDialer;
const pairButton = document.querySelector("#pair-button");
const pairInput = document.querySelector("#pairing-code");
const serverInput = document.querySelector("#server-url");
const pairMessage = document.querySelector("#pair-message");
const serviceMessage = document.querySelector("#service-message");
const statusTitle = document.querySelector("#status-title");
const serviceStatus = document.querySelector("#service-status");
const deviceDescription = document.querySelector("#device-description");
const permissionsButton = document.querySelector("#permissions-button");
const startButton = document.querySelector("#start-button");
const stopButton = document.querySelector("#stop-button");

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
    serviceStatus.textContent = "浏览器预览";
    return;
  }
  try {
    const status = await nativePlugin.status();
    statusTitle.textContent = status.paired ? "设备已绑定" : "尚未配对";
    serviceStatus.textContent = status.serviceRunning
      ? "外呼服务运行中"
      : "服务未启动";
    deviceDescription.textContent = status.paired
      ? status.permissionsGranted
        ? status.callLogGranted
          ? `设备编号 ${status.deviceId}，电话和通话记录权限已就绪。`
          : `设备编号 ${status.deviceId}，基础外呼可用；精确结果需管理员授权通话记录权限。`
        : "设备已绑定，但仍需授予电话和通知权限。"
      : "请在电脑端生成一次性配对码，再回到此手机完成绑定。";
    if (status.serverUrl && !serverInput.value) {
      serverInput.value = status.serverUrl;
    }
  } catch (error) {
    serviceMessage.textContent = errorMessage(
      error,
      "读取设备状态失败。",
    );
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
    const result =
      await nativePlugin.requestDialerPermissions();
    serviceMessage.textContent = result?.callLogGranted
      ? "电话、通知和通话记录权限已就绪。"
      : "基础外呼权限已就绪；通话记录权限未授予，结果将使用通话状态估算。";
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
    serviceMessage.textContent = errorMessage(
      error,
      "外呼服务启动失败。",
    );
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
    serviceMessage.textContent = errorMessage(
      error,
      "外呼服务暂停失败。",
    );
  } finally {
    setBusy(stopButton, false);
  }
});

refreshStatus();
window.addEventListener("focus", refreshStatus);
