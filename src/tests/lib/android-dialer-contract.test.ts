// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  pairingScanBlockedReason,
  parsePairingPayload,
} from "../../mobile/dialer/pairing-scan.js";
import {
  createDialSessionViewState,
  createMergedRefreshCoordinator,
  dialSessionActionErrorMessage,
  normalizeDialSessionError,
  renderDialSessionControls,
  sessionRefreshRetryDelay,
} from "../../mobile/dialer/session-controls.js";

const root = process.cwd();

function read(relativePath: string) {
  return readFileSync(path.join(root, relativePath), "utf8");
}

function sleep(milliseconds: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function waitUntil(
  condition: () => boolean,
  timeoutMillis = 500,
) {
  const deadline = Date.now() + timeoutMillis;
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error("等待异步条件超时");
    }
    await sleep(5);
  }
}

describe("Android 外呼终端工程契约", () => {
  it("使用 Capacitor 7、固定应用标识和独立手机端资源目录", () => {
    const packageJson = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    for (const name of ["@capacitor/core", "@capacitor/android"]) {
      expect(packageJson.dependencies?.[name]).toMatch(
        /^\^?7\.\d+\.\d+$/,
      );
    }
    expect(packageJson.devDependencies?.["@capacitor/cli"]).toMatch(
      /^\^?7\.\d+\.\d+$/,
    );

    const config = read("capacitor.config.ts");
    expect(config).toContain(
      'appId: "cn.hlhlawyer.lawlink.dialer"',
    );
    expect(config).toContain('appName: "LawLink 外呼"');
    expect(config).toContain('webDir: "src/mobile/dialer"');
    expect(existsSync(path.join(root, "src/mobile/dialer/index.html"))).toBe(
      true,
    );
  });

  it("生成可构建的 Android 应用并写入固定 applicationId", () => {
    for (const relativePath of [
      "android/settings.gradle",
      "android/build.gradle",
      "android/variables.gradle",
      "android/app/build.gradle",
      "android/app/src/main/AndroidManifest.xml",
      "android/gradlew.bat",
    ]) {
      expect(
        existsSync(path.join(root, relativePath)),
        relativePath,
      ).toBe(true);
    }
    const appGradle = read("android/app/build.gradle");
    expect(appGradle).toContain(
      'applicationId "cn.hlhlawyer.lawlink.dialer"',
    );
    expect(appGradle).toContain("LAWLINK_BASE_URL");
    expect(read("android/gradle.properties")).toContain(
      "android.overridePathCheck=true",
    );
  });

  it("只申请受控外呼必需权限，不申请通讯录或短信权限", () => {
    const manifest = read(
      "android/app/src/main/AndroidManifest.xml",
    );
    const declaredPermissions = [
      ...manifest.matchAll(
        /<uses-permission\s+android:name="([^"]+)"\s*\/>/g,
      ),
    ]
      .map((match) => match[1])
      .sort();
    expect(declaredPermissions).toEqual([
      "android.permission.CAMERA",
      "android.permission.CALL_PHONE",
      "android.permission.READ_PHONE_STATE",
      "android.permission.READ_CALL_LOG",
      "android.permission.REQUEST_INSTALL_PACKAGES",
      "android.permission.POST_NOTIFICATIONS",
      "android.permission.USE_FULL_SCREEN_INTENT",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
      "android.permission.INTERNET",
    ].sort());
    expect(manifest).not.toContain("FOREGROUND_SERVICE_PHONE_CALL");
  });

  it("部署文档涵盖内部分发、签名、权限及 Android SDK 前置条件", () => {
    const doc = read("docs/deploy/ANDROID-DIALER.md");
    for (const requiredText of [
      "cn.hlhlawyer.lawlink.dialer",
      "CALL_PHONE",
      "READ_CALL_LOG",
      "SYSTEM_ALERT_WINDOW",
      "Android SDK",
      "JDK 21",
      "签名",
      "内部分发",
      "默认 SIM",
      "specialUse",
      "MDM",
      "READ_CALL_LOG",
      "LAWLINK_ANDROID_BUILD_ROOT",
    ]) {
      expect(doc).toContain(requiredText);
    }
  });

  it("注册受控 Kotlin 插件、通话前台服务和纯单元测试", () => {
    for (const relativePath of [
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallLogMatcher.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallMonitorPolicy.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallTiming.kt",
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialErrorPolicy.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallLogMatcherTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallMonitorPolicyTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/CallTimingTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerApiTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerBindingRecoveryTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerSecureStoreTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialErrorPolicyTest.kt",
      "android/app/src/test/java/cn/hlhlawyer/lawlink/dialer/DialerRuntimeStateTest.kt",
    ]) {
      expect(
        existsSync(path.join(root, relativePath)),
        relativePath,
      ).toBe(true);
    }
    const mainActivity = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/MainActivity.kt",
    );
    expect(mainActivity).toContain(
      "registerPlugin(DialerPlugin::class.java)",
    );
    expect(
      mainActivity.indexOf(
        "registerPlugin(DialerPlugin::class.java)",
      ),
    ).toBeLessThan(
      mainActivity.indexOf("super.onCreate(savedInstanceState)"),
    );
    const service = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutboundDialService.kt",
    );
    const outgoingCallActivity = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/OutgoingCallActivity.kt",
    );
    const callSetupPolicy = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/CallSetupPolicy.kt",
    );
    expect(service).toContain('event = "DIALING"');
    expect(service).toContain('event = "CALL_ENDED"');
    expect(service).not.toContain(
      '"${CallLog.Calls.NUMBER} = ?"',
    );
    expect(service).toContain("CallLogMatcher.match(");
    expect(service).toContain("DialerRuntimeState.begin(command)");
    expect(service).toContain("DialerRuntimeState.completed(");
    expect(service).toContain(
      "CallMonitorPolicy.isIdempotentProgressConflict",
    );
    expect(
      service.indexOf(
        "api.acknowledge(credentials, command.id)",
      ),
    ).toBeLessThan(
      service.indexOf(
        "if (!CHINA_MOBILE_PATTERN.matches(normalizedPhone))",
      ),
    );
    const api = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt",
    );
    expect(api).toContain("instanceFollowRedirects = false");
    expect(api).toContain("uri.rawUserInfo != null");
    expect(api).toContain("uri.rawQuery != null");
    expect(api).toContain("uri.rawFragment != null");
    expect(api).toContain("activeCommandId");
    expect(api).toContain("fun revoke(");
    expect(api).toContain("/api/dialer/device/revoke");
    expect(api).toContain("fun sessionStatus(");
    expect(api).toContain("fun pauseSession(");
    expect(api).toContain("fun resumeSession(");
    expect(api).toContain("/api/dialer/session/status");
    expect(api).toContain("/api/dialer/session/control");
    expect(api).toContain("deviceOnline");
    expect(service).toContain("activeCommandId.set(command.id)");
    const plugin = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt",
    );
    expect(plugin).toContain("openBackgroundDialSettings");
    expect(plugin).toContain("Settings.canDrawOverlays(context)");
    expect(plugin).toContain('"activeCall"');
    expect(plugin).toContain("fun sessionStatus(call: PluginCall)");
    expect(plugin).toContain("fun pauseSession(call: PluginCall)");
    expect(plugin).toContain("fun resumeSession(call: PluginCall)");
    expect(plugin).toContain("sessionStatus(credentials)");
    expect(plugin).toContain("pauseSession(credentials)");
    expect(plugin).toContain("resumeSession(credentials)");
    expect(plugin).toContain(
      "OutgoingCallNotifications.preflight(context)",
    );
    expect(plugin).toContain("notificationFailure.errorCode");
    expect(plugin).toContain("dialSessionStatusData(");
    expect(plugin).toContain("deviceOnline");
    for (const forbiddenInput of [
      'call.getString("userId")',
      'call.getString("sessionId")',
      'call.getString("deviceId")',
    ]) {
      expect(plugin).not.toContain(forbiddenInput);
    }
    const clearPairingStart = plugin.indexOf("fun clearPairing");
    const permissionsStart = plugin.indexOf(
      "private fun allRequiredPermissionsGranted",
    );
    expect(clearPairingStart).toBeGreaterThan(-1);
    expect(permissionsStart).toBeGreaterThan(clearPairingStart);
    const clearPairingBody = plugin.slice(
      clearPairingStart,
      permissionsStart,
    );
    expect(clearPairingBody).toContain("revokeThenClearPairing(");
    expect(clearPairingBody).not.toContain(
      "DialerSecureStore(context).clear()",
    );
    const secureStore = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerSecureStore.kt",
    );
    expect(secureStore).toContain("override fun reset()");
    expect(secureStore).toContain("clearIfTokenMatches");
    expect(service).toContain("clearIfTokenMatches");
    expect(service).toContain("AUTH_CONFIGURATION_ERROR");
    expect(service).toContain("DEVICE_REVOKE_PENDING");
    expect(plugin).toContain("PAIRING_LOCAL_STORAGE_FAILED");
    expect(plugin).toContain(
      "PAIRING_LOCAL_STORAGE_FAILED_REVOKE_PENDING",
    );
    expect(plugin).toContain("fun retryPendingRevocation");
    expect(plugin).toContain("PENDING_DEVICE_REVOCATION");
    expect(plugin).toContain("BuildConfig.LAWLINK_BASE_URL");
    expect(plugin).not.toContain('call.getString("serverUrl")');
    expect(plugin).toContain("formatDialerDeviceName(");
    expect(plugin).toContain("Build.VERSION.RELEASE");
    expect(plugin).toContain("result.accountName");
    expect(plugin).toContain("credentials?.accountName");
    expect(service).toContain(
      "getDefaultOutgoingPhoneAccount(\"tel\")",
    );
    expect(outgoingCallActivity).toContain(
      "TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE",
    );
    expect(service).toContain("CallStartPolicy.evaluateInitial(");
    expect(service).toContain("stopAfterCallSetupFailure()");
    expect(service).toContain("awaitDispatchConfirmation(");
    expect(service).toContain("dispatchMarkerStore.load()");
    expect(service).toContain("invalidateIfUncommitted(");
    expect(service).toContain("abortBeforeAction(");
    expect(outgoingCallActivity).toContain(
      "CallLaunchExceptionPolicy.classify(error)",
    );
    expect(outgoingCallActivity).toContain("tryCommitDispatch(");
    expect(outgoingCallActivity).toContain("tryBeginActionCall(");
    expect(callSetupPolicy).toContain("NO_DIALER_HANDLER");
    expect(callSetupPolicy).toContain(
      "CALL_PERMISSION_REQUIRED",
    );
    expect(callSetupPolicy).toContain("CALL_STATE_UNAVAILABLE");
    expect(callSetupPolicy).toContain("CALL_DISPATCH_UNCERTAIN");
    expect(service).toContain("resolveDispatchedIdleTimeout(");
    expect(service).toContain("CallStartPolicy.evaluateHangupWait(");
    expect(plugin).toContain(
      "CallDispatchMarkerStore(context).clear()",
    );
    const mobileApp = read("src/mobile/dialer/app.js");
    expect(mobileApp).toContain(
      "clearPairing",
    );
    expect(mobileApp).toContain('"#live-call-panel"');
    expect(mobileApp).toContain("backgroundActivityGranted");
    expect(mobileApp).not.toContain("window.confirm");
    expect(mobileApp).toContain("status.pendingDeviceRevocation");
    expect(mobileApp).toContain("retryPendingRevocation");
    expect(mobileApp).toContain("pendingRevocationCard");
    expect(mobileApp).toContain("sessionStatus()");
    expect(mobileApp).toContain("pauseSession()");
    expect(mobileApp).toContain("resumeSession()");
    expect(mobileApp).toContain("deviceOnline");
    expect(mobileApp).toContain("acceptStatus(");
    expect(mobileApp).toContain("acceptControlResult(");
    expect(mobileApp).toContain("Promise.allSettled(");
    expect(mobileApp).toContain("createMergedRefreshCoordinator(");
    expect(mobileApp).toContain(
      "if (!sessionRefreshCoordinator.isCurrent(requestToken))",
    );
    expect(mobileApp).toContain(
      "操作结果未确认，正在重新同步",
    );
    expect(mobileApp).not.toContain("服务器状态未改变");
    expect(mobileApp).toContain("focusDialSessionOutcome(");
    expect(mobileApp).toContain("aria-busy");
    expect(mobileApp).toContain("window.setInterval(refreshStatus, 1_500)");
    expect(mobileApp).toContain("USER_ALREADY_HAS_DEVICE");
    expect(mobileApp).toContain("DEVICE_ALREADY_BOUND");
    expect(mobileApp).not.toContain("pendingDeviceRevocation.token");
    expect(mobileApp).not.toContain("serverInput");
    expect(mobileApp).not.toContain("serverUrl");
    expect(mobileApp).not.toContain("normalizeServerUrl");
    expect(mobileApp).not.toContain("pendingRevocation.serverUrl");
    expect(mobileApp).not.toContain("pendingRevocation.deviceId");
    const mobileIndex = read("src/mobile/dialer/index.html");
    for (const requiredText of [
      'id="pending-revocation-card"',
      'id="retry-pending-revocation-button"',
      'id="desktop-recovery-note"',
      'id="pause-session-button"',
      'id="resume-session-button"',
      'id="dial-session-status"',
      'id="dial-session-hint"',
      'aria-live="polite"',
      'aria-busy="true"',
      "本地存储失败，服务器设备撤销待处理",
      "无法恢复时到电脑后台撤销本设备",
      "手机无法自动恢复",
      "暂停外呼",
      "继续外呼",
      "暂停只停止下发下一条，不会挂断当前系统电话",
      "当前系统电话不会被自动挂断",
    ]) {
      expect(mobileIndex).toContain(requiredText);
    }
    expect(mobileIndex).toMatch(
      /id="pause-session-button"[^>]*disabled/,
    );
    expect(mobileIndex).toMatch(
      /id="resume-session-button"[^>]*disabled/,
    );
    expect(mobileIndex).not.toMatch(
      /暂停外呼[^<]{0,30}(挂断|结束)当前(系统)?电话/,
    );
    expect(mobileIndex).not.toContain('id="server-url"');
    expect(mobileIndex).not.toContain("服务器地址");
    expect(mobileIndex).not.toContain(
      'id="pending-revocation-device-id"',
    );
    expect(mobileIndex).not.toContain("设备编号");
    const mobileStyles = read("src/mobile/dialer/styles.css");
    expect(mobileStyles).toContain(".pending-revocation");
    expect(mobileStyles).toContain(".desktop-recovery-note");
    expect(mobileStyles).toContain(".dial-session");
    expect(mobileStyles).toContain(".session-actions");
    const manifest = read(
      "android/app/src/main/AndroidManifest.xml",
    );
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain(
      'android:dataExtractionRules="@xml/data_extraction_rules"',
    );
    expect(
      read(
        "android/app/src/main/res/xml/data_extraction_rules.xml",
      ),
    ).toContain('<exclude domain="sharedpref" path="." />');
    expect(manifest).toContain(
      'android:name=".OutboundDialService"',
    );
    expect(manifest).toContain(
      'android:foregroundServiceType="specialUse"',
    );
    expect(manifest).toContain('android:exported="false"');
    expect(manifest).toContain(
      "android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE",
    );
  });

  it("手机端只接受严格的 LawLink 配对二维码载荷", () => {
    const validToken = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    expect(parsePairingPayload(`lawlink-pair:v1:${validToken}`)).toBe(
      validToken,
    );

    for (const invalidPayload of [
      "",
      "普通文本",
      validToken,
      `https://lawlink.test/pair?token=${validToken}`,
      `lawlink-pair:v2:${validToken}`,
      `lawlink-pair:v1:${validToken.toLowerCase()}`,
      `lawlink-pair:v1:${validToken.slice(0, -1)}`,
      `lawlink-pair:v1:${validToken}A`,
      ` lawlink-pair:v1:${validToken}`,
      `lawlink-pair:v1:${validToken}\n`,
      `lawlink-pair:v1:${validToken}-`,
      `lawlink-pair:v1:${"I".repeat(24)}`,
      `lawlink-pair:v1:${"O".repeat(24)}`,
      `lawlink-pair:v1:${"0".repeat(24)}`,
      `lawlink-pair:v1:${"1".repeat(24)}`,
    ]) {
      expect(parsePairingPayload(invalidPayload), invalidPayload).toBeNull();
    }

    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: false,
        serviceRunning: false,
      }),
    ).toBeNull();
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: true,
        serviceRunning: false,
      }),
    ).toBe("paired");
    expect(
      pairingScanBlockedReason({
        localStateAvailable: true,
        paired: true,
        serviceRunning: false,
        pendingDeviceRevocation: {},
      }),
    ).toBe("pending-revocation");
  });

  it("会话控件严格映射 ACTIVE、PAUSED 与 PAUSED_WECHAT", () => {
    const deviceStatus = {
      localStateAvailable: true,
      paired: true,
      permissionsGranted: true,
      backgroundDialGranted: true,
      backgroundActivityGranted: true,
    };

    const active = renderDialSessionControls({
      deviceStatus,
      deviceOnline: true,
      statusConfirmed: true,
      session: {
        status: "ACTIVE",
        pauseReason: null,
        currentCommandId: "command-1",
      },
    });
    expect(active.action).toBe("pause");
    expect(active.pause).toEqual({ hidden: false, disabled: false });
    expect(active.resume.hidden).toBe(true);
    expect(active.label).toContain("进行中");

    for (const status of ["PAUSED", "PAUSED_WECHAT"]) {
      const paused = renderDialSessionControls({
        deviceStatus,
        deviceOnline: true,
        statusConfirmed: true,
        session: {
          status,
          pauseReason:
            status === "PAUSED_WECHAT"
              ? "WECHAT_CONNECTED"
              : "MANUAL_PAUSE",
          currentCommandId: null,
        },
      });
      expect(paused.action).toBe("resume");
      expect(paused.pause.hidden).toBe(true);
      expect(paused.resume).toEqual({
        hidden: false,
        disabled: false,
      });
    }

    const idle = renderDialSessionControls({
      deviceStatus,
      deviceOnline: true,
      statusConfirmed: true,
      session: null,
    });
    expect(idle.action).toBeNull();
    expect(idle.hint).toContain("暂无外呼会话");
  });

  it("Capacitor 会话错误优先读取 data 层级并映射断网、离线与服务繁忙", () => {
    const network = normalizeDialSessionError({
      message: "无法连接外呼服务",
      code: "SESSION_STATUS_FAILED",
      data: {
        errorCode: "REQUEST_FAILED",
        retryable: true,
        statusCode: 0,
        retryAfterMillis: 1_500,
      },
    });
    const offline = normalizeDialSessionError({
      message: "外呼手机离线",
      code: "SESSION_CONTROL_FAILED",
      data: {
        errorCode: "DEVICE_OFFLINE",
        retryable: true,
        statusCode: 409,
        retryAfterMillis: 2_000,
      },
    });
    const busy = normalizeDialSessionError({
      message: "服务繁忙",
      code: "SESSION_STATUS_FAILED",
      data: {
        errorCode: "SERVICE_BUSY",
        retryable: true,
        statusCode: 503,
        retryAfterMillis: 3_000,
      },
    });

    expect(network).toMatchObject({
      code: "REQUEST_FAILED",
      retryable: true,
      statusCode: 0,
      retryAfterMillis: 1_500,
    });
    expect(offline).toMatchObject({
      code: "DEVICE_OFFLINE",
      retryable: true,
      statusCode: 409,
    });
    expect(busy.code).toBe("SERVICE_BUSY");
    expect(dialSessionActionErrorMessage(offline, "resume")).toContain(
      "离线",
    );
    expect(dialSessionActionErrorMessage(busy, "resume")).toContain(
      "繁忙",
    );
  });

  it("会话操作失败保留服务器旧状态并禁用按钮", () => {
    const state = createDialSessionViewState();
    state.acceptStatus({
      session: {
        status: "PAUSED_WECHAT",
        pauseReason: "WECHAT_CONNECTED",
        currentCommandId: null,
      },
      deviceOnline: true,
    });
    state.acceptError({
      message: "无法连接外呼服务",
      code: "SESSION_STATUS_FAILED",
      data: {
        errorCode: "REQUEST_FAILED",
        retryable: true,
      },
    });
    state.acceptError({
      message: "重新同步仍失败",
      code: "SESSION_STATUS_FAILED",
      data: {
        errorCode: "SERVICE_BUSY",
        retryable: true,
      },
    });

    expect(state.session?.status).toBe("PAUSED_WECHAT");
    const view = renderDialSessionControls({
      deviceStatus: {
        localStateAvailable: true,
        paired: true,
        permissionsGranted: true,
        backgroundDialGranted: true,
        backgroundActivityGranted: true,
      },
      deviceOnline: state.deviceOnline,
      statusConfirmed: state.statusConfirmed,
      session: state.session,
      sessionError: state.error,
    });
    expect(view.action).toBe("resume");
    expect(view.resume.disabled).toBe(true);
    expect(view.hint).toContain("保留上次状态");
  });

  it("控制成功必须与动作目标状态一致，不一致保留旧状态并标记同步异常", () => {
    const state = createDialSessionViewState();
    state.acceptStatus({
      session: {
        status: "ACTIVE",
        pauseReason: null,
        currentCommandId: "command-1",
      },
      deviceOnline: true,
    });
    const pauseMatched = state.acceptControlResult("pause", {
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
    });
    expect(pauseMatched.matched).toBe(true);
    expect(state.session?.status).toBe("PAUSED");

    state.acceptStatus({
      session: {
        status: "PAUSED_WECHAT",
        pauseReason: "WECHAT_CONNECTED",
        currentCommandId: null,
      },
      deviceOnline: true,
    });

    const matched = state.acceptControlResult("resume", {
      session: {
        status: "ACTIVE",
        pauseReason: null,
        currentCommandId: null,
      },
    });
    expect(matched.matched).toBe(true);
    expect(state.session?.status).toBe("ACTIVE");

    state.acceptStatus({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
      deviceOnline: true,
    });
    const mismatched = state.acceptControlResult("resume", {
      session: {
        status: "PAUSED_WECHAT",
        pauseReason: "WECHAT_CONNECTED",
        currentCommandId: null,
      },
    });
    expect(mismatched.matched).toBe(false);
    expect(state.session?.status).toBe("PAUSED");
    expect(state.error?.code).toBe("SESSION_SYNC_MISMATCH");
  });

  it("设备离线提示不会被后续成功轮询清除", () => {
    const state = createDialSessionViewState();
    state.acceptStatus({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
      deviceOnline: false,
    });
    state.acceptError({
      message: "服务繁忙",
      code: "SESSION_STATUS_FAILED",
      data: { errorCode: "SERVICE_BUSY", retryable: true },
    });
    state.acceptStatus({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
      deviceOnline: false,
    });

    const view = renderDialSessionControls({
      deviceStatus: {
        localStateAvailable: true,
        paired: true,
        permissionsGranted: true,
        backgroundDialGranted: true,
        backgroundActivityGranted: true,
      },
      deviceOnline: state.deviceOnline,
      statusConfirmed: state.statusConfirmed,
      session: state.session,
      sessionError: state.error,
    });
    expect(state.deviceOnline).toBe(false);
    expect(view.state).toBe("offline");
    expect(view.resume.disabled).toBe(true);
    expect(view.hint).toContain("离线");
  });

  it("ACTIVE 离线或权限缺失仍可暂停；继续要求在线和拨号权限", () => {
    const activeSession = {
      status: "ACTIVE",
      pauseReason: null,
      currentCommandId: "command-1",
    };
    const missingPermissions = {
      localStateAvailable: true,
      paired: true,
      permissionsGranted: false,
      backgroundDialGranted: false,
      backgroundActivityGranted: false,
    };
    const activeOffline = renderDialSessionControls({
      deviceStatus: missingPermissions,
      deviceOnline: false,
      statusConfirmed: true,
      session: activeSession,
    });
    expect(activeOffline.pause.disabled).toBe(false);
    expect(activeOffline.hint).toContain("离线");

    const pausedSession = {
      status: "PAUSED_WECHAT",
      pauseReason: "WECHAT_CONNECTED",
      currentCommandId: null,
    };
    const pausedMissingPermissions = renderDialSessionControls({
      deviceStatus: missingPermissions,
      deviceOnline: true,
      statusConfirmed: true,
      session: pausedSession,
    });
    expect(pausedMissingPermissions.resume.disabled).toBe(true);
    expect(pausedMissingPermissions.hint).toContain("权限");

    const pausedOffline = renderDialSessionControls({
      deviceStatus: {
        ...missingPermissions,
        permissionsGranted: true,
        backgroundDialGranted: true,
        backgroundActivityGranted: true,
      },
      deviceOnline: false,
      statusConfirmed: true,
      session: pausedSession,
    });
    expect(pausedOffline.resume.disabled).toBe(true);
    expect(pausedOffline.hint).toContain("离线");

    const pausedReady = renderDialSessionControls({
      deviceStatus: {
        ...missingPermissions,
        permissionsGranted: true,
        backgroundDialGranted: true,
        backgroundActivityGranted: true,
      },
      deviceOnline: true,
      statusConfirmed: true,
      session: pausedSession,
    });
    expect(pausedReady.resume.disabled).toBe(false);
  });

  it("未配对、本地状态错误和 status 未确认时安全禁用", () => {
    const activeSession = {
      status: "ACTIVE",
      pauseReason: null,
      currentCommandId: "command-1",
    };
    for (const input of [
      {
        deviceStatus: {
          localStateAvailable: true,
          paired: false,
          permissionsGranted: true,
          backgroundDialGranted: true,
          backgroundActivityGranted: true,
        },
        deviceOnline: true,
        statusConfirmed: true,
      },
      {
        deviceStatus: {
          localStateAvailable: false,
          paired: false,
          permissionsGranted: true,
          backgroundDialGranted: true,
          backgroundActivityGranted: true,
        },
        deviceOnline: null,
        statusConfirmed: false,
      },
      {
        deviceStatus: {
          localStateAvailable: true,
          paired: true,
          permissionsGranted: true,
          backgroundDialGranted: true,
          backgroundActivityGranted: true,
        },
        deviceOnline: null,
        statusConfirmed: false,
      },
    ]) {
      const view = renderDialSessionControls({
        ...input,
        session: activeSession,
      });
      expect(view.pause.disabled).toBe(true);
      expect(view.resume.disabled).toBe(true);
      expect(view.hint.length).toBeGreaterThan(0);
    }
  });

  it("持续 tick 下普通 schedule Promise 在单个 generation 后结束", async () => {
    const requests: number[] = [];
    const applied: number[] = [];
    const busyChanges: boolean[] = [];
    const scheduledPromises: Promise<unknown>[] = [];
    let activeRequests = 0;
    let maxActiveRequests = 0;
    let resolvedSchedules = 0;
    const coordinator: ReturnType<
      typeof createMergedRefreshCoordinator
    > = createMergedRefreshCoordinator({
      refresh: async (token: number) => {
        requests.push(token);
        activeRequests += 1;
        maxActiveRequests = Math.max(
          maxActiveRequests,
          activeRequests,
        );
        try {
          await sleep(60);
          if (coordinator.isCurrent(token)) {
            applied.push(token);
          }
        } finally {
          activeRequests -= 1;
        }
      },
      onBusyChange(busy) {
        busyChanges.push(busy);
      },
    });
    const tick = () => {
      const scheduled = coordinator.schedule();
      scheduledPromises.push(scheduled);
      void scheduled.then(
        () => {
          resolvedSchedules += 1;
        },
        () => undefined,
      );
    };
    const interval = setInterval(tick, 10);
    tick();

    try {
      const firstResolved = await Promise.race([
        scheduledPromises[0].then(() => true),
        sleep(150).then(() => false),
      ]);
      expect(firstResolved).toBe(true);
      expect(resolvedSchedules).toBeGreaterThan(0);

      await sleep(100);
    } finally {
      clearInterval(interval);
    }
    await waitUntil(() => !coordinator.busy && activeRequests === 0);
    await Promise.allSettled(scheduledPromises);

    expect(requests.length).toBeGreaterThan(0);
    expect(maxActiveRequests).toBe(1);
    expect(requests.length).toBeLessThanOrEqual(4);
    expect(busyChanges[0]).toBe(true);
    expect(busyChanges.at(-1)).toBe(false);
  });

  it("invalidate 后的多个 force 合并为一个新 token tail", async () => {
    const requests: number[] = [];
    const applied: number[] = [];
    let releaseFirst: () => void = () => undefined;
    let releaseTail: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const coordinator: ReturnType<
      typeof createMergedRefreshCoordinator
    > = createMergedRefreshCoordinator({
      refresh: async (token: number) => {
        requests.push(token);
        if (requests.length === 1) {
          await firstGate;
        } else if (requests.length === 2) {
          await tailGate;
        }
        if (coordinator.isCurrent(token)) {
          applied.push(token);
        }
      },
    });

    const first = coordinator.schedule();
    coordinator.invalidate();
    const second = coordinator.schedule({ force: true });
    const third = coordinator.schedule({ force: true });
    expect(second).toBe(third);
    expect(requests).toEqual([1]);

    releaseFirst();
    await waitUntil(() => requests.length === 2);
    expect(coordinator.schedule()).toBe(second);
    expect(coordinator.schedule({ force: true })).toBe(second);

    coordinator.invalidate();
    const nextTail = coordinator.schedule({ force: true });
    const nextTailDuplicate = coordinator.schedule({
      force: true,
    });
    expect(nextTail).toBe(nextTailDuplicate);
    expect(nextTail).not.toBe(second);

    releaseTail();
    await Promise.all([first, second, third, nextTail]);

    expect(requests).toEqual([1, 3, 5]);
    expect(applied).toEqual([5]);

    await expect(
      coordinator.schedule({ force: true }),
    ).resolves.toBeUndefined();
    expect(requests).toEqual([1, 3, 5, 6]);
  });

  it("当前 generation 异常时仍启动唯一 tail 并正确释放 busy", async () => {
    const requests: number[] = [];
    const busyChanges: boolean[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const coordinator = createMergedRefreshCoordinator({
      refresh: async (token: number) => {
        requests.push(token);
        if (requests.length === 1) {
          await firstGate;
          throw new Error("temporary failure");
        }
        await sleep(5);
      },
      onBusyChange(busy) {
        busyChanges.push(busy);
      },
    });

    const first = coordinator.schedule();
    coordinator.invalidate();
    const tail = coordinator.schedule({ force: true });
    releaseFirst();

    await expect(first).rejects.toThrow(
      "temporary failure",
    );
    await expect(tail).resolves.toBeUndefined();

    expect(requests).toEqual([1, 3]);
    expect(coordinator.busy).toBe(false);
    expect(busyChanges).toEqual([true, false]);
  });

  it("onBusyChange 抛错不会破坏 coordinator 状态", async () => {
    const coordinator = createMergedRefreshCoordinator({
      refresh: async () => undefined,
      onBusyChange() {
        throw new Error("observer failure");
      },
    });

    await expect(coordinator.schedule()).resolves.toBeUndefined();
    expect(coordinator.busy).toBe(false);
    await expect(coordinator.schedule()).resolves.toBeUndefined();
    expect(coordinator.busy).toBe(false);
  });

  it("retryAfter 刷新等待有上下限且不会永久卡死", () => {
    expect(sessionRefreshRetryDelay(undefined)).toBe(0);
    expect(sessionRefreshRetryDelay(0)).toBe(0);
    expect(sessionRefreshRetryDelay(500)).toBe(1_500);
    expect(sessionRefreshRetryDelay(5_000)).toBe(5_000);
    expect(sessionRefreshRetryDelay(60_000)).toBe(15_000);
  });

  it("扫码绑定使用本地 ML Kit 相机流并完整清理扫描状态", () => {
    const mobileIndex = read("src/mobile/dialer/index.html");
    const mobileApp = read("src/mobile/dialer/app.js");

    for (const requiredText of [
      "扫码绑定",
      'id="scan-pairing-button"',
      'id="cancel-pairing-scan-button"',
      'id="open-camera-settings-button"',
      'id="pairing-account-name"',
      "进入系统设置",
      "启动后台服务",
      "停止后台服务",
    ]) {
      expect(mobileIndex).toContain(requiredText);
    }
    expect(mobileIndex).not.toContain('id="pairing-code"');
    expect(mobileIndex).not.toContain("<input");
    expect(mobileIndex).not.toContain("一次性配对码");
    expect(mobileIndex).toMatch(
      /id="scan-pairing-button"[^>]*disabled/,
    );
    expect(mobileIndex).toContain('aria-label="取消二维码扫描"');

    for (const requiredText of [
      "openSettings()",
      "barcode-scanner-active",
      "scanPairingButton.disabled =",
      "pairingScanBlockedReason(",
      "PairingScannerController",
      "status.accountName",
      "result?.accountName",
    ]) {
      expect(mobileApp).toContain(requiredText);
    }
    expect(mobileApp).not.toMatch(/\.scan\s*\(/);
    expect(mobileApp).not.toContain("GmsBarcodeScanning");
    expect(mobileApp).not.toContain(
      "isGoogleBarcodeScannerModuleAvailable",
    );
    expect(mobileApp).not.toContain(
      "installGoogleBarcodeScannerModule",
    );

    const controllerStart = mobileApp.indexOf(
      "async function nativePairScannedToken",
    );
    const controllerEnd = mobileApp.indexOf(
      "const cancelReasons",
      controllerStart,
    );
    expect(controllerStart).toBeGreaterThan(-1);
    expect(controllerEnd).toBeGreaterThan(controllerStart);
    const controllerWiring = mobileApp.slice(
      controllerStart,
      controllerEnd,
    );
    expect(controllerWiring).toContain("code: scannedToken");
    expect(controllerWiring).not.toContain("rawValue");
    expect(controllerWiring).not.toContain("serverUrl");

    const stateMachine = read("src/mobile/dialer/pairing-scan.js");
    for (const requiredText of [
      "scanSessionId",
      "scanBusy",
      "checkPermissions()",
      "requestPermissions()",
      "addListener(",
      '"barcodesScanned"',
      '"scanError"',
      "startScan(",
      "stopScan(",
      "listener.remove()",
      "QR_CODE",
    ]) {
      expect(stateMachine).toContain(requiredText);
    }
    expect(stateMachine).toMatch(
      /formats:\s*\[\s*PAIRING_QR_FORMAT\s*\]/,
    );
    expect(stateMachine).toContain('PAIRING_QR_FORMAT = "QR_CODE"');
    expect(stateMachine).not.toMatch(/\.scan\s*\(/);
    expect(stateMachine).not.toContain("GmsBarcodeScanning");
  });

  it("扫码期间让 WebView 文档画布透明以露出原生相机预览", () => {
    const mobileApp = read("src/mobile/dialer/app.js");
    const mobileStyles = read("src/mobile/dialer/styles.css");

    expect(mobileApp).toMatch(
      /document\.documentElement\.classList\.toggle\(\s*"barcode-scanner-active",\s*visible,?\s*\)/s,
    );
    expect(mobileStyles).toMatch(
      /html\.barcode-scanner-active\s*\{[^}]*background:\s*transparent\s*!important;/s,
    );
    expect(mobileStyles).toMatch(
      /body\.barcode-scanner-active\s*\{[^}]*visibility:\s*hidden;[^}]*background:\s*transparent\s*!important;/s,
    );
  });

  it("发布构建先同步 Capacitor 网页资源并打入当前扫码修复", () => {
    const releaseBuild = read("scripts/build-dialer-release.ps1");
    expect(releaseBuild).toContain("node_modules\\.bin\\cap.cmd");
    expect(releaseBuild).toContain("sync android");
    expect(releaseBuild).toContain(
      "lawlink-dialer-restored-v5.apk",
    );

    for (const filename of ["app.js", "styles.css"]) {
      expect(
        read(`android/app/src/main/assets/public/${filename}`),
      ).toBe(read(`src/mobile/dialer/${filename}`));
    }
  });

  it("Android 清单声明相机与本地 ML Kit，运行路径不调用 GMS scan", () => {
    // The upstream plugin still declares the Play Services code scanner
    // dependency for its unused ready-to-use API. This is a runtime-path
    // assertion, not a claim that the APK dependency graph is GMS-free.
    const manifest = read(
      "android/app/src/main/AndroidManifest.xml",
    );
    expect(manifest).toContain(
      '<uses-permission android:name="android.permission.CAMERA" />',
    );
    const applicationStart = manifest.indexOf("<application");
    const applicationEnd = manifest.indexOf("</application>");
    expect(applicationStart).toBeGreaterThan(-1);
    expect(applicationEnd).toBeGreaterThan(applicationStart);
    const application = manifest.slice(applicationStart, applicationEnd);
    expect(application).toContain(
      '<meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />',
    );
    const mobileApp = read("src/mobile/dialer/app.js");
    expect(mobileApp).not.toMatch(/\.scan\s*\(/);
    expect(mobileApp).not.toContain("GmsBarcodeScanning");
  });

  it("签名材料不入库，release 配置只从子进程环境读取", () => {
    const ignore = read("android/.gitignore");
    for (const pattern of [
      "*.jks",
      "*.keystore",
      "keystore.properties",
    ]) {
      expect(ignore).toContain(pattern);
    }
    const rootIgnore = read(".gitignore");
    for (const pattern of ["*.p12", "*.pfx"]) {
      expect(rootIgnore).toContain(pattern);
    }
    const gradle = read("android/app/build.gradle");
    expect(gradle).not.toContain("keystore.properties");
    expect(gradle).toContain("signingConfigs");
    expect(gradle).toContain(
      "signingConfig signingConfigs.release",
    );
    for (const name of [
      "KEYSTORE_PATH",
      "STORE_PASSWORD",
      "KEY_PASSWORD",
      "KEY_ALIAS",
    ]) {
      expect(gradle).toContain(name);
    }
    expect(gradle).toContain(
      "Release signing environment is incomplete",
    );
    expect(gradle).toContain("gradle.taskGraph.whenReady");
    expect(gradle).not.toContain("startParameter.taskNames");
    const wrapper = read("scripts/build-dialer-release.ps1");
    for (const required of [
      "VerificationGradleTasks",
      "ReleaseGradleTasks",
      "Running unprivileged verification Gradle.",
      "Running isolated release signing Gradle.",
      "RestoreBackup",
      "ExportRecoveryKit",
      "RecoveryPassphraseFile",
      "RecoveryInstructionsPath",
      "RebuildLocalCredentials",
      "LAWLINK_ANDROID_BUILD_ROOT",
      "--console=plain",
    ]) {
      expect(wrapper).toContain(required);
    }
    expect(wrapper).toMatch(
      /\[string\[\]\]\$VerificationGradleTasks = @\(\s*"clean",\s*"testDebugUnitTest",?\s*\)/,
    );
    expect(wrapper).toMatch(
      /\[string\[\]\]\$ReleaseGradleTasks = @\(\s*"assembleRelease",?\s*\)/,
    );
    const buildActionStart = wrapper.indexOf('"Build" {');
    const buildActionEnd = wrapper.indexOf(
      '"CreateBackup" {',
      buildActionStart,
    );
    expect(buildActionStart).toBeGreaterThan(-1);
    expect(buildActionEnd).toBeGreaterThan(buildActionStart);
    const buildAction = wrapper.slice(
      buildActionStart,
      buildActionEnd,
    );
    const verificationTaskIndex = buildAction.indexOf(
      "-Tasks $VerificationGradleTasks",
    );
    const releaseTaskIndex = buildAction.indexOf(
      "-Tasks $ReleaseGradleTasks",
    );
    expect(verificationTaskIndex).toBeGreaterThan(-1);
    expect(releaseTaskIndex).toBeGreaterThan(verificationTaskIndex);
    expect(buildAction).toContain("Invoke-GradleBuild");
    expect(buildAction).toContain("Invoke-DialerReleaseBuild");
    expect(wrapper).toContain(
      '$effectiveTasks = @("clean") + $Tasks | Select-Object -Unique',
    );
    expect(
      existsSync(
        path.join(root, "scripts/dialer-release-drive.ps1"),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(root, "scripts/test-dialer-release-drive.ps1"),
      ),
    ).toBe(true);
    const signingTestScript = read(
      "scripts/test-dialer-release-signing.ps1",
    );
    for (const required of [
      "aR task abbreviation",
      "packageRelease",
      "bundle",
      "signingReport",
      "--console=plain",
      "FAIL-CLOSED SUMMARY",
    ]) {
      expect(signingTestScript).toContain(required);
    }
    expect(
      existsSync(path.join(root, "scripts/build-dialer-release.ps1")),
    ).toBe(true);
    expect(
      existsSync(
        path.join(root, "scripts/test-dialer-release-signing.ps1"),
      ),
    ).toBe(true);
    expect(
      read("android/release-cert-sha256.txt").trim(),
    ).toMatch(/^[0-9a-f]{64}$/);
  });

  it("法定代表人快照贯通后端 DTO、Android 运行时和当前呼叫卡片", () => {
    const commands = read("src/server/crm/dialer/commands.ts");
    const api = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerApi.kt",
    );
    const runtime = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerRuntimeState.kt",
    );
    const plugin = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt",
    );
    const mobileApp = read("src/mobile/dialer/app.js");
    const mobileIndex = read("src/mobile/dialer/index.html");

    expect(commands).toContain("legalRepresentativeSnapshot");
    expect(commands).toContain(
      "legalRepresentative: command.legalRepresentativeSnapshot",
    );
    expect(api).toContain(
      "val legalRepresentative: String? = null",
    );
    expect(api).toContain(
      'optString("legalRepresentative")',
    );
    expect(runtime).toContain(
      "val legalRepresentative: String? = null",
    );
    expect(runtime).toContain(
      "legalRepresentative = command.legalRepresentative",
    );
    expect(plugin).toContain('"legalRepresentative"');
    expect(plugin).toContain("runtime.legalRepresentative");
    expect(mobileIndex).toContain(
      'id="call-legal-representative"',
    );
    expect(mobileIndex).toContain("法定代表人：未登记");
    expect(mobileApp).toContain(
      '`法定代表人：${activeCall.legalRepresentative || "未登记"}`',
    );
  });
});
