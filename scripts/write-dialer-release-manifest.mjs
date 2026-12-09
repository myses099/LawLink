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
  readdir,
  rename,
  rm,
  stat,
  writeFile,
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
export const DIALER_RELEASE_VERSION_CODE = 4;
export const DIALER_RELEASE_VERSION_NAME = "1.3";
export const DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE = 4;
export const DIALER_RELEASE_APK_URL =
  "https://lawlink.hlhlawyer.cn/downloads/lawlink-dialer-latest.apk";
export const APK_INPUT_FILENAME = "app-release.apk";
export const APK_STAGED_FILENAME =
  "lawlink-dialer-latest.apk";
export const MANIFEST_STAGED_FILENAME =
  "lawlink-dialer-latest.json";

const DEFAULT_RELEASE_NOTES =
  "LawLink 外呼 1.3：正式签名、在线更新与拨号稳定性修复。";
const MAX_RELEASE_NOTES_LENGTH = 4_000;
const MAX_VERSION_NAME_LENGTH = 64;
const MAX_AAPT_OUTPUT_BYTES = 1024 * 1024;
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
  if (Buffer.byteLength(output, "utf8") > MAX_AAPT_OUTPUT_BYTES) {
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

function validateReleaseNotes(value) {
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
    invalid("INVALID_VERSION_CODE", "versionCode 必须为 4");
  }
  if (raw.versionName !== DIALER_RELEASE_VERSION_NAME) {
    invalid("INVALID_VERSION_NAME", "versionName 必须为 1.3");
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

async function resolveAaptPath(explicitAaptPath) {
  const candidates = [];
  if (explicitAaptPath) {
    candidates.push(explicitAaptPath);
  } else if (process.env.AAPT?.trim()) {
    candidates.push(process.env.AAPT.trim());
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
            candidates.push(
              path.join(
                buildToolsRoot,
                version,
                process.platform === "win32" ? "aapt.exe" : "aapt",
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
    "AAPT_NOT_FOUND",
    "找不到 aapt，请通过 --aapt、AAPT 或 Android SDK 环境变量提供",
  );
}

async function readApkMetadataWithAapt({
  apkPath,
  aaptPath,
}) {
  const resolvedAapt = await resolveAaptPath(aaptPath);
  const temporaryDirectory = await mkdtemp(
    path.join(tmpdir(), "lawlink-dialer-aapt-"),
  );
  const temporaryApk = path.join(
    temporaryDirectory,
    APK_INPUT_FILENAME,
  );
  try {
    await copyFile(apkPath, temporaryApk);
    const { stdout, stderr } = await execFileAsync(
      resolvedAapt,
      ["dump", "badging", temporaryApk],
      {
        encoding: "utf8",
        maxBuffer: MAX_AAPT_OUTPUT_BYTES,
        windowsHide: true,
      },
    );
    if (stderr?.trim()) {
      invalid("AAPT_FAILED", "aapt 返回了错误输出");
    }
    return parseAaptBadging(stdout);
  } catch (error) {
    if (error instanceof DialerReleaseManifestError) throw error;
    invalid("AAPT_FAILED", "aapt 无法读取 APK 元数据");
  } finally {
    await rm(temporaryDirectory, {
      recursive: true,
      force: true,
    });
  }
}

async function writeFileAtomically(filePath, contents) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, contents);
    await rm(filePath, { force: true });
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export async function writeDialerReleaseManifest({
  apkPath,
  outputDir,
  releaseNotes = DEFAULT_RELEASE_NOTES,
  publishedAt = new Date().toISOString(),
  aaptPath,
  readApkMetadata = readApkMetadataWithAapt,
  copyApk = copyFile,
}) {
  const resolvedApkPath = path.resolve(String(apkPath ?? ""));
  const resolvedOutputDir = path.resolve(String(outputDir ?? ""));
  if (!apkPath || !outputDir) {
    invalid(
      "INVALID_ARGUMENTS",
      "必须同时提供 apkPath 与 outputDir",
    );
  }
  if (typeof readApkMetadata !== "function") {
    invalid("INVALID_ARGUMENTS", "readApkMetadata 必须是函数");
  }
  if (typeof copyApk !== "function") {
    invalid("INVALID_ARGUMENTS", "copyApk 必须是函数");
  }

  const size = await assertCallerApk(resolvedApkPath);
  const metadata = validateReleaseApkMetadata({
    filename: path.basename(resolvedApkPath),
    metadata: await readApkMetadata({
      apkPath: resolvedApkPath,
      aaptPath,
    }),
  });
  const inputSha256 = await sha256File(resolvedApkPath);
  if (!SHA256_PATTERN.test(inputSha256)) {
    invalid("INVALID_SHA256", "无法计算有效的 APK SHA256");
  }
  const manifest = validateDialerReleaseManifest({
    versionCode: metadata.versionCode,
    versionName: metadata.versionName,
    apkUrl: DIALER_RELEASE_APK_URL,
    sha256: inputSha256,
    minSupportedVersionCode:
      DIALER_RELEASE_MIN_SUPPORTED_VERSION_CODE,
    publishedAt,
    releaseNotes,
  });

  await mkdir(resolvedOutputDir, { recursive: true });
  const stagedApkPath = path.join(
    resolvedOutputDir,
    APK_STAGED_FILENAME,
  );
  const manifestPath = path.join(
    resolvedOutputDir,
    MANIFEST_STAGED_FILENAME,
  );
  if (path.resolve(stagedApkPath) === resolvedApkPath) {
    invalid("INVALID_ARGUMENTS", "caller APK 不能与 staging 目标相同");
  }

  const temporaryApkPath = `${stagedApkPath}.${randomUUID()}.tmp`;
  try {
    await copyApk(resolvedApkPath, temporaryApkPath);
    const copiedSha256 = await sha256File(temporaryApkPath);
    if (copiedSha256 !== inputSha256) {
      invalid(
        "SHA256_MISMATCH",
        "复制后的 APK SHA256 与 caller APK 不一致",
      );
    }
    await rm(stagedApkPath, { force: true });
    await rename(temporaryApkPath, stagedApkPath);
  } catch (error) {
    await rm(temporaryApkPath, { force: true });
    throw error;
  }

  await writeFileAtomically(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  return {
    apkPath: stagedApkPath,
    manifestPath,
    manifest,
    size,
    sha256: inputSha256,
  };
}

function parseArguments(argv) {
  const options = {
    apkPath: "",
    outputDir: path.join(
      repoRoot,
      ".release",
      "dialer",
      "latest",
    ),
    releaseNotes: DEFAULT_RELEASE_NOTES,
    publishedAt: new Date().toISOString(),
    aaptPath: "",
    help: false,
  };
  const valueFlags = new Map([
    ["--apk", "apkPath"],
    ["--output-dir", "outputDir"],
    ["--release-notes", "releaseNotes"],
    ["--published-at", "publishedAt"],
    ["--aapt", "aaptPath"],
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
  --output-dir <目录>       默认 .release/dialer/latest
  --release-notes <文本>    更新说明
  --published-at <ISO>      带时区的发布时间，默认当前时间
  --aapt <路径>             aapt 可执行文件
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
  console.log(`APK: ${result.apkPath}`);
  console.log(`Manifest: ${result.manifestPath}`);
  console.log(`Size: ${result.size}`);
  console.log(`SHA256: ${result.sha256}`);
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
