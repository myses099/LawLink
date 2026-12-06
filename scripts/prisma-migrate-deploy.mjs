#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseUrlSecrets } from "./support/counter-test-runner.mjs";
import { redactDatabaseOutput } from "./support/redact-database-output.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const prismaCliEntry =
  process.env.PRISMA_MIGRATE_DEPLOY_CLI_ENTRY?.trim() ||
  path.join(
    repoRoot,
    "node_modules",
    "prisma",
    "build",
    "index.js",
  );
const knownSecrets = databaseUrlSecrets([
  process.env.DATABASE_URL ?? "",
  process.env.PGPASSWORD ?? "",
]);

function parseSchemaArgument(argv) {
  let schemaPath = "prisma/schema.prisma";
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--schema") {
      schemaPath = argv[index + 1] ?? "";
      index += 1;
    } else if (argument.startsWith("--schema=")) {
      schemaPath = argument.slice("--schema=".length);
    } else {
      throw new Error(`不支持的参数：${argument}`);
    }
  }
  if (!schemaPath) {
    throw new Error("--schema 不能为空");
  }
  return path.resolve(repoRoot, schemaPath);
}

function runPrisma(args, stdinText, childEnv = process.env) {
  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawn(process.execPath, [prismaCliEntry, ...args], {
      cwd: repoRoot,
      env: childEnv,
      stdio: [
        stdinText === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
      ],
      windowsHide: true,
    });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.once("error", fail);
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (stdout) {
        process.stdout.write(
          redactDatabaseOutput(stdout, knownSecrets),
        );
      }
      if (stderr) {
        process.stderr.write(
          redactDatabaseOutput(stderr, knownSecrets),
        );
      }
      if (signal) {
        reject(new Error(`Prisma 子进程被信号 ${signal} 终止`));
        return;
      }
      resolve(code ?? 1);
    });
    if (stdinText !== undefined && child.stdin) {
      child.stdin.once("error", fail);
      child.stdin.end(stdinText, "utf8");
    }
  });
}

async function runChecked(label, args, stdinText) {
  const code = await runPrisma(args, stdinText);
  if (code !== 0) {
    throw new Error(`${label} 退出码 ${code}`);
  }
}

function databaseUrlWithLockTimeout(rawUrl) {
  const url = new URL(rawUrl);
  const existingOptions = url.searchParams.get("options")?.trim();
  url.searchParams.set(
    "options",
    [existingOptions, "-c lock_timeout=5s"].filter(Boolean).join(" "),
  );
  return url.toString();
}

function concurrentIndexStatements(sql, fileName) {
  const withoutComments = sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");
  const statements = withoutComments
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  const lockTimeout = statements.some((statement) =>
    /^SET\s+lock_timeout\s*=\s*'5s'$/i.test(statement),
  );
  const indexes = statements.filter((statement) =>
    /^CREATE INDEX CONCURRENTLY IF NOT EXISTS\b/i.test(statement),
  );
  const unsupported = statements.filter(
    (statement) =>
      !/^SET\s+lock_timeout\s*=\s*'5s'$/i.test(statement) &&
      !/^CREATE INDEX CONCURRENTLY IF NOT EXISTS\b/i.test(statement),
  );
  if (!lockTimeout || indexes.length === 0 || unsupported.length > 0) {
    throw new Error(
      `${fileName} 必须只含 SET lock_timeout 与 CREATE INDEX CONCURRENTLY IF NOT EXISTS`,
    );
  }
  return indexes;
}

async function main() {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error("DATABASE_URL 未设置");
  }
  const schemaPath = parseSchemaArgument(process.argv.slice(2));
  const concurrentIndexDir = path.join(
    path.dirname(schemaPath),
    "concurrent-indexes",
  );
  const concurrentIndexEnv = {
    ...process.env,
    DATABASE_URL: databaseUrlWithLockTimeout(
      process.env.DATABASE_URL,
    ),
  };

  console.log("[prisma-migrate-deploy] applying Prisma migrations");
  await runChecked("Prisma migrate deploy", [
    "migrate",
    "deploy",
    `--schema=${schemaPath}`,
  ]);

  const entries = await readdir(concurrentIndexDir, {
    withFileTypes: true,
  });
  const indexFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
  if (indexFiles.length === 0) {
    throw new Error(`未找到并发索引 SQL：${concurrentIndexDir}`);
  }

  for (const fileName of indexFiles) {
    const filePath = path.join(concurrentIndexDir, fileName);
    const sql = await readFile(filePath, "utf8");
    const statements = concurrentIndexStatements(sql, fileName);
    console.log(
      `[prisma-migrate-deploy] applying concurrent indexes: ${fileName}`,
    );
    for (const [index, statement] of statements.entries()) {
      console.log(
        `[prisma-migrate-deploy] ${fileName} statement ${index + 1}/${statements.length}`,
      );
      const code = await runPrisma(
        [
          "db",
          "execute",
          "--stdin",
          `--schema=${schemaPath}`,
        ],
        `${statement};`,
        concurrentIndexEnv,
      );
      if (code !== 0) {
        throw new Error(
          `Prisma db execute ${fileName} statement ${index + 1} 退出码 ${code}`,
        );
      }
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(
    `[prisma-migrate-deploy] ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exitCode = 1;
}
