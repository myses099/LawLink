#!/usr/bin/env node

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const runner = path.join(
  repoRoot,
  "scripts",
  "test-crm-counter-postgres.mjs",
);
const testFiles = [
  "src/tests/integration/crm-dialer-migration.postgres.test.ts",
  "src/tests/integration/crm-dialer-device-consolidation.postgres.test.ts",
  "src/tests/integration/crm-dialer-devices.postgres.test.ts",
  "src/tests/integration/crm-dialer-blocks.postgres.test.ts",
  "src/tests/integration/crm-dialer-entry-hooks.postgres.test.ts",
  "src/tests/integration/crm-dialer-candidates.postgres.test.ts",
  "src/tests/integration/crm-dialer-commands.postgres.test.ts",
  "src/tests/integration/crm-dialer-pagination.postgres.test.ts",
  "src/tests/integration/crm-dialer-session-cursor.postgres.test.ts",
  "src/tests/integration/crm-dialer-global-order.postgres.test.ts",
  "src/tests/integration/crm-dialer-global-order-command.postgres.test.ts",
  "src/tests/integration/crm-dialer-session-outcomes.postgres.test.ts",
  "src/tests/integration/crm-dialer.postgres.test.ts",
];

async function run(testFile) {
  console.log(`CRM_DIALER_PG_FILE=${testFile}`);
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
  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
  if (exitCode !== 0) {
    throw new Error(`${testFile} 失败，退出码 ${exitCode}`);
  }
}

for (const testFile of testFiles) {
  await run(testFile);
}
