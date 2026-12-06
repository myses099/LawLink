# LawLink 企业档案自动同步公海实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 每天 00:00 自动把尚未建档且符合安全规则的企业持续分批同步到公海。

**Architecture:** 新增可测试的自动同步核心，使用事务级 PostgreSQL advisory lock 防并发，复用现有 `bridgeEnterprisePoolBatch` 完成客户、销售机会、号码库存和审计写入；node-cron 每天 00:00 触发并执行到全部补齐。

**Tech Stack:** Next.js 16、Prisma 5、PostgreSQL 16、node-cron、Vitest。

---

## Task 1: 自动同步核心与循环停止条件

**Files:**
- Create: `src/server/crm/enterprise-pool-auto-sync.ts`
- Create: `src/tests/server/enterprise-pool-auto-sync.test.ts`

**Step 1: Write failing tests**

覆盖：

- advisory lock 获取失败时不调用批次服务。
- 无在职超级管理员时跳过并写汇总。
- 最多执行配置批次数量。
- 某批 `createdCount=0` 时停止，避免永久禁呼候选导致死循环。
- 汇总 `createdCount`、`clientCount`、`leadCount`、`phoneCount`。

**Step 2: Run test — confirm failure**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run -- src/tests/server/enterprise-pool-auto-sync.test.ts
```

Expected: FAIL because module does not exist.

**Step 3: Implement**

导出：

```ts
export async function runEnterprisePoolAutoSync(
  input?: { maxBatches?: number },
  deps?: EnterprisePoolAutoSyncDeps,
) {
  return withLock(async () => {
    const admin = await findAdmin();
    // 循环调用 bridgeEnterprisePoolBatch，最多 maxBatches 次
    // createdCount=0 或 hasMoreCandidates=false 时停止
    // 写 CRM_ENTERPRISE_POOL_AUTO_SYNC 汇总
  });
}
```

**Step 4: Run test — confirm pass**

**Step 5: Commit**

```powershell
git add src/server/crm/enterprise-pool-auto-sync.ts src/tests/server/enterprise-pool-auto-sync.test.ts
git commit -m "feat: add enterprise pool auto sync core"
```

---

## Task 2: PostgreSQL advisory lock

**Files:**
- Modify: `src/server/crm/enterprise-pool-auto-sync.ts`
- Modify: `src/tests/server/enterprise-pool-auto-sync.test.ts`

**Step 1: Write failing test**

默认锁实现调用 `pg_try_advisory_xact_lock`，获取失败返回 `skipped: true`。

**Step 2: Run test — confirm failure**

**Step 3: Implement**

```ts
return prisma.$transaction(async (tx) => {
  const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>(Prisma.sql`
    SELECT pg_try_advisory_xact_lock(
      hashtextextended('lawlink:enterprise-pool-auto-sync:v1', 0)
    ) AS locked
  `);
  if (!lock?.locked) return { ok: true, skipped: true };
  return operation();
}, { timeout: 10 * 60_000 });
```

**Step 4: Run test — confirm pass**

**Step 5: Commit**

```powershell
git commit -am "fix: serialize enterprise pool auto sync"
```

---

## Task 3: 调度器与环境变量

**Files:**
- Modify: `src/server/cron/scheduler.ts`
- Modify: `src/tests/server/cron-scheduler.test.ts` if present, otherwise create `src/tests/server/cron-enterprise-pool-auto-sync.test.ts`
- Modify: `.env.example`

**Step 1: Write failing tests**

- `CRM_ENTERPRISE_POOL_AUTO_SYNC_ENABLED=false` 不注册。
- 默认每天 00:00 注册。
- 批次数默认 200，范围限制 1–200。
- 失败动作是 `CRM_ENTERPRISE_POOL_AUTO_SYNC_FAILED_CRON`。

**Step 2: Run test — confirm failure**

**Step 3: Implement**

```ts
cron.schedule(
  "0 0 * * *",
  () => runWithFailureAudit(
    "企业档案自动同步",
    "CRM_ENTERPRISE_POOL_AUTO_SYNC_FAILED_CRON",
    () => runEnterprisePoolAutoSync(),
  ),
  { timezone: TIMEZONE },
);
```

**Step 4: Run test — confirm pass**

**Step 5: Commit**

```powershell
git commit -am "feat: schedule enterprise pool auto sync"
```

---

## Task 4: 页面与文案

**Files:**
- Modify: `src/app/(admin)/admin/crm-pool-source/page.tsx`
- Modify: `src/app/(admin)/admin/crm-pool-source/_components/enterprise-pool-bridge-view.tsx`
- Modify: `src/app/(app)/crm/_components/pool-empty-state.tsx`
- Modify: `src/app/(app)/crm/pool/page.tsx`
- Modify tests in `src/tests/app/`

**Step 1: Write failing UI tests**

- 页面显示“自动同步已开启，每天 00:00 自动补齐全部企业档案”。
- 公海入口显示“自动同步状态”。
- 手动按钮文案为“立即同步”，仍保留预览和批次进度。

**Step 2: Run tests — confirm failure**

**Step 3: Implement page copy changes**

**Step 4: Run tests — confirm pass**

**Step 5: Commit**

```powershell
git commit -am "feat: expose enterprise pool auto sync status"
```

---

## Task 5: 回归、集成和发布

**Files:**
- Modify: `src/tests/integration/crm-dialer-enterprise-pool-bridge.postgres.test.ts`

**Step 1: Add integration case**

真实 PostgreSQL 中连续运行自动同步，确认首批创建后第二批继续、已有客户不重复、永久禁呼不进入。

**Step 2: Verify**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run -- --maxWorkers=4
$env:NEXT_DIST_DIR='.next-dev'
npx tsc --noEmit
npx eslint src --max-warnings=1
$env:NEXT_DIST_DIR='.next-build'
npx next build --webpack
```

**Step 3: NAS release**

- 发布前备份并校验。
- 构建 ARM64 镜像。
- 切换生产。
- 验证 cron 启动日志出现“企业档案自动同步”。
- 观察至少一个自动同步周期，确认公海数量增长且无重复客户。
