# LawLink 公海按数量分配实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 主管可直接输入数量，从完整公海中按筛选和排序规则批量分配给指定销售。

**Architecture:** 服务端在数据库侧构造筛选条件并预览可用数量；确认后在同一事务中锁定目标销售、校验容量、选取候选并批量写入归属。管理组件提供按数量和勾选两种模式。

**Tech Stack:** Next.js 16、React 19、Prisma 5、PostgreSQL 16、Vitest、Testing Library。

---

## Task 1: 增加数量分配筛选、预览和校验模型

**Files:**
- Modify: `src/server/crm/ownership.ts`
- Test: `src/tests/server/crm-ownership.test.ts`

**Step 1: Write the failing test**

在 `crm-ownership.test.ts` 增加预览测试：筛选最早进入公海、地区 `杭州`、行业 `科技`、意向 `A`，目标销售当前在跟 20、容量 100，请求 500 条时返回公海匹配 1200、可分配 80、目标销售剩余 80。

```ts
it("预览数量分配时同时计算筛选结果和销售剩余容量", async () => {
  mocks.requireCrmSession.mockResolvedValue(session());
  mocks.prisma.user.findUnique.mockResolvedValue({
    active: true,
    role: "CLIENT_ADVISOR",
  });
  mocks.prisma.$transaction.mockImplementation(async (callback) =>
    callback(mocks.tx),
  );
  mocks.tx.leadPoolRule.findUnique.mockResolvedValue({
    version: 3,
    firstFollowUpHours: 24,
    maxActiveLeads: 100,
  });
  mocks.tx.salesLead.count
    .mockResolvedValueOnce(1200)
    .mockResolvedValueOnce(20);

  await expect(
    previewPoolQuantityAssignment({
      ownerId: OTHER_USER_ID,
      quantity: 500,
      sort: "OLDEST",
      filters: {
        region: "杭州",
        industry: "科技",
        intentLevel: "A",
      },
    }),
  ).resolves.toEqual({
    ok: true,
    matchedCount: 1200,
    activeCount: 20,
    capacity: 100,
    remainingCapacity: 80,
    assignableCount: 80,
  });
});
```

**Step 2: Run test — confirm it fails**

Command:

```powershell
npm run test:run -- src/tests/server/crm-ownership.test.ts
```

Expected: FAIL because `previewPoolQuantityAssignment` does not exist.

**Step 3: Write minimal implementation**

在 `ownership.ts` 增加并导出：

```ts
const quantityFiltersSchema = z.object({
  region: z.string().trim().max(100).optional(),
  industry: z.string().trim().max(100).optional(),
  registrationStatus: z.string().trim().max(100).optional(),
  intentLevel: z.enum(["A", "B", "C"]).optional(),
  source: z.string().trim().max(100).optional(),
}).strict();

const quantityAssignmentSchema = z.object({
  ownerId: z.string().cuid(),
  quantity: z.number().int().min(1).max(1000),
  sort: z.enum(["OLDEST", "NEWEST"]),
  filters: quantityFiltersSchema.default({}),
  operationId: z.string().uuid().optional(),
}).strict();

function quantityWhere(filters: QuantityFilters): Prisma.SalesLeadWhereInput {
  const enterpriseWhere: Prisma.EnterpriseArchiveWhereInput = {};
  if (filters.region) {
    enterpriseWhere.OR = [
      { province: { contains: filters.region, mode: "insensitive" } },
      { city: { contains: filters.region, mode: "insensitive" } },
      { district: { contains: filters.region, mode: "insensitive" } },
    ];
  }
  if (filters.industry) {
    enterpriseWhere.industry = {
      contains: filters.industry,
      mode: "insensitive",
    };
  }
  if (filters.registrationStatus) {
    enterpriseWhere.registrationStatus = {
      contains: filters.registrationStatus,
      mode: "insensitive",
    };
  }

  return {
    poolStatus: "POOL",
    ownerId: null,
    closedAt: null,
    ...(filters.intentLevel ? { intentLevel: filters.intentLevel } : {}),
    ...(filters.source
      ? { source: { name: { contains: filters.source, mode: "insensitive" } } }
      : {}),
    ...(Object.keys(enterpriseWhere).length
      ? {
          client: {
            enterpriseArchive: {
              is: enterpriseWhere,
            },
          },
        }
      : {}),
  };
}

export async function previewPoolQuantityAssignment(input: {
  ownerId: string;
  quantity: number;
  sort: "OLDEST" | "NEWEST";
  filters?: QuantityFilters;
}) {
  await requireCrmSession("crm.pool.assign");
  const data = quantityAssignmentSchema.omit({ operationId: true }).parse(input);
  await validateTargetOwner(data.ownerId);

  return prisma.$transaction(async (tx) => {
    const rule = await tx.leadPoolRule.findUnique({
      where: { id: "default" },
      select: { maxActiveLeads: true },
    });
    if (!rule) throw new ActionError("公海规则尚未初始化");
    const matchedCount = await tx.salesLead.count({
      where: quantityWhere(data.filters),
    });
    const activeCount = await tx.salesLead.count({
      where: { ownerId: data.ownerId, closedAt: null },
    });
    const capacity = rule.maxActiveLeads ?? null;
    const remainingCapacity =
      capacity === null ? null : Math.max(0, capacity - activeCount);
    return {
      ok: true as const,
      matchedCount,
      activeCount,
      capacity,
      remainingCapacity,
      assignableCount:
        remainingCapacity === null
          ? matchedCount
          : Math.min(matchedCount, remainingCapacity),
    };
  });
}
```

