// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  backfillPermanentDialBlocks,
} from "@/server/crm/dialer/blocks";
import {
  planPhoneInventory,
  backfillCrmPhoneInventory,
} from "@/server/crm/dialer/phone-inventory";
import {
  runCrmDialBackfillOrdered,
} from "@/server/crm/dialer/backfill";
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

  it("企业档案多号码进入库存，手机自动外呼、固话保留", () => {
    const rows = planPhoneInventory({
      id: "client-1",
      phone: null,
      contacts: [],
      salesLeads: [],
      enterprisePhones: ["13800138000", "0571-88886666"],
    });

    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: "ENTERPRISE",
          normalizedPhone: "13800138000",
          phoneType: "MOBILE",
          autoDialAllowed: true,
        }),
        expect.objectContaining({
          source: "ENTERPRISE",
          normalizedPhone: "057188886666",
          phoneType: "LANDLINE",
          autoDialAllowed: false,
        }),
      ]),
    );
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

    expect(() =>
      parseBackfillCrmDialBlocksArgs([
        "--dry-run",
        "--batch-size",
        "101",
      ]),
    ).toThrow("1 到 100");
  });

  it("永久 block 必须先于 inventory 完成，库存失败后重跑仍保持顺序", async () => {
    const calls: string[] = [];
    const backfillPermanentBlocks = async () => {
      calls.push("blocks");
      return { applied: true };
    };
    const inventoryFailure = async () => {
      calls.push("inventory");
      throw new Error("inventory failed");
    };

    await expect(
      runCrmDialBackfillOrdered({
        backfillPermanentBlocks,
        backfillInventory: inventoryFailure,
      }),
    ).rejects.toThrow("inventory failed");
    expect(calls).toEqual(["blocks", "inventory"]);

    calls.length = 0;
    await runCrmDialBackfillOrdered({
      backfillPermanentBlocks,
      backfillInventory: async () => {
        calls.push("inventory");
        return { applied: true };
      },
    });
    expect(calls).toEqual(["blocks", "inventory"]);
  });

  it("inventory 回填批次上限为 100", async () => {
    await expect(
      backfillCrmPhoneInventory({} as never, {
        dryRun: true,
        batchSize: 101,
      }),
    ).rejects.toThrow("1 到 100");
  });

  it("block 回填批次上限同样为 100", async () => {
    await expect(
      backfillPermanentDialBlocks({} as never, {
        dryRun: true,
        batchSize: 101,
      }),
    ).rejects.toThrow("1 到 100");
  });
});

afterAll(() => {
  if (ORIGINAL_STORAGE_KEY === undefined) {
    delete process.env.STORAGE_ENCRYPTION_KEY;
  } else {
    process.env.STORAGE_ENCRYPTION_KEY = ORIGINAL_STORAGE_KEY;
  }
});
