# LawLink 企业档案转公海实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 系统超级管理员可按筛选和数量，把尚未建档的爱企查企业分批转换为 CRM 客户和无负责人公海销售机会。

**Architecture:** PostgreSQL 视图级候选查询负责双重去重和筛选；服务端分批事务创建客户、公海机会、归属事件、审计和外呼号码库存。后台页面提供预览和自动分批进度，公海页提供超级管理员入口。

**Tech Stack:** Next.js 16、React 19、Prisma 5、PostgreSQL 16、Vitest、Testing Library、Tailwind CSS。

---

## Task 1: 建立候选筛选与安全分类模型

**Files:**
- Create: `src/server/crm/enterprise-pool-bridge.ts`
- Create: `src/tests/server/crm-enterprise-pool-bridge.test.ts`

**Step 1: Write the failing tests**

增加三个行为测试：

```ts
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
        deriveDialPhoneKey("13800138000"),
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
```

**Step 2: Run test — confirm it fails**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run -- src/tests/server/crm-enterprise-pool-bridge.test.ts
```

Expected: FAIL because the module and exports do not exist.

**Step 3: Write minimal implementation**

导出：

```ts
export type EnterprisePoolBridgeFilters = {
  query?: string;
  region?: string;
  industry?: string;
  registrationStatus?: string;
  sort: "NEWEST" | "NAME";
};

export function normalizeBridgeQuery(value: string) {
  const normalized = value.normalize("NFKC").trim();
  return /^[0-9A-HJ-NPQRTUWXY]{18}$/u.test(normalized)
    ? {
        text: null,
        usccBlind: blindIdNumber(normalized),
      }
    : {
        text: normalized || null,
        usccBlind: null,
      };
}

export function classifyEnterpriseBridgeCandidate(input: {
  phones: string[];
  blockedPhoneKeys: Set<string>;
}) {
  const blocked = input.phones.some((phone) => {
    const key = deriveDialPhoneKey(phone);
    return key ? input.blockedPhoneKeys.has(key) : false;
  });
  return blocked
    ? { eligible: false as const, reason: "PERMANENT_BLOCK" as const }
    : { eligible: true as const, reason: null };
}
```

**Step 4: Run test — confirm it passes**

Run the same command. Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/enterprise-pool-bridge.ts src/tests/server/crm-enterprise-pool-bridge.test.ts
git commit -m "feat: classify enterprise pool bridge candidates"
```

---

## Task 2: 增加候选 SQL、预览与权限

**Files:**
- Modify: `src/server/crm/enterprise-pool-bridge.ts`
- Modify: `src/tests/server/crm-enterprise-pool-bridge.test.ts`

**Step 1: Write the failing tests**

增加：

```ts
it("预览只允许超级管理员", async () => {
  mocks.requireEnterpriseImportAdmin.mockRejectedValue(
    new ActionError("仅超级管理员可执行"),
  );
  await expect(
    previewEnterprisePoolBridge({
      quantity: 100,
      filters: { sort: "NEWEST" },
    }),
  ).rejects.toThrow("仅超级管理员可执行");
});

it("预览返回可转入、已有客户和永久禁呼统计", async () => {
  mocks.queryCandidateIds.mockResolvedValue([
    candidate("e1", ["13800138000"]),
    candidate("e2", []),
  ]);
  mocks.blockedKeys.mockResolvedValue(new Set(["phone-key-1"]));

  await expect(
    previewEnterprisePoolBridge({
      quantity: 1,
      filters: { sort: "NEWEST" },
    }),
  ).resolves.toMatchObject({
    ok: true,
    availableCount: 1,
    blockedCount: 1,
    totalUnlinkedCount: 9053,
    sample: [{ id: "e2" }],
  });
});
```

**Step 2: Run test — confirm it fails**

Expected: FAIL because preview and SQL helpers are missing.

**Step 3: Write minimal implementation**

候选 SQL 必须包含：

```sql
ea."deletedAt" IS NULL
AND NOT EXISTS (
  SELECT 1
  FROM "Client" c
  WHERE c."deletedAt" IS NULL
    AND (
      c."enterpriseArchiveId" = ea."id"
      OR (
        c."idType" = 'USCC'::"ClientIdType"
        AND c."idNumberBlind" = ea."unifiedSocialCreditCodeBlind"
      )
    )
)
```

预览流程：

