#!/usr/bin/env node

import { execFile } from "node:child_process";
import {
  createHash,
  randomUUID,
} from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const DIALER_RELEASE_PACKAGE_NAME =
  "cn.hlhlawyer.lawlink.dialer";
export const DIALER_RELEASE_VERSION_CODE = 5;
export const DIALER_RELEASE_VERSION_NAME = "1.4";
export const DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE = 4;
export const DIALER_RELEASE_APK_URL =
  "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk";
export const APK_INPUT_FILENAME = "app-release.apk";
export const APK_IMMUTABLE_FILENAME = "lawlink-dialer-v5.apk";
export const MANIFEST_IMMUTABLE_FILENAME =
  "lawlink-dialer-v5.json";
export const APK_LATEST_FILENAME =
  "lawlink-dialer-latest.apk";
export const MANIFEST_LATEST_FILENAME =
  "lawlink-dialer-latest.json";
export const RELEASE_CERT_SHA256_PATH = path.join(
  repoRoot,
  "android",
  "release-cert-sha256.txt",
);
export const DEFAULT_RELEASE_NOTES =
  "重要：旧 1.2 调试签名版不能覆盖安装。请先卸载旧版，再安装 1.4 正式签名版并重新扫码绑定。1.3 用户可在线更新；本版修复扫码绑定时相机预览白屏。";

const RELEASE_NOTES_REQUIRED_TERMS = [
  "1.2",
  "调试签名",
  "卸载",
  "安装",
  DIALER_RELEASE_VERSION_NAME,
  "正式签名",
  "重新扫码",
];
const MAX_RELEASE_NOTES_LENGTH = 4_000;
const MAX_VERSION_NAME_LENGTH = 64;
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MANIFEST_FIELDS = [
  "versionCode",
  "versionName",
  "apkUrl",
  "sha256",
  "minSupportedVersionCode",
  "publishedAt",
  "releaseNotes",
];

export class DialerReleaseManifestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DialerReleaseManifestError";
    this.code = code;
  }
}

function invalid(code, message) {
  throw new DialerReleaseManifestError(code, message);
}

function aaptValue(packageLine, key) {
  const match = packageLine.match(
    new RegExp(`(?:^|\\s)${key}='([^']*)'`),
  );
  return match?.[1] ?? null;
}

export function parseAaptBadging(output) {
  if (typeof output !== "string" || !output.trim()) {
    invalid("INVALID_AAPT_OUTPUT", "aapt 输出为空");
  }
  if (Buffer.byteLength(output, "utf8") > MAX_TOOL_OUTPUT_BYTES) {
    invalid("INVALID_AAPT_OUTPUT", "aapt 输出超过安全大小限制");
  }
  const packageLine = output
    .split(/\r?\n/)
    .find((line) => line.startsWith("package:"));
  if (!packageLine) {
    invalid("INVALID_APK_METADATA", "aapt 输出缺少 package 元数据");
  }

  const packageName = aaptValue(packageLine, "name");
  const versionCodeText = aaptValue(packageLine, "versionCode");
  const versionName = aaptValue(packageLine, "versionName");
  if (!packageName || !versionCodeText || !versionName) {
    invalid(
      "INVALID_APK_METADATA",
      "aapt 输出缺少 package/version 字段",
    );
  }
  if (!/^[1-9]\d*$/.test(versionCodeText)) {
    invalid("INVALID_APK_METADATA", "versionCode 不是正整数");
  }
  const versionCode = Number(versionCodeText);
  if (!Number.isSafeInteger(versionCode)) {
    invalid("INVALID_APK_METADATA", "versionCode 超出安全整数范围");
  }
  if (
    !versionName.trim() ||
    versionName.trim().length > MAX_VERSION_NAME_LENGTH
  ) {
    invalid("INVALID_APK_METADATA", "versionName 不合法");
  }

  return {
    packageName,
    versionCode,
    versionName: versionName.trim(),
    debuggable: /(?:^|\r?\n)application-debuggable(?:\r?\n|$)/.test(
      output,
    ),
  };
}