**Step 4: Run test — confirm it passes**

Command:

```powershell
npm run test:run -- src/tests/server/crm-ownership.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/ownership.ts src/tests/server/crm-ownership.test.ts
git commit -m "feat: preview CRM pool quantity assignment"
```

---

## Task 2: 实现事务化按数量分配

**Files:**
- Modify: `src/server/crm/ownership.ts`
- Test: `src/tests/server/crm-ownership.test.ts`

**Step 1: Write the failing tests**

增加三个行为测试：

```ts
it("按最早进入公海顺序分配指定数量", async () => {
  mocks.tx.salesLead.findMany.mockResolvedValue([
    lead({ id: "cmcrmlead0000000000000001", poolEnteredAt: new Date("2026-12-01") }),
    lead({ id: "cmcrmlead0000000000000002", poolEnteredAt: new Date("2026-12-02") }),
  ]);
  mocks.tx.salesLead.updateMany.mockResolvedValue({ count: 2 });

  await expect(
    assignPoolLeadsByQuantity({
      ownerId: OTHER_USER_ID,
      quantity: 2,
      sort: "OLDEST",
      filters: {},
      operationId: OPERATION_ID,
    }),
  ).resolves.toEqual({ ok: true, count: 2, ownerId: OTHER_USER_ID });
});

it("匹配数量不足时整批拒绝", async () => {
  mocks.tx.salesLead.findMany.mockResolvedValue([lead()]);
  await expect(
    assignPoolLeadsByQuantity({
      ownerId: OTHER_USER_ID,
      quantity: 2,
      sort: "OLDEST",
      filters: {},
      operationId: OPERATION_ID,
    }),
  ).rejects.toThrow("仅找到 1 条");
  expect(mocks.tx.salesLead.updateMany).not.toHaveBeenCalled();
});

it("目标销售容量不足时整批拒绝", async () => {
  mocks.tx.leadPoolRule.findUnique.mockResolvedValue({
    firstFollowUpHours: 24,
    maxActiveLeads: 100,
  });
  mocks.tx.salesLead.count.mockResolvedValue(20);
  await expect(
    assignPoolLeadsByQuantity({
      ownerId: OTHER_USER_ID,
      quantity: 81,
      sort: "OLDEST",
      filters: {},
      operationId: OPERATION_ID,
    }),
  ).rejects.toThrow("剩余可分配 80 条");
});
```

**Step 2: Run tests — confirm they fail**

```powershell
npm run test:run -- src/tests/server/crm-ownership.test.ts
```

Expected: FAIL because `assignPoolLeadsByQuantity` does not exist.

**Step 3: Write minimal implementation**

`assignPoolLeadsByQuantity` 必须：

- 校验权限、目标销售和 `1..1000` 数量。
- 在事务中先锁定目标销售：

```ts
await tx.$queryRaw`
  SELECT "id" FROM "User"
  WHERE "id" = ${data.ownerId}
  FOR UPDATE
`;
```

- 读取公海规则并校验剩余容量。
- 用 `quantityWhere` 按选定排序查询候选，`take: quantity`。
- 候选不足或不等于数量时抛错。
- 使用 `updateMany` 一次性分配，并用版本条件防止并发覆盖。
- 使用 `salesLeadOwnershipEvent.createMany` 写归属历史。
- 写批量分配审计，向销售发送一条汇总通知。
- 操作幂等结果包含 `count` 和 `ownerId`。

**Step 4: Run tests — confirm they pass**

