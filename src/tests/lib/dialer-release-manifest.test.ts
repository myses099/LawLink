import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APK_INPUT_FILENAME,
  APK_IMMUTABLE_FILENAME,
  APK_LATEST_FILENAME,
  DEFAULT_RELEASE_NOTES,
  DIALER_RELEASE_APK_URL,
  DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE,
  DIALER_RELEASE_VERSION_CODE,
  DIALER_RELEASE_VERSION_NAME,
  MANIFEST_IMMUTABLE_FILENAME,
  MANIFEST_LATEST_FILENAME,
  RELEASE_CERT_SHA256_PATH,
  parseAaptBadging,
  parseApkSignerOutput,
  sha256File,
  validateDialerReleaseManifest,
  validateReleaseApkMetadata,
  validateReleaseNotes,
  writeDialerReleaseManifest,
} from "../../../scripts/write-dialer-release-manifest.mjs";

const PACKAGE_NAME = "cn.hlhlawyer.lawlink.dialer";
const VALID_SHA256 =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const RELEASE_CERT_SHA256 = readFileSync(
  RELEASE_CERT_SHA256_PATH,
  "utf8",
).trim();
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
const VALID_SIGNER_OUTPUT = [
  "Verifies",
  "Verified using v1 scheme (JAR signing): true",
  "Verified using v2 scheme (APK Signature Scheme v2): true",
  "Number of signers: 1",
  `Signer #1 certificate SHA-256 digest: ${RELEASE_CERT_SHA256}`,
].join("\n");
const VALID_SIGNATURE = {
  certificateSha256: RELEASE_CERT_SHA256,
  v1Verified: true,
  v2Verified: true,
  signerCount: 1,
};
const VALID_MANIFEST = {
  versionCode: 4,
  versionName: "1.3",
  apkUrl: DIALER_RELEASE_APK_URL,
  sha256: VALID_SHA256,
  minSupportedVersionCode: 4,
  publishedAt: "2026-12-09T09:15:00.000Z",
  releaseNotes: DEFAULT_RELEASE_NOTES,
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
  it("固定 1.3 发布常量、正式 APK 地址与证书文件", () => {
    expect(DIALER_RELEASE_VERSION_CODE).toBe(4);
    expect(DIALER_RELEASE_VERSION_NAME).toBe("1.3");
    expect(DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE).toBe(4);
    expect(DIALER_RELEASE_APK_URL).toBe(
      "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk",
    );
    expect(APK_INPUT_FILENAME).toBe("app-release.apk");
    expect(APK_IMMUTABLE_FILENAME).toBe("lawlink-dialer-v4.apk");
    expect(APK_LATEST_FILENAME).toBe(
      "lawlink-dialer-latest.apk",
    );
    expect(MANIFEST_IMMUTABLE_FILENAME).toBe(
      "lawlink-dialer-v4.json",
    );
    expect(MANIFEST_LATEST_FILENAME).toBe(
      "lawlink-dialer-latest.json",
    );
    expect(RELEASE_CERT_SHA256).toMatch(/^[0-9a-f]{64}$/);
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

  it("从 apksigner 输出解析并固定签名证书", () => {
    expect(
      parseApkSignerOutput(
        VALID_SIGNER_OUTPUT,
        RELEASE_CERT_SHA256,
      ),
    ).toEqual(VALID_SIGNATURE);
  });

  it.each([
    [
      "v1 未验证",
      VALID_SIGNER_OUTPUT.replace(
        "v1 scheme (JAR signing): true",
        "v1 scheme (JAR signing): false",
      ),
    ],
    [
      "v2 未验证",
      VALID_SIGNER_OUTPUT.replace(
        "v2 scheme (APK Signature Scheme v2): true",
        "v2 scheme (APK Signature Scheme v2): false",
      ),
    ],
    [
      "多签名者",
      VALID_SIGNER_OUTPUT.replace(
        "Number of signers: 1",
        "Number of signers: 2",
      ),
    ],
    [
      "错误证书",
      VALID_SIGNER_OUTPUT.replace(
        RELEASE_CERT_SHA256,
        VALID_SHA256,
      ),
    ],
  ])("拒绝 malformed apksigner 输出：%s", (_label, output) => {
    expect(() =>
      parseApkSignerOutput(
        output,
        RELEASE_CERT_SHA256,
      ),
    ).toThrow();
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

  it("只复制一次源 APK，并对同一 snapshot 做 aapt/apksigner/hash", async () => {
    const root = await makeTemporaryDirectory();
    const apkDirectory = path.join(root, "中文 路径");
    const stagingRoot = path.join(root, ".release", "dialer");
    const apkPath = path.join(apkDirectory, APK_INPUT_FILENAME);
    const apkBytes = Buffer.from(
      "synthetic-release-apk-for-snapshot-test",
    );
    await mkdir(apkDirectory, { recursive: true });
    await writeFile(apkPath, apkBytes);
    const snapshotPaths: string[] = [];
    const copySourceApk = vi.fn(copyFile);

    const result = await writeDialerReleaseManifest({
      apkPath,
      stagingRoot,
      releaseNotes: DEFAULT_RELEASE_NOTES,
      publishedAt: "2026-12-09T17:15:00+08:00",
      expectedCertificateSha256: RELEASE_CERT_SHA256,
      copySourceApk,
      readApkMetadata: async ({ apkPath: inspectedPath }) => {
        snapshotPaths.push(inspectedPath);
        return VALID_METADATA;
      },
      verifyApkSignature: async ({
        apkPath: verifiedPath,
        expectedCertificateSha256,
      }) => {
        snapshotPaths.push(verifiedPath);
        expect(expectedCertificateSha256).toBe(
          RELEASE_CERT_SHA256,
        );
        return VALID_SIGNATURE;
      },
      hashApk: async (hashedPath) => {
        snapshotPaths.push(hashedPath);
        return sha256(apkBytes);
      },
    });

    const sha256Value = sha256(apkBytes);
    const immutableDirectory = path.join(
      stagingRoot,
      "v4",
      sha256Value,
    );
    const immutableApkPath = path.join(
      immutableDirectory,
      APK_IMMUTABLE_FILENAME,
    );
    const immutableManifestPath = path.join(
      immutableDirectory,
      MANIFEST_IMMUTABLE_FILENAME,
    );
    const latestApkPath = path.join(
      stagingRoot,
      "latest",
      APK_LATEST_FILENAME,
    );
    const latestManifestPath = path.join(
      stagingRoot,
      "latest",
      MANIFEST_LATEST_FILENAME,
    );
    const expectedManifest = {
      versionCode: 4,
      versionName: "1.3",
      apkUrl: DIALER_RELEASE_APK_URL,
      sha256: sha256Value,
      minSupportedVersionCode: 4,
      publishedAt: "2026-12-09T09:15:00.000Z",
      releaseNotes: DEFAULT_RELEASE_NOTES,
    };

    expect(copySourceApk).toHaveBeenCalledTimes(1);
    expect(new Set(snapshotPaths).size).toBe(1);
    expect(snapshotPaths[0]).toMatch(
      /lawlink-dialer-snapshot-[^\\/]+[\\/]app-release\.apk$/,
    );
    expect(snapshotPaths[0]).not.toBe(apkPath);
    expect(result.snapshotPath).toBe(snapshotPaths[0]);
    expect(result.manifest).toEqual(expectedManifest);
    expect(result.immutableApkPath).toBe(immutableApkPath);
    expect(result.immutableManifestPath).toBe(
      immutableManifestPath,
    );
    expect(result.latestApkPath).toBe(latestApkPath);
    expect(result.latestManifestPath).toBe(latestManifestPath);
    await expect(readFile(immutableApkPath)).resolves.toEqual(apkBytes);
    await expect(readFile(latestApkPath)).resolves.toEqual(apkBytes);
    await expect(
      readFile(immutableManifestPath, "utf8").then(JSON.parse),
    ).resolves.toEqual(expectedManifest);
    await expect(
      readFile(latestManifestPath, "utf8").then(JSON.parse),
    ).resolves.toEqual(expectedManifest);
    expect(result.sha256).toBe(sha256Value);
    expect(await sha256File(latestApkPath)).toBe(sha256Value);
  });

  it("重复发布同一 snapshot 时保持不可变目录且原子刷新 latest", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    const stagingRoot = path.join(root, ".release", "dialer");
    const apkBytes = Buffer.from("repeatable-release-apk");
    await writeFile(apkPath, apkBytes);
    const options = {
      apkPath,
      stagingRoot,
      releaseNotes: DEFAULT_RELEASE_NOTES,
      publishedAt: VALID_MANIFEST.publishedAt,
      expectedCertificateSha256: RELEASE_CERT_SHA256,
      readApkMetadata: async () => VALID_METADATA,
      verifyApkSignature: async () => VALID_SIGNATURE,
    };

    const first = await writeDialerReleaseManifest(options);
    const immutableBefore = await readFile(
      first.immutableManifestPath,
    );
    const second = await writeDialerReleaseManifest({
      ...options,
      publishedAt: "2026-12-09T10:30:00.000Z",
    });

    expect(second.immutableManifestPath).toBe(
      first.immutableManifestPath,
    );
    expect(second.manifest).toEqual(first.manifest);
    await expect(
      readFile(second.immutableManifestPath),
    ).resolves.toEqual(immutableBefore);
    await expect(
      readFile(second.latestManifestPath, "utf8").then(JSON.parse),
    ).resolves.toEqual(second.manifest);
  });

  it("不可变 APK 被篡改后拒绝覆盖并报错", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    const stagingRoot = path.join(root, ".release", "dialer");
    await writeFile(apkPath, Buffer.from("immutable-release-apk"));
    const options = {
      apkPath,
      stagingRoot,
      releaseNotes: DEFAULT_RELEASE_NOTES,
      publishedAt: VALID_MANIFEST.publishedAt,
      expectedCertificateSha256: RELEASE_CERT_SHA256,
      readApkMetadata: async () => VALID_METADATA,
      verifyApkSignature: async () => VALID_SIGNATURE,
    };
    const first = await writeDialerReleaseManifest(options);
    await writeFile(first.immutableApkPath, "tampered");

    await expect(
      writeDialerReleaseManifest(options),
    ).rejects.toThrow(/immutable|SHA256/i);
    await expect(
      readFile(first.immutableApkPath, "utf8"),
    ).resolves.toBe("tampered");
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
        stagingRoot: path.join(root, "out"),
        releaseNotes: DEFAULT_RELEASE_NOTES,
        publishedAt: VALID_MANIFEST.publishedAt,
        expectedCertificateSha256: RELEASE_CERT_SHA256,
        readApkMetadata: async () => VALID_METADATA,
        verifyApkSignature: async () => VALID_SIGNATURE,
      }),
    ).rejects.toThrow(/APK/);
  });

  it("拒绝复制后大小不一致并保持无 latest 输出", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    const stagingRoot = path.join(root, "out");
    await writeFile(apkPath, Buffer.from("original-apk"));

    await expect(
      writeDialerReleaseManifest({
        apkPath,
        stagingRoot,
        releaseNotes: DEFAULT_RELEASE_NOTES,
        publishedAt: VALID_MANIFEST.publishedAt,
        expectedCertificateSha256: RELEASE_CERT_SHA256,
        readApkMetadata: async () => VALID_METADATA,
        verifyApkSignature: async () => VALID_SIGNATURE,
        copySourceApk: async (_source, destination) => {
          await writeFile(destination, "tampered-apk-with-new-size");
        },
      }),
    ).rejects.toThrow(/snapshot|APK|size/i);

    await expect(
      stat(
        path.join(stagingRoot, "latest", MANIFEST_LATEST_FILENAME),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("发布时间或迁移说明无效时不写入任何 staging 文件", async () => {
    const root = await makeTemporaryDirectory();
    const apkPath = path.join(root, APK_INPUT_FILENAME);
    await writeFile(apkPath, Buffer.from("valid-apk"));
    for (const [index, patch] of [
      { publishedAt: "not-a-date" },
      { releaseNotes: "普通更新说明，没有签名迁移要求。" },
    ].entries()) {
      const stagingRoot = path.join(root, `.release-${index}`);
      await expect(
        writeDialerReleaseManifest({
          apkPath,
          stagingRoot,
          releaseNotes: DEFAULT_RELEASE_NOTES,
          publishedAt: VALID_MANIFEST.publishedAt,
          expectedCertificateSha256: RELEASE_CERT_SHA256,
          readApkMetadata: async () => VALID_METADATA,
          verifyApkSignature: async () => VALID_SIGNATURE,
          ...patch,
        }),
      ).rejects.toThrow(/publishedAt|releaseNotes/);
      await expect(
        stat(
          path.join(stagingRoot, "latest", MANIFEST_LATEST_FILENAME),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("生成器只接受规范的固定发布清单", () => {
    expect(validateDialerReleaseManifest(VALID_MANIFEST)).toEqual(
      VALID_MANIFEST,
    );
  });

  it("默认 releaseNotes 明确要求卸载 1.2、安装 1.3 并重新绑定", () => {
    expect(validateReleaseNotes(DEFAULT_RELEASE_NOTES)).toBe(
      DEFAULT_RELEASE_NOTES,
    );
    for (const required of [
      "1.2",
      "调试签名",
      "卸载",
      "安装",
      "1.3",
      "正式签名",
      "重新扫码",
    ]) {
      expect(DEFAULT_RELEASE_NOTES).toContain(required);
    }
    for (const required of [
      "1.2",
      "卸载",
      "安装",
      "1.3",
      "正式签名",
      "重新扫码",
    ]) {
      expect(() =>
        validateReleaseNotes(
          DEFAULT_RELEASE_NOTES.split(required).join(""),
        ),
      ).toThrow(/releaseNotes/);
    }
    expect(() =>
      validateReleaseNotes("请直接覆盖安装 1.3。"),
    ).toThrow(/releaseNotes/);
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
    ["缺少迁移说明", { releaseNotes: "仅修复稳定性。" }],
  ])("拒绝 malformed manifest 字段：%s", (_label, patch) => {
    expect(() =>
      validateDialerReleaseManifest({
        ...VALID_MANIFEST,
        ...patch,
      }),
    ).toThrow();
  });
});
