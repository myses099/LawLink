// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (relativePath: string) =>
  fs.readFile(path.join(process.cwd(), relativePath), "utf8");

describe("CRM 外呼 PostgreSQL 测试运行路由", () => {
  it("普通 Vitest 按默认配置排除外呼 PostgreSQL 测试", async () => {
    const config = await read("vitest.config.ts");

    expect(config).toContain("CRM_DIALER_POSTGRES_RUNNER");
    expect(config).toContain(
      "src/tests/integration/crm-dialer-*.postgres.test.ts",
    );
  });

  it("提供独立的外呼 PostgreSQL runner 和 npm 命令", async () => {
    const [packageJson, runner] = await Promise.all([
      read("package.json").then(
        (value) =>
          JSON.parse(value) as {
            scripts?: Record<string, string>;
          },
      ),
      read("scripts/test-crm-dialer-postgres.mjs"),
    ]);

    expect(
      packageJson.scripts?.["test:crm-dialer-postgres"],
    ).toBe("node scripts/test-crm-dialer-postgres.mjs");
    for (const testFile of [
      "crm-dialer-blocks.postgres.test.ts",
      "crm-dialer-entry-hooks.postgres.test.ts",
      "crm-dialer-migration.postgres.test.ts",
    ]) {
      expect(runner).toContain(testFile);
    }
    expect(runner).toContain("CRM_DIALER_POSTGRES_RUNNER");
  });

  it("CI 在普通测试之后单独运行外呼 PostgreSQL runner", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    expect(workflow).toContain(
      "Test (excluding dedicated CRM PostgreSQL runners)",
    );
    expect(workflow).toContain(
      "npm run test:crm-dialer-postgres",
    );
  });
});
