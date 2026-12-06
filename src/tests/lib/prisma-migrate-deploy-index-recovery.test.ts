// @vitest-environment node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

const wrapperPath = path.join(
  process.cwd(),
  "scripts/prisma-migrate-deploy.mjs",
);

async function loadHelpers() {
  return import(pathToFileURL(wrapperPath).href) as Promise<{
    ensureConcurrentIndex(input: {
      prisma: {
        $queryRawUnsafe(
          sql: string,
          ...values: unknown[]
        ): Promise<unknown[]>;
      };
      definition: {
        indexName: string;
        schemaName: null;
        tableName: string;
        columns: string[];
        statement: string;
      };
      executeDbStatement(statement: string): Promise<void>;
    }): Promise<"SKIPPED" | "CREATED" | "RECREATED">;
    parseConcurrentIndexStatements(
      sql: string,
      fileName: string,
    ): Array<{
      indexName: string;
      schemaName: null;
      tableName: string;
      columns: string[];
      statement: string;
    }>;
  }>;
}

const statement =
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ClientFollowUp_status_dueAt_idx" ON "ClientFollowUp"("status", "dueAt")';

function definition() {
  return {
    indexName: "ClientFollowUp_status_dueAt_idx",
    schemaName: null,
    tableName: "ClientFollowUp",
    columns: ["status", "dueAt"],
    statement,
  };
}

function indexRow(overrides: Record<string, unknown> = {}) {
  return {
    schemaName: "public",
    currentSchema: "public",
    tableName: "ClientFollowUp",
    indexName: "ClientFollowUp_status_dueAt_idx",
    indisvalid: true,
    indisready: true,
    indisunique: false,
    accessMethod: "btree",
    keyCount: 2,
    keyDefinitions: ['"status"', '"dueAt"'],
    predicate: null,
    ...overrides,
  };
}

function fakePrisma(...pages: unknown[][]) {
  const query = vi.fn(async () => pages.shift() ?? []);
  return {
    prisma: { $queryRawUnsafe: query },
    query,
  };
}

describe("并发索引部署状态机", () => {
  it("索引不存在时执行 CREATE", async () => {
    const { ensureConcurrentIndex } = await loadHelpers();
    const { prisma } = fakePrisma([], [indexRow()]);
    const execute = vi.fn(async () => undefined);

    await expect(
      ensureConcurrentIndex({
        prisma,
        definition: definition(),
        executeDbStatement: execute,
      }),
    ).resolves.toBe("CREATED");
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(`${statement};`);
  });

  it("索引有效且定义匹配时跳过", async () => {
    const { ensureConcurrentIndex } = await loadHelpers();
    const { prisma } = fakePrisma([indexRow()]);
    const execute = vi.fn(async () => undefined);

    await expect(
      ensureConcurrentIndex({
        prisma,
        definition: definition(),
        executeDbStatement: execute,
      }),
    ).resolves.toBe("SKIPPED");
    expect(execute).not.toHaveBeenCalled();
  });

  it("索引 invalid 时先 DROP CONCURRENTLY 再重建", async () => {
    const { ensureConcurrentIndex } = await loadHelpers();
    const { prisma } = fakePrisma(
      [indexRow({ indisvalid: false })],
      [indexRow()],
    );
    const execute = vi.fn(async () => undefined);

    await expect(
      ensureConcurrentIndex({
        prisma,
        definition: definition(),
        executeDbStatement: execute,
      }),
    ).resolves.toBe("RECREATED");
    expect(execute.mock.calls.map(([sql]) => sql)).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "public"."ClientFollowUp_status_dueAt_idx";',
      `${statement};`,
    ]);
  });

  it("索引有效但表或列定义不匹配时直接失败且不删除", async () => {
    const { ensureConcurrentIndex } = await loadHelpers();
    const { prisma } = fakePrisma([
      indexRow({
        keyDefinitions: ['"dueAt"', '"status"'],
      }),
    ]);
    const execute = vi.fn(async () => undefined);

    await expect(
      ensureConcurrentIndex({
        prisma,
        definition: definition(),
        executeDbStatement: execute,
      }),
    ).rejects.toThrow("索引定义不匹配");
    expect(execute).not.toHaveBeenCalled();
  });

  it("CREATE 后仍未 valid+ready 时失败", async () => {
    const { ensureConcurrentIndex } = await loadHelpers();
    const { prisma } = fakePrisma(
      [],
      [indexRow({ indisvalid: false, indisready: false })],
    );
    const execute = vi.fn(async () => undefined);

    await expect(
      ensureConcurrentIndex({
        prisma,
        definition: definition(),
        executeDbStatement: execute,
      }),
    ).rejects.toThrow("未达到 indisvalid + indisready");
    expect(execute).toHaveBeenCalledOnce();
  });

  it("解析 SQL 的索引名、表名和列顺序", async () => {
    const { parseConcurrentIndexStatements } = await loadHelpers();

    expect(
      parseConcurrentIndexStatements(
        `SET lock_timeout = '5s'; ${statement};`,
        "test.sql",
      ),
    ).toEqual([definition()]);
  });
});
