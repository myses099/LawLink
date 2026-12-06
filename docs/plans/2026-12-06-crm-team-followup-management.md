# LawLink 客户经营团队管理实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 为 CRM 管理者提供按员工查看客户与跟进数据、团队逾期预警、手动催办和自动提醒的完整闭环。

**Architecture:** 复用 `SalesLead`、`ClientFollowUp`、`ClientActivity`、`SalesLeadOwnershipEvent` 和 `Notification`，新增服务端管理权限判定、团队聚合查询、团队页面、催办动作和定时提醒扫描，不新增数据库表。

**Tech Stack:** Next.js 16、React 19、Prisma 5、PostgreSQL 16、node-cron、Vitest、Testing Library。

---

## Task 1: 管理权限、员工目录与销售机会负责人筛选

**Files:**
- Create: `src/server/crm/management.ts`
- Create: `src/server/crm/owners.ts`
- Modify: `src/server/crm/schemas.ts`
- Modify: `src/server/crm/leads.ts`
- Modify: `src/app/(app)/crm/leads/page.tsx`
- Modify: `src/app/(app)/crm/_components/lead-card.tsx`
- Test: `src/tests/server/crm-management-access.test.ts`
- Test: `src/tests/app/crm-lead-owner.test.tsx`

**Step 1: Write failing tests**

- 销售账号 `crm.read=OWN` 调用 `requireCrmManagementSession()` 必须被拒绝；
- 管理账号 `crm.read=ALL` 且 `crm.analytics=ALL` 必须通过；
- `LeadCard` 在传入 `ownerName="销售甲"` 时显示负责人；
- `LeadCard` 未设置负责人时显示“公海未分配”。

**Step 2: Run tests and confirm RED**

```powershell
npm run test:run -- src/tests/server/crm-management-access.test.ts src/tests/app/crm-lead-owner.test.tsx
```

Expected: FAIL because management helper and owner label do not exist.

**Step 3: Implement minimal production code**

- `management.ts` 导出：

```ts
export async function requireCrmManagementSession() {
  const { session, scope } = await requireCrmSession("crm.read");
  if (
    scope !== "ALL" ||
    crmScopeFor(session.user, "crm.analytics") !== "ALL"
  ) {
    throw new ActionError("仅客户经营管理者可访问团队管理");
  }
  return session;
}
```

- `owners.ts` 导出 `listCrmOwnerOptions()`，查询活跃用户，通过 `resolveRoleUser` 和 `crmScopeFor(...,"crm.write")` 过滤出可成为销售负责人的账号，返回 `{ id, name }[]`。
- `salesLeadListSelect` 增加 `owner: { select: { name: true } }`。
- `listSalesLeads()` 返回 `ownerName`。
- 销售机会页读取 `ownerId` 查询参数并传给 `listSalesLeads({ ownerId })`。
- 当当前账号 CRM 读取范围为 `ALL` 时，显示“负责人”下拉筛选并加载员工选项。
- `LeadCardData` 增加 `ownerName`；卡片显示“负责人：姓名”或“公海未分配”。

**Step 4: Run tests and confirm GREEN**

```powershell
npm run test:run -- src/tests/server/crm-management-access.test.ts src/tests/app/crm-lead-owner.test.tsx src/tests/server/crm-leads.test.ts
```

Expected: PASS.

**Step 5: Commit**

```powershell
git add src/server/crm/management.ts src/server/crm/owners.ts src/server/crm/schemas.ts src/server/crm/leads.ts "src/app/(app)/crm/leads/page.tsx" "src/app/(app)/crm/_components/lead-card.tsx" src/tests/server/crm-management-access.test.ts src/tests/app/crm-lead-owner.test.tsx
git commit -m "feat: add CRM owner filters for managers"
```

---

## Task 2: 团队数据聚合与团队管理页面

**Files:**
- Create: `src/server/crm/team.ts`
- Create: `src/app/(app)/crm/team/page.tsx`
- Create: `src/app/(app)/crm/team/_components/team-dashboard.tsx`
- Create: `src/app/(app)/crm/team/_components/team-follow-up-watchlist.tsx`
- Modify: `src/components/layout/customer-workspace-nav.tsx`
- Modify: `src/app/(app)/crm/me/page.tsx`
- Test: `src/tests/server/crm-team-dashboard.test.ts`
- Test: `src/tests/app/crm-team-dashboard.test.tsx`

**Step 1: Write failing tests**

- 聚合两名员工时返回各自在跟客户数、A/B/C 数量、今日到期、逾期、本期沟通和本期到所；
- 预警列表按“逾期、今日、接下来”排序，并包含客户、员工、意向和下次跟进时间；
- 团队组件显示员工表、预警分组和“催办”按钮；
- 销售角色不渲染团队入口。

