// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function read(relativePath: string) {
  return readFileSync(path.join(root, relativePath), "utf8");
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
      "android.permission.CALL_PHONE",
      "android.permission.READ_PHONE_STATE",
      "android.permission.READ_CALL_LOG",
      "android.permission.POST_NOTIFICATIONS",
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
    expect(service).toContain("activeCommandId.set(command.id)");
    const plugin = read(
      "android/app/src/main/java/cn/hlhlawyer/lawlink/dialer/DialerPlugin.kt",
    );
    expect(plugin).toContain("openBackgroundDialSettings");
    expect(plugin).toContain("Settings.canDrawOverlays(context)");
    expect(plugin).toContain('"activeCall"');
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
      "本地存储失败，服务器设备撤销待处理",
      "无法恢复时到电脑后台撤销本设备",
      "手机无法自动恢复",
    ]) {
      expect(mobileIndex).toContain(requiredText);
    }
    expect(mobileIndex).not.toContain('id="server-url"');
    expect(mobileIndex).not.toContain("服务器地址");
    expect(mobileIndex).not.toContain(
      'id="pending-revocation-device-id"',
    );
    expect(mobileIndex).not.toContain("设备编号");
    const mobileStyles = read("src/mobile/dialer/styles.css");
    expect(mobileStyles).toContain(".pending-revocation");
    expect(mobileStyles).toContain(".desktop-recovery-note");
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

  it("签名材料不入库，release 配置从本地属性读取签名", () => {
    const ignore = read("android/.gitignore");
    for (const pattern of [
      "*.jks",
      "*.keystore",
      "keystore.properties",
    ]) {
      expect(ignore).toContain(pattern);
    }
    const gradle = read("android/app/build.gradle");
    expect(gradle).toContain("keystore.properties");
    expect(gradle).toContain("signingConfigs");
    expect(gradle).toContain(
      "signingConfig signingConfigs.release",
    );
  });
});
