// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ActionError } from "@/lib/action-error";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import {
  classifyEnterpriseBridgeCandidate,
  normalizeBridgeQuery,
  planEnterprisePoolBridgePreview,
} from "@/server/crm/enterprise-pool-bridge-core";
import {
  bridgeEnterprisePoolBatch,
  createEnterprisePoolBridgeBatchTx,
  previewEnterprisePoolBridge,
} from "@/server/crm/enterprise-pool-bridge";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

describe("企业档案转公海候选", () => {
  it("识别 18 位统一社会信用代码查询", () => {
    expect(normalizeBridgeQuery(" 91330100MA2B000001 ")).toEqual({
      text: null,
      usccBlind: expect.any(String),
    });
  });

  it("永久禁呼企业不进入候选", () => {
    expect(
      classifyEnterpriseBridgeCandidate({
        phones: ["13800138000"],
        blockedPhoneKeys: new Set([
          deriveDialPhoneKey("13800138000")!,
        ]),
      }),
    ).toEqual({ eligible: false, reason: "PERMANENT_BLOCK" });
  });

  it("普通企业可进入候选", () => {
    expect(
      classifyEnterpriseBridgeCandidate({
        phones: ["13800138000"],
        blockedPhoneKeys: new Set(),
      }),
    ).toEqual({ eligible: true, reason: null });
  });

  it("预览统计可转入数量、已有客户数量和永久禁呼数量", () => {
    const blockedKey = deriveDialPhoneKey("13800138000")!;
    expect(
      planEnterprisePoolBridgePreview({
        quantity: 1,
        totalUnlinkedCount: 9053,
        candidates: [
          {
            id: "enterprise-1",
            name: "甲公司",
            legalRepresentative: "张三",
            province: "浙江省",
            city: "杭州市",
            district: "西湖区",
            industry: "科技",
            registrationStatus: "存续",
            registeredAddress: "杭州市西湖区文一路1号",
            unifiedSocialCreditCodeEncrypted: "encrypted-uscc-1",
            unifiedSocialCreditCodeLast4: "0001",
            phones: ["13800138000"],
          },
          {
            id: "enterprise-2",
            name: "乙公司",
            legalRepresentative: null,
            province: "浙江省",
            city: "宁波市",
            district: "鄞州区",
            industry: "贸易",
            registrationStatus: "存续",
            registeredAddress: "宁波市鄞州区宁穿路2号",
            unifiedSocialCreditCodeEncrypted: "encrypted-uscc-2",
            unifiedSocialCreditCodeLast4: "0002",
            phones: [],
          },
        ],
        blockedPhoneKeys: new Set([blockedKey]),
      }),
    ).toMatchObject({
      availableCount: 1,
      blockedCount: 1,
      linkedCustomerCount: 0,
      totalUnlinkedCount: 9053,
      sample: [
        {
          id: "enterprise-2",
          name: "乙公司",
          maskedUnifiedSocialCreditCode: "**************0002",
        },
      ],
    });
  });

  it("预览只允许超级管理员", async () => {
    await expect(
      previewEnterprisePoolBridge(
        {
          quantity: 100,
          filters: { sort: "NEWEST" },
        },
        {
          authorize: vi.fn().mockRejectedValue(
            new ActionError("仅超级管理员可执行"),
          ),
        },
      ),
    ).rejects.toThrow("仅超级管理员可执行");
  });

  it("预览从候选窗口返回脱敏样例", async () => {
    const blockedKey = deriveDialPhoneKey("13800138000")!;
    await expect(
      previewEnterprisePoolBridge(
        {
          quantity: 1,
          filters: { sort: "NEWEST", region: "杭州" },
        },
        {
          authorize: vi.fn().mockResolvedValue({
            user: { id: "admin-user" },
          }),
          loadSnapshot: vi.fn().mockResolvedValue({
            totalUnlinkedCount: 9053,
            filteredArchiveCount: 5,
            filteredUnlinkedCount: 2,
            candidates: [
              {
                id: "enterprise-1",
                name: "甲公司",
                legalRepresentative: null,
                province: "浙江省",
                city: "杭州市",
                district: "西湖区",
                industry: "科技",
                registrationStatus: "存续",
                registeredAddress: "杭州市西湖区文一路1号",
                unifiedSocialCreditCodeEncrypted: "encrypted-uscc-1",
                unifiedSocialCreditCodeLast4: "0001",
                phones: ["13800138000"],
              },
              {
                id: "enterprise-2",
                name: "乙公司",
                legalRepresentative: null,
                province: "浙江省",
                city: "杭州市",
                district: "滨江区",
                industry: "贸易",
                registrationStatus: "存续",
                registeredAddress: "杭州市滨江区江南大道2号",
                unifiedSocialCreditCodeEncrypted: "encrypted-uscc-2",
                unifiedSocialCreditCodeLast4: "0002",
                phones: [],
              },
            ],
          }),
          loadBlockedPhoneKeys: vi
            .fn()
            .mockResolvedValue(new Set([blockedKey])),
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      availableCount: 1,
      blockedCount: 1,
      linkedCustomerCount: 3,
      sample: [{ id: "enterprise-2" }],
    });
  });

  it("每批只把通过安全筛选的候选交给事务写入", async () => {
    const blockedKey = deriveDialPhoneKey("13800138000")!;
    const executeBatch = vi.fn().mockResolvedValue({
      createdCount: 1,
      clientCount: 1,
      leadCount: 1,
      phoneCount: 0,
      skippedCount: 1,
    });
    const revalidate = vi.fn();

    await expect(
      bridgeEnterprisePoolBatch(
        {
          limit: 100,
          filters: { sort: "NEWEST" },
          operationId: "11111111-1111-4111-8111-111111111111",
        },
        {
          authorize: vi.fn().mockResolvedValue({
            user: { id: "admin-user" },
          }),
          loadSnapshot: vi.fn().mockResolvedValue({
            totalUnlinkedCount: 9053,
            filteredUnlinkedCount: 2,
            candidates: [
              candidate("enterprise-1", ["13800138000"]),
              candidate("enterprise-2", []),
            ],
          }),
          loadBlockedPhoneKeys: vi
            .fn()
            .mockResolvedValue(new Set([blockedKey])),
          executeBatch,
          revalidate,
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      createdCount: 1,
      hasMoreCandidates: false,
    });
    expect(executeBatch).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: "admin-user",
        candidates: [expect.objectContaining({ id: "enterprise-2" })],
      }),
    );
    expect(revalidate).toHaveBeenCalledWith("/crm/pool");
    expect(revalidate).toHaveBeenCalledWith(
      "/admin/crm-pool-source",
    );
  });

  it("事务内创建客户、公海机会、归属事件和外呼库存", async () => {
    const tx = {
      client: {
        create: vi.fn().mockResolvedValue({ id: "client-1" }),
      },
      salesLead: {
        create: vi.fn().mockResolvedValue({ id: "lead-1" }),
      },
      salesLeadOwnershipEvent: {
        create: vi.fn().mockResolvedValue({ id: "event-1" }),
      },
    };
    const audit = vi.fn().mockResolvedValue(undefined);
    const ensureSource = vi.fn().mockResolvedValue({ id: "source-1" });
    const syncInventory = vi.fn().mockResolvedValue({
      planned: 2,
      created: 2,
      updated: 0,
      deactivated: 0,
      mobile: 1,
      landline: 1,
    });

    await expect(
      createEnterprisePoolBridgeBatchTx(
        tx as never,
        {
          actorId: "admin-user",
          candidates: [candidate("enterprise-1", [])],
          now: new Date("2026-12-06T09:00:00+08:00"),
        },
        {
          audit,
          ensureSource,
          syncInventory,
          decryptUscc: () => "91330100MA2B000001",
        },
      ),
    ).resolves.toMatchObject({
      createdCount: 1,
      clientCount: 1,
      leadCount: 1,
      phoneCount: 2,
    });

    expect(tx.client.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "甲公司",
        type: "COMPANY",
        idType: "USCC",
        enterpriseArchiveId: "enterprise-1",
        cooperationStatus: "POTENTIAL",
        source: "爱企查",
      }),
      select: { id: true },
    });
    expect(tx.salesLead.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        clientId: "client-1",
        ownerId: null,
        poolStatus: "POOL",
        stage: "NEW",
        sourceId: "source-1",
        poolEnteredAt: new Date("2026-12-06T09:00:00+08:00"),
      }),
      select: { id: true },
    });
    expect(tx.salesLeadOwnershipEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        salesLeadId: "lead-1",
        action: "RECLAIM",
        toOwnerId: null,
        actorId: "admin-user",
      }),
    });
    expect(syncInventory).toHaveBeenCalledWith(tx, "client-1");
  });
});

function candidate(id: string, phones: string[]) {
  return {
    id,
    name: id === "enterprise-1" ? "甲公司" : "乙公司",
    legalRepresentative: null,
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    industry: "科技",
    registrationStatus: "存续",
    registeredAddress: "杭州市西湖区文一路1号",
    unifiedSocialCreditCodeEncrypted: `encrypted-${id}`,
    unifiedSocialCreditCodeLast4: id.endsWith("1") ? "0001" : "0002",
    phones,
  };
}