export function validateReleaseApkMetadata({
  filename,
  metadata,
}) {
  if (path.basename(String(filename ?? "")) !== APK_INPUT_FILENAME) {
    invalid(
      "NON_RELEASE_APK_FILENAME",
      `APK 文件名必须是 ${APK_INPUT_FILENAME}`,
    );
  }
  if (!metadata || typeof metadata !== "object") {
    invalid("INVALID_APK_METADATA", "APK 元数据缺失");
  }
  if (metadata.debuggable !== false) {
    invalid("NON_RELEASE_APK", "拒绝 debug 或未知构建类型的 APK");
  }
  if (metadata.packageName !== DIALER_RELEASE_PACKAGE_NAME) {
    invalid("INVALID_APK_METADATA", "APK applicationId 不匹配");
  }
  if (metadata.versionCode !== DIALER_RELEASE_VERSION_CODE) {
    invalid("INVALID_APK_METADATA", "APK versionCode 不匹配");
  }
  if (metadata.versionName !== DIALER_RELEASE_VERSION_NAME) {
    invalid("INVALID_APK_METADATA", "APK versionName 不匹配");
  }
  return Object.freeze({
    packageName: metadata.packageName,
    versionCode: metadata.versionCode,
    versionName: metadata.versionName,
    debuggable: false,
  });
}

export function parseApkSignerOutput(
  output,
  expectedCertificateSha256,
) {
  if (typeof output !== "string" || !output.trim()) {
    invalid("INVALID_APK_SIGNATURE", "apksigner 输出为空");
  }
  if (Buffer.byteLength(output, "utf8") > MAX_TOOL_OUTPUT_BYTES) {
    invalid(
      "INVALID_APK_SIGNATURE",
      "apksigner 输出超过安全大小限制",
    );
  }
  const expected =
    typeof expectedCertificateSha256 === "string"
      ? expectedCertificateSha256.trim().toLowerCase()
      : "";
  if (!SHA256_PATTERN.test(expected)) {
    invalid(
      "INVALID_EXPECTED_CERTIFICATE",
      "预期 release 证书 SHA256 不合法",
    );
  }
  const v1Verified =
    /Verified using v1 scheme[^:]*:\s*true/i.test(output);
  const v2Verified =
    /Verified using v2 scheme[^:]*:\s*true/i.test(output);
  const signerCountMatch = output.match(
    /Number of signers:\s*(\d+)/i,
  );
  const signerCount = signerCountMatch
    ? Number(signerCountMatch[1])
    : 0;
  const certificateMatch = output.match(
    /Signer #1 certificate SHA-256 digest:\s*([0-9a-f:]+)/i,
  );
  const certificateSha256 = certificateMatch
    ? certificateMatch[1].replaceAll(":", "").toLowerCase()
    : "";

  if (
    !v1Verified ||
    !v2Verified ||
    signerCount !== 1 ||
    certificateSha256 !== expected
  ) {
    invalid(
      "INVALID_APK_SIGNATURE",
      "APK 签名方案、签名者数量或证书不匹配",
    );
  }
  return Object.freeze({
    certificateSha256,
    v1Verified,
    v2Verified,
    signerCount,
  });
}

function normalizePublishedAt(value) {
  if (
    typeof value !== "string" ||
    !ISO_TIMESTAMP_PATTERN.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    invalid(
      "INVALID_PUBLISHED_AT",
      "publishedAt 必须是带时区的 ISO-8601 时间",
    );
  }
  return new Date(value).toISOString();
}

export function validateReleaseNotes(value) {
  if (typeof value !== "string") {
    invalid("INVALID_RELEASE_NOTES", "releaseNotes 必须是字符串");
  }
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > MAX_RELEASE_NOTES_LENGTH
  ) {
    invalid("INVALID_RELEASE_NOTES", "releaseNotes 长度不合法");
  }
  if (
    RELEASE_NOTES_REQUIRED_TERMS.some(
      (term) => !normalized.includes(term),
    )
  ) {
    invalid(
      "INVALID_RELEASE_NOTES",
      `releaseNotes 必须说明旧 1.2 调试签名需要卸载、安装 ${DIALER_RELEASE_VERSION_NAME} 并重新扫码`,
    );
  }
  return normalized;
}