1. 调用 `requireEnterpriseImportAdmin()`。
2. 校验数量 `1..1000` 和筛选。
3. 查询全部未建档数量。
4. 取最多 `quantity * 3`、上限 3000 条的候选窗口。
5. 批量解密候选电话号码并生成号码键。
6. 一笔查询生效中的 `PHONE` 永久禁呼键。
7. 统计可转入和跳过数量，返回最多 20 条脱敏样例。

提交：

```powershell
git add src/server/crm/enterprise-pool-bridge.ts src/tests/server/crm-enterprise-pool-bridge.test.ts
git commit -m "feat: preview enterprise archive pool bridge"
```

---

## Task 3: 事务化创建客户和公海机会

**Files:**
- Modify: `src/server/crm/enterprise-pool-bridge.ts`
- Modify: `src/tests/server/crm-enterprise-pool-bridge.test.ts`

**Step 1: Write the failing tests**

增加：

```ts
it("把企业创建为客户、公海机会和归属事件", async () => {
  mocks.candidateRows.mockResolvedValue([eligibleCandidate("e1")]);
  const result = await bridgeEnterprisePoolBatch({
    limit: 100,
    filters: { sort: "NEWEST" },
    operationId: OPERATION_ID,
  });

  expect(result).toMatchObject({
    createdCount: 1,
    clientCount: 1,
    leadCount: 1,
    phoneCount: 2,
  });
  expect(mocks.tx.client.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        type: "COMPANY",
        cooperationStatus: "POTENTIAL",
        source: "爱企查",
      }),
    }),
  );
  expect(mocks.tx.salesLead.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        ownerId: null,
        poolStatus: "POOL",
        stage: "NEW",
      }),
    }),
  );
});

it("重复操作不重复创建客户", async () => {
  mocks.replayOrReserveOperation.mockResolvedValue({
    replay: true,
    result: {
      createdCount: 100,
      clientCount: 100,
      leadCount: 100,
      phoneCount: 180,
      skippedCount: 2,
    },
  });
  await expect(
    bridgeEnterprisePoolBatch({
      limit: 100,
      filters: { sort: "NEWEST" },
      operationId: OPERATION_ID,
    }),
  ).resolves.toMatchObject({ createdCount: 100 });
  expect(mocks.tx.client.create).not.toHaveBeenCalled();
});
```

**Step 2: Run test — confirm it fails**

Expected: FAIL because batch bridge is missing.

**Step 3: Write minimal implementation**

每批必须：

- `limit` 最大 100，候选扫描窗口最大 1000。
- `replayOrReserveOperation()` 使用 `crm.enterprise_pool_bridge`。
- 获取并复用来源“爱企查”。
- 对每个可转入企业创建 `Client`、`SalesLead` 和 `SalesLeadOwnershipEvent`。
- 公海机会固定 `ownerId=null`、`poolStatus=POOL`、`poolEnteredAt=now`。
- 调用 `syncPhoneInventoryForClientTx()` 同步企业多号码。
- 写 `CRM_ENTERPRISE_POOL_BRIDGE_BATCH` 审计。
- `finishOperation()` 保存摘要。
- `revalidatePath("/crm/pool")` 和 `/admin/crm-pool-source`。

事务参数：

```ts
{ timeout: 60_000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
```

提交：

```powershell
git add src/server/crm/enterprise-pool-bridge.ts src/tests/server/crm-enterprise-pool-bridge.test.ts
git commit -m "feat: bridge enterprise archives into CRM pool"
```

---

## Task 4: 企业多号码进入自动外呼库存

**Files:**
- Modify: `src/server/crm/dialer/phone-inventory.ts`
- Modify: `src/tests/server/crm-dialer-blocks.test.ts`

**Step 1: Write the failing test**

```ts
it("企业档案手机号进入库存并可自动外呼，固话保留但禁自动拨号", () => {
  const rows = planPhoneInventory({
    id: "client-1",
    phone: null,
    contacts: [],
    salesLeads: [],
    enterprisePhones: ["13800138000", "0571-88886666"],
  });

  expect(rows).toEqual([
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
  ]);
});
```

**Step 2: Run test — confirm it fails**

Expected: FAIL because `enterprisePhones` is ignored.

**Step 3: Write minimal implementation**

