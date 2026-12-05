#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function main() {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error(
      "必须设置 DATABASE_URL，指向本地非生产 PostgreSQL 管理连接",
    );
  }

  const runner = path.join(
    repoRoot,
    "scripts",
    "test-crm-counter-postgres.mjs",
  );
  const testFile =
    "src/tests/integration/crm-dialer.postgres.test.ts";

  const child = spawn(process.execPath, [runner], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CRM_DIALER_POSTGRES_RUNNER: "1",
      CRM_POSTGRES_TEST_FILE: testFile,
      CRM_POSTGRES_TEST_SCHEMA_PREFIX: "crm_dialer_test",
    },
    stdio: "inherit",
    windowsHide: true,
  });

  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });

  if (exitCode !== 0) {
    process.exitCode = exitCode;
  } else {
    console.log("CRM_DIALER_E2E=PASS");
  }
}

void main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
});
