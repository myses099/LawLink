// @vitest-environment node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const scriptPath = path.join(
  root,
  "scripts/check_prisma_schema_drift.py",
);
const shadowUrl = process.env.SHADOW_DATABASE_URL?.trim();

function resolvePython() {
  const candidates = [
    process.env.PYTHON?.trim(),
    process.platform === "win32"
      ? "C:\\Users\\Administrator\\AppData\\Local\\Programs\\Python\\Python313\\python.exe"
      : undefined,
    "python3",
    "python",
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status === 0) return candidate;
  }
  return null;
}

describe("Prisma schema drift 与并发索引", () => {
  it("脚本从 concurrent-indexes 精确识别四个允许索引", async () => {
    const script = await fs.readFile(scriptPath, "utf8");

    expect(script).toContain("prisma/concurrent-indexes");
    for (const indexName of [
      "ClientActivity_createdById_outcome_visitAt_idx",
      "Notification_refType_refId_createdAt_idx",
      "ClientFollowUp_status_dueAt_idx",
      "SalesLead_poolStatus_closedAt_ownerId_idx",
    ]) {
      expect(script).toContain(indexName);
    }
  });

  it.skipIf(!shadowUrl)(
    "实际迁移影子库在应用并发索引白名单后无异常漂移",
    () => {
      const python = resolvePython();
      expect(python, "未找到可执行的 Python").not.toBeNull();
      const result = spawnSync(python as string, [scriptPath], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: shadowUrl,
          SHADOW_DATABASE_URL: shadowUrl,
        },
        timeout: 120_000,
        windowsHide: true,
      });

      expect(
        result.status,
        `${result.stdout}\n${result.stderr}`,
      ).toBe(0);
      expect(result.stdout).toContain(
        "No unexpected Prisma schema drift.",
      );
    },
  );
});