- `CrmPhoneInventorySource` 增加 `ENTERPRISE`。
- `planPhoneInventory()` 接收可选 `enterprisePhones`。
- 每个企业号码按 `sourceConfidence=75`、`role=OTHER` 生成候选。
- `syncPhoneInventoryForClientTx()` 查询 `enterpriseArchive.phones`，使用 `decryptEnterpriseContact("PHONE", ...)` 解密后传给规划器。
- `MANAGED_PHONE_SOURCES` 增加 `ENTERPRISE`。

**Step 4: Run all dialer tests**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run -- src/tests/server/crm-dialer-blocks.test.ts src/tests/server/crm-dialer-phone.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/dialer/phone-inventory.ts src/tests/server/crm-dialer-blocks.test.ts
git commit -m "feat: inventory enterprise phones for auto dialer"
```

---

## Task 5: 超级管理员桥接页面与导航

**Files:**
- Create: `src/app/(admin)/admin/crm-pool-source/page.tsx`
- Create: `src/app/(admin)/admin/crm-pool-source/_components/enterprise-pool-bridge-view.tsx`
- Modify: `src/components/layout/admin-shell.tsx`
- Create: `src/tests/app/admin-crm-pool-source.test.tsx`

**Step 1: Write the failing component tests**

覆盖：

- 超级管理员可看到快捷数量 `100 / 300 / 500 / 1000`。
- 预览后显示“可转入 / 已有客户跳过 / 永久禁呼跳过”。
- 确认后按进度显示“正在转入 100 / 500”。
- 无更多候选时停止且不显示成功以外的新建数据。
- 错误信息位于操作区，使用 `role="alert"`。

**Step 2: Run test — confirm it fails**

```powershell
npm run test:run -- src/tests/app/admin-crm-pool-source.test.tsx
```

Expected: FAIL because page and component do not exist.

**Step 3: Write minimal implementation**

- 页面先 `getSession()`，非系统管理员 `redirect("/admin")`。
- 增加导航“企业档案转公海”，仅系统管理员可见。
- 表单使用可见 label、44px 以上触控高度、原生 button/select/input。
- 确认操作每批 100 条，前端循环直到目标或 `hasMore=false`。
- 每批显示完成进度，失败时保留已完成数量。

**Step 4: Run tests — confirm they pass**

Expected: PASS.

**Step 5: Commit**

```powershell
git add "src/app/(admin)/admin/crm-pool-source" src/components/layout/admin-shell.tsx src/tests/app/admin-crm-pool-source.test.tsx
git commit -m "feat: add admin enterprise pool bridge UI"
```

---

## Task 6: 公海入口、回归与发布

**Files:**
- Modify: `src/app/(app)/crm/pool/page.tsx`
- Modify: `src/tests/app/crm-pool-manager.test.tsx`
- Modify: `src/tests/app/enterprise-navigation.test.tsx`

**Step 1: Write the failing tests**

- 系统超级管理员在公海空状态和页头能看到“从企业档案补充”。
- 普通销售看不到该入口。
- 后台导航只对系统管理员显示“企业档案转公海”。

**Step 2: Run test — confirm it fails**

Expected: FAIL because entry is not wired.

**Step 3: Implement**

- 公海页使用 `isSystemAdmin(session.user)` 控制入口。
- 链接到 `/admin/crm-pool-source`。
- 空状态文案改为说明可先从企业档案补充。

**Step 4: Full verification**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run
$env:NEXT_DIST_DIR='.next-dev'
npx tsc --noEmit
npx eslint src --max-warnings=0
$env:NEXT_DIST_DIR='.next-build'
npx next build --webpack
```

Expected:

- 全量 Vitest 通过。
- TypeScript 通过。
- ESLint 无新增错误。
- 生产构建通过。

**Step 5: Commit**

```powershell
git add "src/app/(app)/crm/pool/page.tsx" src/tests/app/crm-pool-manager.test.tsx src/tests/app/enterprise-navigation.test.tsx
git commit -m "feat: link enterprise bridge from CRM pool"
```

**Step 6: Release**

1. 备份 NAS 数据库、存储和运行配置。
2. 构建 ARM64 镜像。
3. 校验镜像架构、提交标签和运行时文件。
4. 切换 `lawlink-runtime`。
5. 检查内网与公网 `health/ready/login`。
6. 用超级管理员打开后台桥接页，预览真实候选并执行 100 条试运行。
