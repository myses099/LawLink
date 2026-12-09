import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APK_INPUT_FILENAME,
  APK_STAGED_FILENAME,
  DIALER_RELEASE_APK_URL,
  DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE,
  DIALER_RELEASE_VERSION_CODE,
  DIALER_RELEASE_VERSION_NAME,
  MANIFEST_STAGED_FILENAME,
  parseAaptBadging,
  validateDialerReleaseManifest,
  validateReleaseApkMetadata,
  writeDialerReleaseManifest,
} from "../../../scripts/write-dialer-release-manifest.mjs";

const PACKAGE_NAME = "cn.hlhlawyer.lawlink.dialer";
const VALID_SHA256 =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const VALID_BADGING = [
  `package: name='${PACKAGE_NAME}' versionCode='4' versionName='1.3' compileSdkVersion='35' compileSdkVersionCodename='15'`,
  "sdkVersion:'23'",
  "targetSdkVersion:'35'",
  "application-label:'LawLink 外呼'",
].join("\n");
const VALID_METADATA = {
  packageName: PACKAGE_NAME,
  versionCode: 4,
  versionName: "1.3",
  debuggable: false,
};
const VALID_MANIFEST = {
  versionCode: 4,
  versionName: "1.3",
  apkUrl: DIALER_RELEASE_APK_URL,
  sha256: VALID_SHA256,
  minSupportedVersionCode: 4,
  publishedAt: "2026-12-09T09:15:00.000Z",
  releaseNotes: "正式签名、在线更新与拨号稳定性修复。",
};

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory() {
  const directory = await mkdtemp(
    path.join(tmpdir(), "lawlink-dialer-release-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe("Dialer release manifest", () => {
  it("固定 1.3 发布常量与正式 APK 地址", () => {
    expect(DIALER_RELEASE_VERSION_CODE).toBe(4);
    expect(DIALER_RELEASE_VERSION_NAME).toBe("1.3");
    expect(DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE).toBe(4);
    expect(DIALER_RELEASE_APK_URL).toBe(
      "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
    );
    expect(APK_INPUT_FILENAME).toBe("app-release.apk");
    expect(APK_STAGED_FILENAME).toBe(
      "lawlink-dialer-latest.apk",
    );
    expect(MANIFEST_STAGED_FILENAME).toBe(
      "lawlink-dialer-latest.json",
    );
  });

  it("从 aapt badging 读取并校验 release 元数据", () => {
    expect(parseAaptBadging(VALID_BADGING)).toEqual(VALID_METADATA);
    expect(
      validateReleaseApkMetadata({
        filename: APK_INPUT_FILENAME,
        metadata: VALID_METADATA,
      }),
    ).toEqual(VALID_METADATA);
  });

  it.each([
    [
      "缺失 package",
      VALID_BADGING.replace(/^package:.*$/m, ""),
    ],
    [
      "非整数 versionCode",
      VALID_BADGING.replace("versionCode='4'", "versionCode='4x'"),
    ],
    [
      "缺失 versionName",
      VALID_BADGING.replace("versionName='1.3'", ""),
    ],
  ])("拒绝 malformed aapt 元数据：%s", (_label, badging) => {
    expect(() => parseAaptBadging(badging)).toThrow();
  });

  it.each([
    [
      "debuggable APK",
      {
        filename: APK_INPUT_FILENAME,
        metadata: { ...VALID_METADATA, debuggable: true },
      },
    ],
    [
      "调试构建文件名",
      {
        filename: "app-debug.apk",
        metadata: VALID_METADATA,
      },
    ],
    [
      "错误应用包",
      {
        filename: APK_INPUT_FILENAME,
        metadata: {
          ...VALID_METADATA,
          packageName: "cn.hlhlawyer.lawlink",
        },
      },
    ],
    [
      "错误 versionCode",
      {
        filename: APK_INPUT_FILENAME,
        metadata: { ...VALID_METADATA, versionCode: 3 },
      },
    ],
    [
      "错误 versionName",
      {
        filename: APK_INPUT_FILENAME,
        metadata: { ...VALID_METADATA, versionName: "1.2" },
      },
    ],
  ])("refuse non-release APK：%s", (_label, candidate) => {
    expect(() => validateReleaseApkMetadata(candidate)).toThrow();
  });

  it("生成严格 schema 的本地 latest 清单并复制 APK", async () => {
    const root = await makeTemporaryDirectory();
    const apkDirectory = path.join(root, "中文 路径");
    const outputDirectory = path.join(
      root,
      ".release",
      "dialer",
      "latest",
    );
    const apkPath = path.join(apkDirectory, APK_INPUT_FILENAME);
    const apkBytes = Buffer.from(
      "synthetic-release-apk-for-manifest-test",
    );
    await mkdir(apkDirectory, { recursive: true });
    await writeFile(apkPath, apkBytes);

    const result = await writeDialerReleaseManifest({
      apkPath,
      outputDir: outputDirectory,
      releaseNotes: VALID_MANIFEST.releaseNotes,
      publishedAt: "2026-12-09T17:15:00+08:00",
      readApkMetadata: async () => VALID_METADATA,
    });

    const stagedApk = path.join(
      outputDirectory,
      APK_STAGED_FILENAME,
    );
    const stagedManifest = path.join(
      outputDirectory,
      MANIFEST_STAGED_FILENAME,
    );
    const setExactSchema = {
      versionCode: 4,
      versionName: "1.3",
      apkUrl:
        "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
      sha256: sha256(apkBytes),
      minSupportedVersionCode: 4,
      publishedAt: "2026-12-09T09:15:00.000Z",
      releaseNotes: "正式签名、在线更新与拨号稳定性修复。",
    };

    expect(result.manifest).toEqual(setExactSchema);
    expect(Object.keys(result.manifest)).toEqual([
      "versionCode",
      "versionName",
      "apkUrl",
      "sha256",
      "minSupportedVersionCode",
      "publishedAt",
      "releaseNotes",
    ]);
    await expect(readFile(stagedApk)).resolves.toEqual(apkBytes);
    await expect(
      readFile(stagedManifest, "utf8").then(JSON.parse),
    ).resolves.toEqual(setExactSchema);
    expect(result.apkPath).toBe(stagedApk);
    expect(result.manifestPath).toBe(stagedManifest);
    expect(result.size).toBe(apkBytes.byteLength);
    expect(result.sha256).toBe(sha256(apkBytes));
  });

  it.each([
    ["缺失 APK", "missing.apk", Buffer.alloc(0)],
    ["错误文件名", "lawlink-dialer-latest.apk", Buffer.from("apk")],
    ["空 APK", APK_INPUT_FILENAME, Buffer.alloc(0)],
  ])("拒绝无效 caller APK：%s", async (_label, filename, bytes) => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, filename);
    if (bytes.byteLength > 0) {
      await writeFile(apkPath, bytes);
    }

    await expect(
      writeDialerReleaseManifest({
        apkPath,
        outputDir: path.join(root, "out"),
        releaseNotes: VALID_MANIFEST.releaseNotes,
        publishedAt: VALID_MANIFEST.publishedAt,
        readApkMetadata: async () => VALID_METADATA,
      }),
    ).rejects.toThrow(/APK/);
  });

  it("拒绝复制后 SHA256 不一致并保持无清单输出", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    const outputDirectory = path.join(root, "out");
    await writeFile(apkPath, Buffer.from("original-apk"));

    await expect(
      writeDialerReleaseManifest({
        apkPath,
        outputDir: outputDirectory,
        releaseNotes: VALID_MANIFEST.releaseNotes,
        publishedAt: VALID_MANIFEST.publishedAt,
        readApkMetadata: async () => VALID_METADATA,
        copyApk: async (_source, destination) => {
          await writeFile(destination, "tampered-apk");
        },
      }),
    ).rejects.toThrow(/SHA256/);

    await expect(
      stat(
        path.join(outputDirectory, MANIFEST_STAGED_FILENAME),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("发布时间无效时不写入任何 staging 文件", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    const outputDirectory = path.join(root, "out");
    await writeFile(apkPath, Buffer.from("valid-apk"));

    await expect(
      writeDialerReleaseManifest({
        apkPath,
        outputDir: outputDirectory,
        releaseNotes: VALID_MANIFEST.releaseNotes,
        publishedAt: "not-a-date",
        readApkMetadata: async () => VALID_METADATA,
      }),
    ).rejects.toThrow(/publishedAt/);

    await expect(
      stat(path.join(outputDirectory, APK_STAGED_FILENAME)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("生成器只接受规范的固定发布清单", () => {
    expect(validateDialerReleaseManifest(VALID_MANIFEST)).toEqual(
      VALID_MANIFEST,
    );
  });

  it.each([
    [
      "大写 SHA256",
      { sha256: VALID_SHA256.toUpperCase() },
    ],
    ["过短 SHA256", { sha256: VALID_SHA256.slice(1) }],
    [
      "非 HTTPS URL",
      {
        apkUrl:
          "http://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
      },
    ],
    [
      "错误 URL 主机",
      {
        apkUrl:
          "https://evil.example/downloads/lawlink-dialer-latest.apk",
      },
    ],
    [
      "错误 URL 路径",
      {
        apkUrl:
          "https://lawlink.hlhlawyer.cn/downloads/private.apk",
      },
    ],
    [
      "无时区发布时间",
      { publishedAt: "2026-12-09T09:15:00" },
    ],
    ["无效发布时间", { publishedAt: "not-a-date" }],
    ["错误 versionCode", { versionCode: 5 }],
    ["错误 versionName", { versionName: "1.4" }],
    ["错误最小兼容版本", { minSupportedVersionCode: 3 }],
  ])("拒绝 malformed manifest 字段：%s", (_label, patch) => {
    expect(() =>
      validateDialerReleaseManifest({
        ...VALID_MANIFEST,
        ...patch,
      }),
    ).toThrow();
  });
});