export function validateDialerReleaseManifest(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    invalid("INVALID_MANIFEST", "发布清单必须是对象");
  }
  const actualFields = Object.keys(raw).sort();
  const expectedFields = [...MANIFEST_FIELDS].sort();
  if (
    actualFields.length !== expectedFields.length ||
    actualFields.some(
      (field, index) => field !== expectedFields[index],
    )
  ) {
    invalid(
      "INVALID_MANIFEST",
      "发布清单必须且只能包含固定 schema 字段",
    );
  }
  if (raw.versionCode !== DIALER_RELEASE_VERSION_CODE) {
    invalid(
      "INVALID_VERSION_CODE",
      `versionCode 必须为 ${DIALER_RELEASE_VERSION_CODE}`,
    );
  }
  if (raw.versionName !== DIALER_RELEASE_VERSION_NAME) {
    invalid(
      "INVALID_VERSION_NAME",
      `versionName 必须为 ${DIALER_RELEASE_VERSION_NAME}`,
    );
  }
  if (
    typeof raw.apkUrl !== "string" ||
    raw.apkUrl !== DIALER_RELEASE_APK_URL
  ) {
    invalid("INVALID_APK_URL", "apkUrl 必须是固定正式站地址");
  }
  if (
    typeof raw.sha256 !== "string" ||
    !SHA256_PATTERN.test(raw.sha256)
  ) {
    invalid("INVALID_SHA256", "sha256 必须是 64 位小写十六进制");
  }
  if (
    raw.minSupportedVersionCode !==
    DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE
  ) {
    invalid(
      "INVALID_MIN_SUPPORTED_VERSION_CODE",
      "minSupportedVersionCode 必须为 4",
    );
  }
  const publishedAt = normalizePublishedAt(raw.publishedAt);
  const releaseNotes = validateReleaseNotes(raw.releaseNotes);

  return Object.freeze({
    versionCode: DIALER_RELEASE_VERSION_CODE,
    versionName: DIALER_RELEASE_VERSION_NAME,
    apkUrl: DIALER_RELEASE_APK_URL,
    sha256: raw.sha256,
    minSupportedVersionCode:
      DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE,
    publishedAt,
    releaseNotes,
  });
}

