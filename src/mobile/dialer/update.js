export const DIALER_UPDATE_MANIFEST_URL =
  "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.json";
export const DIALER_UPDATE_APK_URL =
  "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk";
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_RELEASE_NOTES_LENGTH = 4_000;
export const MAX_VERSION_NAME_LENGTH = 64;
export const UPDATE_CHECK_TIMEOUT_MILLIS = 8_000;

const MANIFEST_ORIGIN = new URL(DIALER_UPDATE_MANIFEST_URL).origin;
const REQUIRED_FIELDS = [
  "versionCode",
  "versionName",
  "apkUrl",
  "sha256",
  "minSupportedVersionCode",
  "publishedAt",
  "releaseNotes",
];
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export class DialerUpdateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DialerUpdateError";
    this.code = code;
  }
}

function invalid(code, message) {
  throw new DialerUpdateError(code, message);
}

function positiveInteger(value, code) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    invalid(code, "版本号必须是正整数");
  }
  return value;
}

function boundedText(value, code, maxLength) {
  if (typeof value !== "string") {
    invalid(code, "字段必须是字符串");
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    invalid(code, "字段长度不合法");
  }
  return normalized;
}

function validateApkUrl(value) {
  if (typeof value !== "string") {
    invalid("INVALID_APK_URL", "APK 地址必须是 HTTPS 字符串");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid("INVALID_APK_URL", "APK 地址格式错误");
  }
  if (
    url.protocol !== "https:" ||
    url.origin !== MANIFEST_ORIGIN ||
    url.username ||
    url.password ||
    url.href !== DIALER_UPDATE_APK_URL
  ) {
    invalid("INVALID_APK_URL", "APK 地址不是批准的正式站地址");
  }
  return url.href;
}

function validatePublishedAt(value) {
  if (
    typeof value !== "string" ||
    !ISO_TIMESTAMP_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    invalid("INVALID_PUBLISHED_AT", "发布时间必须是带时区的 ISO 时间");
  }
  return value;
}

export function validateDialerUpdateManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    invalid("INVALID_MANIFEST", "更新清单必须是对象");
  }
  for (const field of REQUIRED_FIELDS) {
    if (!(field in raw)) {
      invalid("INVALID_MANIFEST", "更新清单缺少必需字段");
    }
  }

  const versionCode = positiveInteger(
    raw.versionCode,
    "INVALID_VERSION_CODE",
  );
  const versionName = boundedText(
    raw.versionName,
    "INVALID_VERSION_NAME",
    MAX_VERSION_NAME_LENGTH,
  );
  const apkUrl = validateApkUrl(raw.apkUrl);
  if (
    typeof raw.sha256 !== "string" ||
    !SHA256_PATTERN.test(raw.sha256)
  ) {
    invalid(
      "INVALID_SHA256",
      "SHA256 必须是 64 位小写十六进制字符串",
    );
  }
  const minSupportedVersionCode = positiveInteger(
    raw.minSupportedVersionCode,
    "INVALID_MIN_SUPPORTED_VERSION_CODE",
  );
  if (minSupportedVersionCode > versionCode) {
    invalid(
      "INVALID_MIN_SUPPORTED_VERSION_CODE",
      "最小兼容版本不能高于发布版本",
    );
  }
  const publishedAt = validatePublishedAt(raw.publishedAt);
  const releaseNotes = boundedText(
    raw.releaseNotes,
    "INVALID_RELEASE_NOTES",
    MAX_RELEASE_NOTES_LENGTH,
  );

  return Object.freeze({
    versionCode,
    versionName,
    apkUrl,
    sha256: raw.sha256,
    minSupportedVersionCode,
    publishedAt,
    releaseNotes,
  });
}

