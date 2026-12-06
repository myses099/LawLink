#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import prismaPackage from "@prisma/client";
import { databaseUrlSecrets } from "./support/counter-test-runner.mjs";
import { redactDatabaseOutput } from "./support/redact-database-output.mjs";

const { PrismaClient } = prismaPackage;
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
const INDEX_STATE_SQL = `
  SELECT
    index_ns.nspname AS "schemaName",
    current_schema() AS "currentSchema",
    table_class.relname AS "tableName",
    index_class.relname AS "indexName",
    index_catalog.indisvalid AS "indisvalid",
    index_catalog.indisready AS "indisready",
    index_catalog.indisunique AS "indisunique",
    index_catalog.indnkeyatts::int AS "keyCount",
    access_method.amname AS "accessMethod",
    ARRAY(
      SELECT pg_get_indexdef(
        index_catalog.indexrelid,
        key_position,
        true
      )
      FROM generate_series(
        1,
        index_catalog.indnkeyatts
      ) AS key_position
      ORDER BY key_position
    ) AS "keyDefinitions",
    pg_get_expr(
      index_catalog.indpred,
      index_catalog.indrelid
    ) AS "predicate"
  FROM pg_catalog.pg_class AS index_class
  INNER JOIN pg_catalog.pg_namespace AS index_ns
    ON index_ns.oid = index_class.relnamespace
  INNER JOIN pg_catalog.pg_index AS index_catalog
    ON index_catalog.indexrelid = index_class.oid
  INNER JOIN pg_catalog.pg_class AS table_class
    ON table_class.oid = index_catalog.indrelid
  INNER JOIN pg_catalog.pg_am AS access_method
    ON access_method.oid = index_class.relam
  WHERE index_ns.nspname = current_schema()
    AND index_class.relname = $1
  LIMIT 2
`;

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

export function parseConcurrentIndexStatements(sql, fileName) {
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
  const definitions = [];
  const unsupported = [];
  for (const statement of statements) {
    if (/^SET\s+lock_timeout\s*=\s*'5s'$/i.test(statement)) {
      continue;
    }
    const match = statement.match(
      /^CREATE INDEX CONCURRENTLY IF NOT EXISTS\s+"([^"]+)"\s+ON\s+"([^"]+)"\s*\(([\s\S]+)\)$/i,
    );
    if (!match) {
      unsupported.push(statement);
      continue;
    }
    const columns = match[3].split(",").map((column) => column.trim());
    if (
      columns.length === 0 ||
      columns.some((column) => !/^"[^"]+"$/.test(column))
    ) {
      unsupported.push(statement);
      continue;
    }
    definitions.push({
      indexName: match[1],
      schemaName: null,
      tableName: match[2],
      columns: columns.map((column) => column.slice(1, -1)),
      statement,
    });
  }
  if (!lockTimeout || definitions.length === 0 || unsupported.length > 0) {
    throw new Error(
      `${fileName} 必须只含 SET lock_timeout 与 CREATE INDEX CONCURRENTLY IF NOT EXISTS`,
    );
  }
  return definitions;
}

function quoteSqlIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function normalizedKeyDefinition(value) {
  const text = String(value).trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/""/g, '"');
  }
  return text;
}

export function indexDefinitionMatches(row, definition) {
  return Boolean(
    row &&
      row.schemaName === row.currentSchema &&
      row.tableName === definition.tableName &&
      row.indexName === definition.indexName &&
      row.indisunique === false &&
      row.keyCount === definition.columns.length &&
      row.accessMethod === "btree" &&
      row.predicate == null &&
      Array.isArray(row.keyDefinitions) &&
      row.keyDefinitions.length === definition.columns.length &&
      row.keyDefinitions.every(
        (key, index) =>
          normalizedKeyDefinition(key) === definition.columns[index],
      ),
  );
}

async function readIndexState(prisma, definition) {
  const rows = await prisma.$queryRawUnsafe(
    INDEX_STATE_SQL,
    definition.indexName,
  );
  if (rows.length > 1) {
    throw new Error(`索引 ${definition.indexName} 在 current_schema 中重复`);
  }
  return rows[0] ?? null;
}

export async function ensureConcurrentIndex(input) {
  const state = await readIndexState(input.prisma, input.definition);
  if (state) {
    const ready = state.indisvalid === true && state.indisready === true;
    if (ready && indexDefinitionMatches(state, input.definition)) {
      return "SKIPPED";
    }
    if (ready) {
      throw new Error(
        `索引定义不匹配：${input.definition.indexName}`,
      );
    }
    await input.executeDbStatement(
      `DROP INDEX CONCURRENTLY IF EXISTS ${quoteSqlIdentifier(
        state.schemaName,
      )}.${quoteSqlIdentifier(input.definition.indexName)};`,
    );
  }

  await input.executeDbStatement(`${input.definition.statement};`);
  const verified = await readIndexState(input.prisma, input.definition);
  if (!verified) {
    throw new Error(
      `CREATE 后未找到索引：${input.definition.indexName}`,
    );
  }
  if (
    verified.indisvalid !== true ||
    verified.indisready !== true
  ) {
    throw new Error(
      `CREATE 后索引未达到 indisvalid + indisready：${input.definition.indexName}`,
    );
  }
  if (!indexDefinitionMatches(verified, input.definition)) {
    throw new Error(
      `CREATE 后索引定义不匹配：${input.definition.indexName}`,
    );
  }
  return state ? "RECREATED" : "CREATED";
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

  const prisma = new PrismaClient();
  try {
    for (const fileName of indexFiles) {
      const filePath = path.join(concurrentIndexDir, fileName);
      const sql = await readFile(filePath, "utf8");
      const definitions = parseConcurrentIndexStatements(
        sql,
        fileName,
      );
      console.log(
        `[prisma-migrate-deploy] verifying concurrent indexes: ${fileName}`,
      );
      for (const [index, definition] of definitions.entries()) {
        const result = await ensureConcurrentIndex({
          prisma,
          definition,
          async executeDbStatement(statement) {
            const code = await runPrisma(
              [
                "db",
                "execute",
                "--stdin",
                `--schema=${schemaPath}`,
              ],
              statement,
              concurrentIndexEnv,
            );
            if (code !== 0) {
              throw new Error(
                `Prisma db execute ${fileName} index ${index + 1} 退出码 ${code}`,
              );
            }
          },
        });
        console.log(
          `[prisma-migrate-deploy] ${definition.indexName}: ${result}`,
        );
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    await main();
  } catch (error) {
    console.error(
      redactDatabaseOutput(
        `[prisma-migrate-deploy] ${
          error instanceof Error ? error.message : String(error)
        }`,
        knownSecrets,
      ),
    );
    process.exitCode = 1;
  }
}
