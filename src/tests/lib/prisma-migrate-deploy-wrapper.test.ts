// @vitest-environment node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFile(path.join(root, relativePath), "utf8");

describe("Prisma 迁移与并发索引部署 wrapper", () => {
  it("wrapper 先 migrate deploy，再按文件名通过 db execute --stdin 执行 SQL", async () => {
    const wrapper = await read("scripts/prisma-migrate-deploy.mjs");
    const migrateMatch = wrapper.match(/"migrate",\s*"deploy"/);
    const executeMatch = wrapper.match(
      /"db",\s*"execute",\s*"--stdin"/,
    );
    const migrateIndex = migrateMatch?.index ?? -1;
    const executeIndex = executeMatch?.index ?? -1;

    expect(migrateIndex).toBeGreaterThanOrEqual(0);
    expect(executeIndex).toBeGreaterThan(migrateIndex);
    expect(wrapper).toContain("concurrent-indexes");
    expect(wrapper).toMatch(/\.sort\s*\(/);
    expect(wrapper).toContain("options");
    expect(wrapper).toContain("lock_timeout=5s");
    expect(wrapper).toContain("for (const [index, definition]");
    expect(wrapper).toContain("ensureConcurrentIndex");
    expect(wrapper).toContain("DATABASE_URL");
    expect(wrapper).toContain("redactDatabaseOutput");
    expect(wrapper).not.toMatch(
      /console\.(?:log|error)\([^)]*process\.env\.DATABASE_URL/,
    );
  });

  it("Prisma 子进程输出中的完整连接串会被脱敏", async () => {
    const temporaryRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "lawlink-prisma-redaction-"),
    );
    const fakePrisma = path.join(temporaryRoot, "fake-prisma.mjs");
    const databaseUrl =
      "postgresql://lawlink:super-secret-password@example.invalid/lawlink_test?schema=public";
    try {
      await fs.writeFile(
        fakePrisma,
        [
          'console.log(`stdout ${process.env.DATABASE_URL}`);',
          'console.error(`stderr ${process.env.DATABASE_URL}`);',
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );
      const result = spawnSync(
        process.execPath,
        [path.join(root, "scripts/prisma-migrate-deploy.mjs")],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            DATABASE_URL: databaseUrl,
            PRISMA_MIGRATE_DEPLOY_CLI_ENTRY: fakePrisma,
          },
          windowsHide: true,
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).toBe(1);
      expect(output).toContain("[REDACTED_DATABASE_URL]");
      expect(output).not.toContain("super-secret-password");
      expect(output).not.toContain(databaseUrl);
    } finally {
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("npm、NAS、CI 和 PostgreSQL runner 都使用统一 wrapper", async () => {
    const [
      packageSource,
      compose,
      workflow,
      counterRunner,
    ] = await Promise.all([
      read("package.json"),
      read("deploy/nas/compose.init.yaml"),
      read(".github/workflows/ci.yml"),
      read("scripts/test-crm-counter-postgres.mjs"),
    ]);
    const packageJson = JSON.parse(packageSource) as {
      scripts?: Record<string, string>;
    };

    expect(packageJson.scripts?.["prisma:migrate:deploy"]).toBe(
      "node scripts/prisma-migrate-deploy.mjs",
    );
    expect(compose).toContain(
      "node scripts/prisma-migrate-deploy.mjs &&",
    );
    expect(compose).not.toContain("npx prisma migrate deploy");
    expect(workflow).toContain(
      "run: node scripts/prisma-migrate-deploy.mjs",
    );
    expect(workflow).not.toContain("run: npx prisma migrate deploy");
    expect(counterRunner).toMatch(
      /"scripts",\s*"prisma-migrate-deploy\.mjs"/,
    );
    expect(counterRunner).toContain('"concurrent-indexes"');
    expect(counterRunner).toContain(
      "childEnv.TEST_DATABASE_URL = testDatabaseUrl",
    );
  });

  it("正式安装与升级文档统一使用 wrapper", async () => {
    const currentDocs = [
      "README.md",
      "CONTRIBUTING.md",
      "deploy/nas/README.md",
      "docs/OPERATIONS.md",
      "docs/CLOUD-SERVER-INSTALLATION-GUIDE.md",
      "docs/RELEASE-GUIDE-v1.3.md",
      "docs/RELEASE-NOTES-v2.0.0.md",
      "docs/verification/2026-12-04-sales-customer-release-handoff.md",
    ];

    for (const relativePath of currentDocs) {
      const source = await read(relativePath);
      expect(source, relativePath).not.toMatch(
        /^\s*(?:sudo\s+)?(?:docker compose[^\n]*\s+)?npx prisma migrate deploy\s*$/m,
      );
      expect(source, relativePath).toContain(
        "scripts/prisma-migrate-deploy.mjs",
      );
    }
  });

});