function normalizeCurrentVersion(raw) {
  if (!raw || typeof raw !== "object") {
    invalid(
      "CURRENT_VERSION_UNAVAILABLE",
      "当前 App 版本格式错误",
    );
  }
  return Object.freeze({
    versionCode: positiveInteger(
      raw.versionCode,
      "CURRENT_VERSION_UNAVAILABLE",
    ),
    versionName: boundedText(
      raw.versionName,
      "CURRENT_VERSION_UNAVAILABLE",
      MAX_VERSION_NAME_LENGTH,
    ),
  });
}

function unavailable(code, message, currentVersion = null) {
  return {
    status: "unavailable",
    currentVersion,
    manifest: null,
    diagnostic: Object.freeze({ code, message }),
  };
}

async function readManifestResponse(response) {
  if (!response || response.ok !== true) {
    invalid(
      "UPDATE_MANIFEST_UNAVAILABLE",
      "更新清单暂不可用",
    );
  }
  const contentLength = Number.parseInt(
    response.headers?.get?.("content-length") || "",
    10,
  );
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_MANIFEST_BYTES
  ) {
    invalid("UPDATE_MANIFEST_TOO_LARGE", "更新清单过大");
  }
  if (typeof response.text !== "function") {
    invalid("UPDATE_MANIFEST_INVALID", "更新清单响应无效");
  }
  const text = await response.text();
  if (
    typeof text !== "string" ||
    new TextEncoder().encode(text).byteLength > MAX_MANIFEST_BYTES
  ) {
    invalid("UPDATE_MANIFEST_TOO_LARGE", "更新清单过大");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    invalid("UPDATE_MANIFEST_INVALID", "更新清单不是有效 JSON");
  }
  return validateDialerUpdateManifest(parsed);
}