async function assertCallerApk(apkPath) {
  if (path.basename(apkPath) !== APK_INPUT_FILENAME) {
    invalid(
      "NON_RELEASE_APK_FILENAME",
      `APK 文件名必须是 ${APK_INPUT_FILENAME}`,
    );
  }
  let apkStat;
  try {
    apkStat = await stat(apkPath);
  } catch {
    invalid("APK_NOT_FOUND", "caller APK 不存在");
  }
  if (!apkStat.isFile() || apkStat.size <= 0) {
    invalid("INVALID_APK", "caller APK 必须是大于 0 字节的普通文件");
  }
  return apkStat.size;
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function syncFile(filePath) {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directoryPath) {
  let handle;
  try {
    handle = await open(directoryPath, "r");
    await handle.sync();
  } catch {
    // Directory fsync is not available on every supported platform.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function copyFileWithSync(
  sourcePath,
  destinationPath,
  copyImpl,
) {
  await copyImpl(sourcePath, destinationPath);
  await syncFile(destinationPath);
}

async function atomicCopy(
  sourcePath,
  destinationPath,
  copyImpl = copyFile,
) {
  const temporaryPath = `${destinationPath}.${randomUUID()}.tmp`;
  try {
    await copyFileWithSync(
      sourcePath,
      temporaryPath,
      copyImpl,
    );
    await rename(temporaryPath, destinationPath);
    await syncDirectory(path.dirname(destinationPath));
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function atomicWrite(filePath, contents) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, filePath);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function resolveSdkTool({
  explicitPath,
  environmentName,
  toolName,
}) {
  const candidates = [];
  if (explicitPath) {
    candidates.push(explicitPath);
  } else if (process.env[environmentName]?.trim()) {
    candidates.push(process.env[environmentName].trim());
  } else {
    const sdkRoots = [
      process.env.ANDROID_HOME,
      process.env.ANDROID_SDK_ROOT,
    ].filter(Boolean);
    for (const sdkRoot of new Set(sdkRoots)) {
      const buildToolsRoot = path.join(sdkRoot, "build-tools");
      try {
        const versions = await readdir(buildToolsRoot, {
          withFileTypes: true,
        });
        versions
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort((left, right) =>
            right.localeCompare(left, undefined, { numeric: true }),
          )
          .forEach((version) => {
            const extension =
              process.platform === "win32" && toolName === "apksigner"
                ? ".bat"
                : process.platform === "win32"
                  ? ".exe"
                  : "";
            candidates.push(
              path.join(
                buildToolsRoot,
                version,
                `${toolName}${extension}`,
              ),
            );
          });
      } catch {
        // Try the next configured Android SDK root.
      }
    }
  }

  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    try {
      if ((await stat(absolute)).isFile()) return absolute;
    } catch {
      // Keep searching without exposing command-line paths in errors.
    }
  }
  invalid(
    "TOOL_NOT_FOUND",
    `找不到 ${toolName}，请通过参数、环境变量或 Android SDK 提供`,
  );
}

async function runTool(executable, args) {
  const options = {
    encoding: "utf8",
    maxBuffer: MAX_TOOL_OUTPUT_BYTES,
    windowsHide: true,
  };
  if (
    process.platform === "win32" &&
    /\.(?:bat|cmd)$/i.test(executable)
  ) {
    const command = [
      `"${executable}"`,
      ...args.map((argument) => `"${argument}"`),
    ].join(" ");
    return execFileAsync(
      process.env.ComSpec || "cmd.exe",
      ["/d", "/s", "/c", `"${command}"`],
      options,
    );
  }
  return execFileAsync(executable, args, options);
}

async function readExpectedCertificateSha256() {
  let contents;
  try {
    contents = await readFile(RELEASE_CERT_SHA256_PATH, "utf8");
  } catch {
    invalid(
      "INVALID_EXPECTED_CERTIFICATE",
      "android/release-cert-sha256.txt 缺失",
    );
  }
  const expected = contents.trim().toLowerCase();
  if (!SHA256_PATTERN.test(expected)) {
    invalid(
      "INVALID_EXPECTED_CERTIFICATE",
      "android/release-cert-sha256.txt 必须是 64 位小写十六进制",
    );
  }
  return expected;
}

async function readApkMetadataWithAapt({
  apkPath,
  aaptPath,
}) {
  const resolvedAapt = await resolveSdkTool({
    explicitPath: aaptPath,
    environmentName: "AAPT",
    toolName: "aapt",
  });
  let stdout;
  try {
    const result = await runTool(resolvedAapt, [
      "dump",
      "badging",
      apkPath,
    ]);
    stdout = result.stdout;
  } catch {
    invalid("AAPT_FAILED", "aapt 无法读取 APK 元数据");
  }
  return parseAaptBadging(stdout);
}

async function verifyApkSignatureWithApksigner({
  apkPath,
  apksignerPath,
  expectedCertificateSha256,
}) {
  const resolvedApksigner = await resolveSdkTool({
    explicitPath: apksignerPath,
    environmentName: "APKSIGNER",
    toolName: "apksigner",
  });
  let executable = resolvedApksigner;
  let prefixArguments = [];
  if (
    process.platform === "win32" &&
    /\.bat$/i.test(resolvedApksigner)
  ) {
    const buildToolsDirectory = path.dirname(resolvedApksigner);
    const apksignerJarCandidates = [
      path.join(buildToolsDirectory, "apksigner.jar"),
      path.join(
        buildToolsDirectory,
        "lib",
        "apksigner.jar",
      ),
    ];
    let apksignerJar = "";
    for (const candidate of apksignerJarCandidates) {
      try {
        if ((await stat(candidate)).isFile()) {
          apksignerJar = candidate;
          break;
        }
      } catch {
        // Try the next standard Android build-tools layout.
      }
    }
    if (!apksignerJar) {
      invalid("TOOL_NOT_FOUND", "apksigner.jar 缺失");
    }
    const javaHome = process.env.JAVA_HOME?.trim();
    executable = javaHome
      ? path.join(javaHome, "bin", "java.exe")
      : "java.exe";
    prefixArguments = [
      "-Xmx1024M",
      "-Xss1m",
      "-jar",
      apksignerJar,
    ];
  }
  let output;
  try {
    const result = await runTool(executable, [
      ...prefixArguments,
      "verify",
      "--verbose",
      "--print-certs",
      apkPath,
    ]);
    output = `${result.stdout}\n${result.stderr}`;
  } catch {
    invalid("INVALID_APK_SIGNATURE", "apksigner 验证失败");
  }
  return parseApkSignerOutput(
    output,
    expectedCertificateSha256,
  );
}

async function verifyImmutableApk({
  immutableApkPath,
  snapshotSha256,
}) {
  let immutableStat;
  try {
    immutableStat = await stat(immutableApkPath);
  } catch {
    return false;
  }
  if (!immutableStat.isFile()) {
    invalid("IMMUTABLE_RELEASE_CONFLICT", "不可变 APK 路径不是文件");
  }
  const immutableSha256 = await sha256File(immutableApkPath);
  if (immutableSha256 !== snapshotSha256) {
    invalid(
      "IMMUTABLE_RELEASE_CONFLICT",
      "不可变 APK SHA256 与 snapshot 不一致",
    );
  }
  return true;
}

async function writeImmutableManifest({
  manifestPath,
  manifestBytes,
  expectedManifest,
}) {
  try {
    const existing = await readFile(manifestPath, "utf8");
    const parsed = JSON.parse(existing);
    const validated = validateDialerReleaseManifest(parsed);
    if (validated.sha256 !== expectedManifest.sha256) {
      invalid(
        "IMMUTABLE_RELEASE_CONFLICT",
        "不可变 release 清单 SHA256 不一致",
      );
    }
    return validated;
  } catch (error) {
    if (
      !error ||
      typeof error !== "object" ||
      error.code !== "ENOENT"
    ) {
      if (error instanceof DialerReleaseManifestError) throw error;
      invalid(
        "IMMUTABLE_RELEASE_CONFLICT",
        "不可变 release 清单无效",
      );
    }
  }
  await atomicWrite(manifestPath, manifestBytes);
  return expectedManifest;
}

export async function writeDialerReleaseManifest({
  apkPath,
  stagingRoot,
  releaseNotes = DEFAULT_RELEASE_NOTES,
  publishedAt = new Date().toISOString(),
  aaptPath,
  apksignerPath,
  expectedCertificateSha256,
  readApkMetadata = readApkMetadataWithAapt,
  verifyApkSignature = verifyApkSignatureWithApksigner,
  copySourceApk = copyFile,
  copySnapshotApk = copyFile,
  hashApk = sha256File,
}) {
  if (!apkPath || !stagingRoot) {
    invalid(
      "INVALID_ARGUMENTS",
      "必须同时提供 apkPath 与 stagingRoot",
    );
  }
  for (const [name, value] of Object.entries({
    readApkMetadata,
    verifyApkSignature,
    copySourceApk,
    copySnapshotApk,
    hashApk,
  })) {
    if (typeof value !== "function") {
      invalid("INVALID_ARGUMENTS", `${name} 必须是函数`);
    }
  }

  const resolvedApkPath = path.resolve(String(apkPath));
  const resolvedStagingRoot = path.resolve(String(stagingRoot));
  const callerSize = await assertCallerApk(resolvedApkPath);
  const certificateSha256 =
    expectedCertificateSha256 ??
    (await readExpectedCertificateSha256());
  if (!SHA256_PATTERN.test(String(certificateSha256).toLowerCase())) {
    invalid(
      "INVALID_EXPECTED_CERTIFICATE",
      "预期 release 证书 SHA256 不合法",
    );
  }
  const expectedCert = String(certificateSha256).toLowerCase();
  const snapshotDirectory = await mkdtemp(
    path.join(tmpdir(), "lawlink-dialer-snapshot-"),
  );
  const snapshotPath = path.join(
    snapshotDirectory,
    APK_INPUT_FILENAME,
  );
  try {
    await copyFileWithSync(
      resolvedApkPath,
      snapshotPath,
      copySourceApk,
    );
    const snapshotStat = await stat(snapshotPath);
    if (!snapshotStat.isFile() || snapshotStat.size !== callerSize) {
      invalid(
        "INVALID_APK",
        "snapshot APK 与 caller APK 大小不一致",
      );
    }
    const snapshotSha256 = await hashApk(snapshotPath);
    if (!SHA256_PATTERN.test(snapshotSha256)) {
      invalid("INVALID_SHA256", "无法计算有效的 snapshot SHA256");
    }
    const metadata = validateReleaseApkMetadata({
      filename: path.basename(snapshotPath),
      metadata: await readApkMetadata({
        apkPath: snapshotPath,
        aaptPath,
      }),
    });
    await verifyApkSignature({
      apkPath: snapshotPath,
      apksignerPath,
      expectedCertificateSha256: expectedCert,
    });
    const manifest = validateDialerReleaseManifest({
      versionCode: metadata.versionCode,
      versionName: metadata.versionName,
      apkUrl: DIALER_RELEASE_APK_URL,
      sha256: snapshotSha256,
      minSupportedVersionCode:
        DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE,
      publishedAt,
      releaseNotes,
    });
    const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`;
    const immutableDirectory = path.join(
      resolvedStagingRoot,
      `v${DIALER_RELEASE_VERSION_CODE}`,
      snapshotSha256,
    );
    const immutableApkPath = path.join(
      immutableDirectory,
      APK_IMMUTABLE_FILENAME,
    );
    const immutableManifestPath = path.join(
      immutableDirectory,
      MANIFEST_IMMUTABLE_FILENAME,
    );
    const latestDirectory = path.join(
      resolvedStagingRoot,
      "latest",
    );
    const latestApkPath = path.join(
      latestDirectory,
      APK_LATEST_FILENAME,
    );
    const latestManifestPath = path.join(
      latestDirectory,
      MANIFEST_LATEST_FILENAME,
    );

    await mkdir(immutableDirectory, { recursive: true });
    if (
      !(await verifyImmutableApk({
        immutableApkPath,
        snapshotSha256,
      }))
    ) {
      await atomicCopy(
        snapshotPath,
        immutableApkPath,
        copySnapshotApk,
      );
    }
    const canonicalManifest = await writeImmutableManifest({
      manifestPath: immutableManifestPath,
      manifestBytes,
      expectedManifest: manifest,
    });
    const canonicalManifestBytes =
      `${JSON.stringify(canonicalManifest, null, 2)}\n`;

    await mkdir(latestDirectory, { recursive: true });
    await atomicCopy(
      snapshotPath,
      latestApkPath,
      copySnapshotApk,
    );
    await atomicWrite(latestManifestPath, canonicalManifestBytes);

    return {
      snapshotPath,
      immutableApkPath,
      immutableManifestPath,
      latestApkPath,
      latestManifestPath,
      apkPath: latestApkPath,
      manifestPath: latestManifestPath,
      manifest: canonicalManifest,
      size: snapshotStat.size,
      sha256: snapshotSha256,
      certificateSha256: expectedCert,
    };
  } finally {
    await rm(snapshotDirectory, {
      recursive: true,
      force: true,
    });
  }
}

function parseArguments(argv) {
  const options = {
    apkPath: "",
    stagingRoot: path.join(repoRoot, ".release", "dialer"),
    releaseNotes: DEFAULT_RELEASE_NOTES,
    publishedAt: new Date().toISOString(),
    aaptPath: "",
    apksignerPath: "",
    help: false,
  };
  const valueFlags = new Map([
    ["--apk", "apkPath"],
    ["--staging-root", "stagingRoot"],
    ["--output-dir", "stagingRoot"],
    ["--release-notes", "releaseNotes"],
    ["--published-at", "publishedAt"],
    ["--aapt", "aaptPath"],
    ["--apksigner", "apksignerPath"],
  ]);
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    const flag = argument.split("=", 1)[0];
    const optionName = valueFlags.get(flag);
    if (optionName) {
      const value = argument.includes("=")
        ? argument.slice(argument.indexOf("=") + 1)
        : argv[++index];
      if (!value) {
        invalid("INVALID_ARGUMENTS", `${flag} 缺少值`);
      }
      options[optionName] = value;
      continue;
    }
    if (argument.startsWith("-")) {
      invalid("INVALID_ARGUMENTS", `不支持的参数：${argument}`);
    }
    positional.push(argument);
  }

  if (!options.apkPath && positional.length === 1) {
    options.apkPath = positional[0];
  } else if (positional.length > 0) {
    invalid("INVALID_ARGUMENTS", "只允许一个位置参数作为 APK 路径");
  }
  if (!options.help && !options.apkPath) {
    invalid("INVALID_ARGUMENTS", "缺少 --apk");
  }
  return options;
}

function printHelp() {
  console.log(`用法:
  node scripts/write-dialer-release-manifest.mjs --apk <app-release.apk> [选项]

选项:
  --staging-root <目录>     默认 .release/dialer
  --release-notes <文本>    必须包含 1.2 调试签名迁移说明
  --published-at <ISO>      带时区的发布时间，默认当前时间
  --aapt <路径>             aapt 可执行文件
  --apksigner <路径>        apksigner 可执行文件
  --help                    显示帮助

脚本只生成本地 staging 文件，不上传公网。`);
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const result = await writeDialerReleaseManifest(options);
  console.log(`Immutable APK: ${result.immutableApkPath}`);
  console.log(`Immutable manifest: ${result.immutableManifestPath}`);
  console.log(`Latest APK: ${result.latestApkPath}`);
  console.log(`Latest manifest: ${result.latestManifestPath}`);
  console.log(`Size: ${result.size}`);
  console.log(`SHA256: ${result.sha256}`);
  console.log(`Certificate SHA256: ${result.certificateSha256}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href ===
    import.meta.url;

if (isMain) {
  main().catch((error) => {
    console.error(
      `Dialer release manifest failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    process.exitCode = 1;
  });
}
