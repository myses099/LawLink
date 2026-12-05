// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  planPhoneInventory,
} from "@/server/crm/dialer/phone-inventory";
import {
  assertSafeBackfillDatabaseUrl,
  parseBackfillCrmDialBlocksArgs,
} from "../../../scripts/backfill-crm-dial-blocks";

const ORIGINAL_STORAGE_KEY = process.env.STORAGE_ENCRYPTION_KEY;

describe("CRM 外呼号码库存计划", () => {
  beforeEach(() => {
    process.env.STORAGE_ENCRYPTION_KEY =
      Buffer.alloc(32, 17).toString("base64");
  });

  it("从客户、联系人和销售机会同步手机与座机，并只允许手机自动外呼", () => {
    const rows = planPhoneInventory({
      id: "client-1",
      phone: "13800000001",
      contacts: [
        {
          id: "contact-1",
          phone: "0571-88886666",
          isPrimary: true,
        },
      ],
      salesLeads: [
        {
          id: "lead-1",
          contactPhone: "13800000001 转 123",
        },
        {
          id: "lead-2",
          contactPhone: "13900000002",
        },
      ],
    });

    expect(rows).toHaveLength(3);
    const mobile = rows.find(
      (row) => row.normalizedPhone === "13800000001",
    );
    expect(mobile).toMatchObject({
      phoneType: "MOBILE",
      autoDialAllowed: true,
      active: true,
    });
    expect(mobile?.phoneKey).toMatch(/^[0-9a-f]{64}$/);

    const landline = rows.find(
      (row) => row.phoneType === "LANDLINE",
    );
    expect(landline).toMatchObject({
      contactId: "contact-1",
      autoDialAllowed: false,
      active: true,
    });

    expect(
      rows.find((row) => row.normalizedPhone === "13900000002"),
    ).toMatchObject({
      source: "SALES_LEAD",
      phoneType: "MOBILE",
      autoDialAllowed: true,
    });
  });
});

describe("CRM 永久禁呼回填脚本参数", () => {
  it("默认要求显式选择 dry-run 或 apply", () => {
    expect(() => parseBackfillCrmDialBlocksArgs([])).toThrow(
      "请且仅使用 --dry-run 或 --apply",
    );
    expect(parseBackfillCrmDialBlocksArgs(["--dry-run"])).toMatchObject({
      apply: false,
      dryRun: true,
      batchSize: 100,
    });
  });

  it("apply 必须指定在职超级管理员并在生产数据库上拒绝执行", () => {
    expect(() =>
      parseBackfillCrmDialBlocksArgs(["--apply"]),
    ).toThrow("--actor-id");

    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://lawlink:secret@prod-db.example/lawlink",
        "production",
        "1",
      ),
    ).toThrow("拒绝在 production");

    expect(() =>
      parseBackfillCrmDialBlocksArgs([
        "--apply",
        "--actor-id",
        "admin-1",
        "--batch-size",
        "0",
      ]),
    ).toThrow("batch-size");
  });

  it("未显式 production 但只要缺少非生产标记也必须拒绝", () => {
    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://hindsight:hindsight@localhost:5432/hindsight",
        "development",
        undefined,
      ),
    ).toThrow("CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION=1");

    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://hindsight:hindsight@localhost:5432/hindsight",
        undefined,
        undefined,
      ),
    ).toThrow("CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION=1");
  });

  it("显式非生产标记只用于测试或开发目标", () => {
    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://hindsight:hindsight@localhost:5432/hindsight",
        "test",
        "1",
      ),
    ).not.toThrow();

    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://hindsight:hindsight@localhost:5432/hindsight",
        "production",
        "1",
      ),
    ).toThrow("production");

    expect(() =>
      assertSafeBackfillDatabaseUrl(
        "postgresql://lawlink:secret@localhost:5432/lawlink_prod",
        "test",
        "1",
      ),
    ).toThrow("production/prod/live/shared");
  });
});

afterAll(() => {
  if (ORIGINAL_STORAGE_KEY === undefined) {
    delete process.env.STORAGE_ENCRYPTION_KEY;
  } else {
    process.env.STORAGE_ENCRYPTION_KEY = ORIGINAL_STORAGE_KEY;
  }
});