async function fetchUpdateManifest({
  fetchImpl,
  timeoutMillis,
}) {
  const controller =
    typeof AbortController === "function"
      ? new AbortController()
      : null;
  const timeout = globalThis.setTimeout(() => {
    controller?.abort();
  }, timeoutMillis);
  try {
    const response = await fetchImpl(DIALER_UPDATE_MANIFEST_URL, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller?.signal,
    });
    return await readManifestResponse(response);
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

export async function checkForDialerUpdate({
  fetchImpl = globalThis.fetch,
  readCurrentVersion,
  timeoutMillis = UPDATE_CHECK_TIMEOUT_MILLIS,
} = {}) {
  if (typeof readCurrentVersion !== "function") {
    return unavailable(
      "CURRENT_VERSION_UNAVAILABLE",
      "无法读取当前 App 版本，本次不检查更新。",
    );
  }

  let currentVersion;
  try {
    currentVersion = normalizeCurrentVersion(
      await readCurrentVersion(),
    );
  } catch {
    return unavailable(
      "CURRENT_VERSION_UNAVAILABLE",
      "无法读取当前 App 版本，本次不检查更新。",
    );
  }

  if (typeof fetchImpl !== "function") {
    return unavailable(
      "UPDATE_CHECK_FAILED",
      "暂时无法检查 App 更新，稍后会自动重试。",
      currentVersion,
    );
  }

  let manifest;
  try {
    manifest = await fetchUpdateManifest({
      fetchImpl,
      timeoutMillis,
    });
  } catch (error) {
    const code =
      error instanceof DialerUpdateError &&
      error.code.startsWith("UPDATE_")
        ? error.code
        : "UPDATE_CHECK_FAILED";
    const message =
      code === "UPDATE_CHECK_FAILED"
        ? "暂时无法检查 App 更新，稍后会自动重试。"
        : "更新清单缺失或格式错误，本次不更新 App。";
    return unavailable(code, message, currentVersion);
  }

  if (manifest.versionCode <= currentVersion.versionCode) {
    return {
      status: "current",
      currentVersion,
      manifest: null,
      diagnostic: null,
    };
  }
  return {
    status: "update",
    currentVersion,
    manifest,
    diagnostic: null,
  };
}

function diagnosticText(diagnostic) {
  return `更新检查暂不可用（${diagnostic.code}）：${diagnostic.message}`;
}

function progressText(progress) {
  const percent = Number(progress?.percent);
  if (
    progress?.phase === "DOWNLOADING" &&
    Number.isFinite(percent)
  ) {
    return `正在下载更新 ${Math.max(0, Math.min(100, Math.round(percent)))}%…`;
  }
  if (progress?.phase === "VERIFYING") {
    return "下载完成，正在校验更新包…";
  }
  if (progress?.phase === "OPENING_INSTALLER") {
    return "校验通过，正在打开系统安装器…";
  }
  return "正在准备更新…";
}

export function createDialerUpdateController({
  elements,
  check,
  installUpdate,
  schedule = (callback) => globalThis.setTimeout(callback, 0),
}) {
  if (
    !elements?.card ||
    !elements?.version ||
    !elements?.notes ||
    !elements?.button ||
    !elements?.message ||
    !elements?.diagnostic
  ) {
    throw new Error("更新提示卡元素不完整");
  }
  if (typeof check !== "function") {
    throw new Error("缺少更新检查函数");
  }
  if (typeof installUpdate !== "function") {
    throw new Error("缺少更新安装函数");
  }

  let started = false;
  let latestManifest = null;
  let busy = false;
  let refreshInFlight = null;

  function applyResult(result) {
    latestManifest = result?.manifest || null;
    elements.message.textContent = "";
    elements.button.textContent = "下载并更新";
    elements.button.disabled = false;

    if (result?.status === "update" && latestManifest) {
      elements.card.hidden = false;
      elements.diagnostic.hidden = true;
      elements.diagnostic.textContent = "";
      elements.version.textContent =
        `新版本 ${latestManifest.versionName}` +
        `（versionCode ${latestManifest.versionCode}）`;
      elements.notes.textContent = latestManifest.releaseNotes;
      return;
    }

    elements.card.hidden = true;
    elements.version.textContent = "";
    elements.notes.textContent = "";
    if (result?.diagnostic) {
      elements.diagnostic.hidden = false;
      elements.diagnostic.textContent = diagnosticText(
        result.diagnostic,
      );
    } else {
      elements.diagnostic.hidden = true;
      elements.diagnostic.textContent = "";
    }
  }

  async function refresh() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = Promise.resolve()
      .then(check)
      .catch(() =>
        unavailable(
          "UPDATE_CHECK_FAILED",
          "暂时无法检查 App 更新，稍后会自动重试。",
        ),
      )
      .then(applyResult)
      .finally(() => {
        refreshInFlight = null;
      });
    return refreshInFlight;
  }

  async function install() {
    if (!latestManifest || busy) return false;
    busy = true;
    elements.button.disabled = true;
    elements.button.textContent = "正在下载并校验…";
    elements.message.textContent = "正在下载并校验更新包…";
    try {
      const result = await installUpdate(
        latestManifest,
        (progress) => {
          elements.message.textContent = progressText(progress);
        },
      );
      if (result?.openedSettings) {
        elements.message.textContent =
          "请先在系统设置中允许安装未知应用，返回后点击“设置后重试”。";
        elements.button.textContent = "设置后重试";
      } else {
        elements.message.textContent =
          "已打开系统安装器，请手动确认安装。";
        elements.button.textContent = "重新打开安装器";
      }
      return true;
    } catch {
      elements.message.textContent =
        "下载或校验失败，当前版本未改变，请稍后重试。";
      elements.button.textContent = "重新下载并更新";
      return false;
    } finally {
      busy = false;
      elements.button.disabled = false;
    }
  }

  function start() {
    if (started) return;
    started = true;
    schedule(() => {
      void refresh();
    });
  }

  return {
    start,
    refresh,
    installUpdate: install,
    get latestManifest() {
      return latestManifest;
    },
    get busy() {
      return busy;
    },
  };
}