```powershell
npm run test:run -- src/tests/server/crm-ownership.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/ownership.ts src/tests/server/crm-ownership.test.ts
git commit -m "feat: assign CRM pool leads by quantity"
```

---

## Task 3: 增加按数量分配管理界面

**Files:**
- Modify: `src/app/(app)/crm/_components/pool-manager-controls.tsx`
- Test: `src/tests/app/crm-pool-manager.test.tsx`

**Step 1: Write failing component test**

```tsx
it("可直接输入 500 并分配给指定销售", async () => {
  render(
    <PoolManagerControls
      leads={[]}
      availableCount={1200}
      owners={[{
        id: "cmcrmuser0000000000000002",
        name: "销售乙",
        activeLeadCount: 20,
        capacity: 1000,
      }]}
    />,
  );

  fireEvent.change(screen.getByLabelText("分配数量"), {
    target: { value: "500" },
  });
  fireEvent.change(screen.getByLabelText("分配给"), {
    target: { value: "cmcrmuser0000000000000002" },
  });
  fireEvent.change(screen.getByLabelText("分配原因"), {
    target: { value: "批量分配" },
  });
  fireEvent.click(screen.getByRole("button", { name: "预览 500 条" }));

  await waitFor(() =>
    expect(mocks.previewPoolQuantityAssignment).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 500 }),
    ),
  );
});
```

**Step 2: Run test — confirm it fails**

```powershell
npm run test:run -- src/tests/app/crm-pool-manager.test.tsx
```

Expected: FAIL because quantity controls do not exist.

**Step 3: Implement UI**

- 模式切换：“按数量分配”默认，“勾选客户”。
- 快捷数量：100、300、500、1000。
- 自定义数量输入最大 1000，并受 `availableCount` 和销售剩余容量约束。
- 排序：默认“最早进入公海”，可切“最新进入公海”。
- 筛选：地区、行业、登记状态、意向等级、客户来源。
- 点击“预览 N 条”调用 `previewPoolQuantityAssignment`。
- 预览后显示匹配数、可分配数和容量提示。
- 确认按钮调用 `assignPoolLeadsByQuantity`，成功后刷新并显示结果。
- 勾选模式保留，单次最多 50 条。

**Step 4: Run tests — confirm they pass**

```powershell
npm run test:run -- src/tests/app/crm-pool-manager.test.tsx
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add "src/app/(app)/crm/_components/pool-manager-controls.tsx" src/tests/app/crm-pool-manager.test.tsx
git commit -m "feat: add CRM pool quantity assignment UI"
```

---

## Task 4: 使用公海真实总数

**Files:**
- Modify: `src/app/(app)/crm/pool/page.tsx`
- Test: `src/tests/app/crm-pool-manager.test.tsx` if page data shape is exercised

**Step 1: Write failing behavior assertion**

管理组件收到 `availableCount` 和当前页客户列表后，即使列表只加载 100 条，也应显示公海真实总数 1200，并允许输入 500。

**Step 2: Implement**

- 在页面查询增加：

```ts
prisma.salesLead.count({
  where: {
    poolStatus: "POOL",
    ownerId: null,
    closedAt: null,
  },
})
```

- 页头显示该总数。
- 将 `availableCount={poolCount}` 传给 `PoolManagerControls`。

**Step 3: Verify**

```powershell
npm run test:run -- src/tests/app/crm-pool-manager.test.tsx src/tests/server/crm-ownership.test.ts
```

Expected: PASS.

**Step 4: Commit**

```powershell
git add "src/app/(app)/crm/pool/page.tsx" src/tests/app/crm-pool-manager.test.tsx
git commit -m "feat: expose full CRM pool assignment count"
```

---

## Task 5: 全量验证和发布

**Files:**
- No source changes expected.

**Step 1: Run checks**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run
$env:NEXT_DIST_DIR='.next-build'
npx next build --webpack
npx eslint .
```

Expected:

- Vitest all pass.
- Production build succeeds.
- ESLint 0 errors.

**Step 2: Backup production**

Create `pre-pool-quantity-assignment-<UTC timestamp>` with database dump, runtime config, storage and imports; verify SHA256.

**Step 3: Build and verify ARM64 image**

- Image tag: `lawlink-app:20261206-pool-quantity-assignment`.
- Verify `linux/arm64`, image revision label and runtime files.

**Step 4: Deploy and verify**

- Update `lawlink-runtime` to the new image.
- Verify init migration exit, app/Caddy/database running.
- Verify LAN and public `/api/health`, `/api/ready`, `/login` return 200.
- Verify read-only production counts without exposing secrets.