**Step 2: Run tests and confirm RED**

```powershell
npm run test:run -- src/tests/server/crm-team-dashboard.test.ts src/tests/app/crm-team-dashboard.test.tsx
```

Expected: FAIL because team service and components do not exist.

**Step 3: Implement team service**

`getCrmTeamDashboard({ from, to, ownerId, warning })`：

1. 调用 `requireCrmManagementSession()`；
2. 调用 `listCrmOwnerOptions()`；
3. 使用 `salesLead.groupBy` 按 `ownerId`、`intentLevel` 聚合未关闭在跟客户；
4. 使用 `clientFollowUp.findMany` 查询未来三天及逾期待办；
5. 使用 `clientActivity.groupBy` 按 `createdById` 统计本期沟通和 `VISIT_BOOKED`；
6. 组装员工指标，未产生数据的员工以 0 补齐；
7. 按上海时间对预警分类为 `OVERDUE`、`TODAY`、`UPCOMING`；
8. 返回员工、指标、预警、汇总卡和筛选选项。

**Step 4: Implement team page and navigation**

- 页面使用 `PageHeader`、汇总卡、员工表和预警列表；
- 员工表每行链接到 `/crm/leads?scope=all&ownerId=<id>`；
- 预警卡显示客户、负责人、意向、跟进类型、截止时间；
- 客户工作区导航增加“团队”，仅 `hasCrmPermission(user,"crm.analytics")==="ALL"` 时显示；
- “我的”页增加管理账号可见的团队管理链接；
- 手机底部导航不变。

**Step 5: Run tests and confirm GREEN**

```powershell
npm run test:run -- src/tests/server/crm-team-dashboard.test.ts src/tests/app/crm-team-dashboard.test.tsx src/tests/app/crm-mobile-nav.test.tsx
```

Expected: PASS.

**Step 6: Commit**

```powershell
git add src/server/crm/team.ts "src/app/(app)/crm/team/page.tsx" "src/app/(app)/crm/team/_components/team-dashboard.tsx" "src/app/(app)/crm/team/_components/team-follow-up-watchlist.tsx" src/components/layout/customer-workspace-nav.tsx "src/app/(app)/crm/me/page.tsx" src/tests/server/crm-team-dashboard.test.ts src/tests/app/crm-team-dashboard.test.tsx
git commit -m "feat: add CRM team management dashboard"
```

---

## Task 3: 主管手动催办

**Files:**
- Create: `src/server/crm/follow-up-reminders.ts`
- Create: `src/app/(app)/crm/team/_components/remind-follow-up-button.tsx`
- Modify: `src/app/(app)/crm/team/_components/team-follow-up-watchlist.tsx`
- Test: `src/tests/server/crm-follow-up-reminders.test.ts`
- Test: `src/tests/app/crm-remind-follow-up-button.test.tsx`

**Step 1: Write failing tests**

- 管理者催办待办时创建通知和审计；
- 已完成待办拒绝催办；
- 一小时内重复催办被拒绝；
- 按钮调用 action、成功后刷新并显示确认。

**Step 2: Run tests and confirm RED**

```powershell
npm run test:run -- src/tests/server/crm-follow-up-reminders.test.ts src/tests/app/crm-remind-follow-up-button.test.tsx
```

Expected: FAIL because reminder action and component do not exist.

**Step 3: Implement server action**

`sendCrmFollowUpReminder({ followUpId })`：

- 调用 `requireCrmManagementSession()`；
- 查询待办、客户和接收人；
- `status !== "PENDING"` 时抛错；
- 查询一小时内同类通知，存在则拒绝；
- 创建 `Notification`：
  - `type: "SYSTEM"`
  - `priority` 根据逾期状态设为 `HIGH` 或 `NORMAL`
  - `title: "主管催办：客户跟进"`
  - `href: /crm/leads/<id>`
  - `refType: "CrmFollowUpManualReminder"`
  - `refId: followUpId`
- 写 `CRM_FOLLOW_UP_REMIND` 审计；
- 不修改待办或客户。

**Step 4: Implement button**

- 组件显示“催办”；
- 提交中禁用；
- 服务端错误直接显示；
- 成功后提示“已提醒销售”并刷新页面。

**Step 5: Run tests and confirm GREEN**

```powershell
npm run test:run -- src/tests/server/crm-follow-up-reminders.test.ts src/tests/app/crm-remind-follow-up-button.test.tsx
```

Expected: PASS.

**Step 6: Commit**

