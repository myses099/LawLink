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
    expect(read("android/gradle.properties")).toContain(
      "android.overridePathCheck=true",
    );
  });

  it("只申请外呼必需权限，不申请通讯录或短信权限", () => {
    const manifest = read(
      "android/app/src/main/AndroidManifest.xml",
    );
    for (const permission of [
      "android.permission.CALL_PHONE",
      "android.permission.READ_PHONE_STATE",
      "android.permission.READ_CALL_LOG",
      "android.permission.POST_NOTIFICATIONS",
      "android.permission.FOREGROUND_SERVICE",
      "android.permission.FOREGROUND_SERVICE_PHONE_CALL",
      "android.permission.INTERNET",
    ]) {
      expect(manifest).toContain(
        `android:name="${permission}"`,
      );
    }
    for (const forbidden of [
      "android.permission.READ_CONTACTS",
      "android.permission.READ_SMS",
      "android.permission.RECEIVE_SMS",
      "android.permission.SEND_SMS",
    ]) {
      expect(manifest).not.toContain(forbidden);
    }
  });

  it("部署文档涵盖内部分发、签名、权限及 Android SDK 前置条件", () => {
    const doc = read("docs/deploy/ANDROID-DIALER.md");
    for (const requiredText of [
      "cn.hlhlawyer.lawlink.dialer",
      "CALL_PHONE",
      "READ_CALL_LOG",
      "Android SDK",
      "签名",
      "内部分发",
      "默认 SIM",
    ]) {
      expect(doc).toContain(requiredText);
    }
  });
});