```powershell
git add src/server/crm/follow-up-reminders.ts "src/app/(app)/crm/team/_components/remind-follow-up-button.tsx" "src/app/(app)/crm/team/_components/team-follow-up-watchlist.tsx" src/tests/server/crm-follow-up-reminders.test.ts src/tests/app/crm-remind-follow-up-button.test.tsx
git commit -m "feat: let CRM managers remind overdue follow-ups"
```

---

## Task 4: 自动到期提醒与主管升级

**Files:**
- Create: `src/lib/crm/follow-up-reminder-policy.ts`
- Create: `src/server/cron/jobs/scan-crm-follow-up-reminders.ts`
- Modify: `src/server/crm/follow-up-reminders.ts`
- Modify: `src/server/cron/scheduler.ts`
- Test: `src/tests/lib/crm-follow-up-reminder-policy.test.ts`
- Test: `src/tests/server/crm-follow-up-reminder-scan.test.ts`

**Step 1: Write failing tests**

- 昨日到期返回 `OVERDUE`；
- 今日到期返回 `DUE_TODAY`；
- 明日到期返回 `DUE_TOMORROW`；
- 后日到期返回 `NONE`；
- 扫描按员工生成最多一条阶段摘要；
- 已有同日同阶段通知时不重复；
- 存在逾期任务时给管理者生成一条升级摘要。

**Step 2: Run tests and confirm RED**

```powershell
npm run test:run -- src/tests/lib/crm-follow-up-reminder-policy.test.ts src/tests/server/crm-follow-up-reminder-scan.test.ts
```

Expected: FAIL because reminder scan and policy do not exist.

**Step 3: Implement policy**

导出：

```ts
export type CrmFollowUpReminderStage =
  | "OVERDUE"
  | "DUE_TODAY"
  | "DUE_TOMORROW"
  | "NONE";
```

使用上海日界计算阶段，不依赖服务器本地时区。

**Step 4: Implement scan**

`scanCrmFollowUpReminders(now)`：

1. 查询 `PENDING` 且截止时间早于上海“明日结束”的待办；
2. 调用策略分类；
3. 按接收人和阶段分组；
4. 每组先查当日去重通知；
5. 创建一条摘要通知，正文最多列五个客户；
6. 对全部逾期待办，向活跃合伙人及业务管理者生成每日一条升级摘要；
7. 写 `CRM_FOLLOW_UP_REMINDER_SCAN` 审计并返回计数。

**Step 5: Integrate cron**

在 `scheduler.ts` 增加每天 09:15、18:00：

```ts
cron.schedule(
  "15 9,18 * * *",
  () =>
    runWithFailureAudit(
      "客户跟进到期提醒",
      "CRM_FOLLOW_UP_REMINDER_SCAN_FAILED_CRON",
      () => scanCrmFollowUpReminders(),
    ),
  { timezone: TIMEZONE },
);
```

**Step 6: Run tests and confirm GREEN**

```powershell
npm run test:run -- src/tests/lib/crm-follow-up-reminder-policy.test.ts src/tests/server/crm-follow-up-reminder-scan.test.ts
```

Expected: PASS.

**Step 7: Commit**

```powershell
git add src/lib/crm/follow-up-reminder-policy.ts src/server/cron/jobs/scan-crm-follow-up-reminders.ts src/server/crm/follow-up-reminders.ts src/server/cron/scheduler.ts src/tests/lib/crm-follow-up-reminder-policy.test.ts src/tests/server/crm-follow-up-reminder-scan.test.ts
git commit -m "feat: remind CRM sales about due follow-ups"
```

---

## Task 5: 全量验证

**Files:**
- No source changes expected.

**Step 1: Run focused tests**

```powershell
npm run test:run -- src/tests/server/crm-management-access.test.ts src/tests/app/crm-lead-owner.test.tsx src/tests/server/crm-team-dashboard.test.ts src/tests/app/crm-team-dashboard.test.tsx src/tests/server/crm-follow-up-reminders.test.ts src/tests/app/crm-remind-follow-up-button.test.tsx src/tests/lib/crm-follow-up-reminder-policy.test.ts src/tests/server/crm-follow-up-reminder-scan.test.ts
```

Expected: PASS.

**Step 2: Run full checks**

```powershell
$env:STORAGE_ENCRYPTION_KEY=[Convert]::ToBase64String((New-Object byte[] 32))
npm run test:run
npm run typecheck
npx eslint .
$env:NEXT_DIST_DIR='.next-build'
npx next build --webpack
```

Expected: PASS with no TypeScript, lint or build errors.

**Step 3: Review diff**

- 确认没有新增数据库表或迁移；
- 确认管理权限未扩大 `crm.write`；
- 确认销售仍只能看到本人数据；
- 确认提醒按日去重；
- 确认所有客户资料访问继续经过现有权限过滤。
