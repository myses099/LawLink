# AI 外呼意向客户接入 LMP 实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 将外呼平台 A/B 意向客户幂等同步到 LMP 公海。

**Architecture:** LMP 通过官方 MCP TypeScript SDK 以只读凭据发现外呼任务，拉取 A/B 记录和质检结论，经统一映射和手机号去重后写入现有客户、公海线索和沟通记录。配置存 `SystemSetting`，定时任务挂在现有 cron，管理员在独立页面配置和手工同步。

**Tech Stack:** Next.js 16、React 19、Prisma/PostgreSQL、TypeScript、Zod、Vitest、MCP TypeScript SDK。

---

### Task 1: Prisma 模型与迁移

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261210190000_ai_outbound_integration/migration.sql`
- Create: `src/tests/lib/crm-ai-outbound-schema.test.ts`

**Steps:**
1. 写测试，断言存在 `AiOutboundLeadRecord`、状态枚举、`provider + externalRecordId` 唯一键、手机号盲索引字段和关联到客户/线索/活动的外键。
2. 运行 `npx vitest run src/tests/lib/crm-ai-outbound-schema.test.ts`，确认失败。
3. 增加模型与迁移；只存 `phoneKey`、`phoneLast4`、摘要和元数据，不存录音/逐字稿。
4. 运行同一测试至通过。
5. 运行 `npx prisma validate` 和 `npx prisma generate`。

### Task 2: 加密配置读写

**Files:**
- Create: `src/lib/crm/ai-outbound/settings.ts`
- Create: `src/tests/server/ai-outbound-settings.test.ts`

**Steps:**
1. 测试默认 URL、启用/自动同步开关、Key 加密、留空保留、清除 Key 和公共配置脱敏。
2. 运行测试确认失败。
3. 使用现有 `encryptBuffer/decryptBuffer`，以 `SystemSetting key=aiOutboundSettings` 实现。
4. 确认测试通过。

### Task 3: MCP 客户端

**Files:**
- Modify: `package.json` / `package-lock.json`
- Create: `src/lib/crm/ai-outbound/mcp-client.ts`
- Create: `src/tests/server/ai-outbound-mcp-client.test.ts`

**Steps:**
1. 安装官方 `@modelcontextprotocol/sdk`。
2. 写测试验证 Bearer 认证、初始化、`tools/list`、`tools/call`、超时和错误转换；用注入 transport/client 避免真实网络。
3. 运行测试确认失败。
4. 实现可关闭连接的最小客户端。
5. 增加手工探测脚本以真实读取任务和 A/B 记录，确认工具 schema。

### Task 4: 候选映射与手机号去重

**Files:**
- Create: `src/lib/crm/ai-outbound/mapper.ts`
- Create: `src/tests/lib/ai-outbound-mapper.test.ts`

**Steps:**
1. 写测试覆盖：
   - 只接受 `intention_results` 1/2。
   - 规范化手机号并生成 `phoneKey`。
   - 提取质检理由、标签、通话时间、时长。
   - 无手机号或非法意向的记录拒绝。
2. 运行测试确认失败。
3. 实现纯函数映射：`A`/`B`、标题、摘要、来源名、去重键。
4. 测试通过。

### Task 5: 拉取与写入核心

**Files:**
- Create: `src/server/crm/ai-outbound/source.ts`
- Create: `src/server/crm/ai-outbound/importer.ts`
- Create: `src/tests/server/ai-outbound-sync.test.ts`
- Create: `src/tests/integration/ai-outbound.postgres.test.ts`

**Steps:**
1. 写单元测试验证新客户、已有客户无开放线索、已有开放线索、永久禁呼、同通话重复同步五种分支。
2. 写 PostgreSQL 集成测试验证唯一键、手机号复用、负责人不变和活动追加。
3. 运行测试确认失败。
4. 复用 `ensureClientSource`、`createSalesLeadCore`、`syncPhoneInventoryForClientTx`、`CrmDialBlock`、`auditTx`。
5. 实现每通记录独立事务和结果状态；重复记录返回 `ALREADY_IMPORTED`。
6. 测试通过。

### Task 6: 同步编排、预览和手工触发

**Files:**
- Create: `src/server/crm/ai-outbound/sync.ts`
- Create: `src/server/crm/ai-outbound/actions.ts`
- Create: `src/tests/server/ai-outbound-actions.test.ts`

**Steps:**
1. 写测试验证 discovery 只含非测试外呼任务、每任务只拉 A/B、单次数量上限、结果汇总和审计。
2. 运行测试确认失败。
3. 实现 `previewAiOutboundSync` 和 `syncAiOutboundLeads`；预览不写客户/线索。
4. 手工同步和自动同步共用同一核心。
5. 测试通过。

### Task 7: 每月/每 5 分钟定时器

**Files:**
- Create: `src/server/cron/ai-outbound-sync-cron.ts`
- Modify: `src/server/cron/scheduler.ts`
- Create: `src/tests/server/cron-ai-outbound-sync.test.ts`
- Modify: `src/tests/lib/nas-deployment-contract.test.ts`（仅当定时器数量断言需要）

**Steps:**
1. 写测试验证设置关闭时不注册、启用时注册 `*/5 * * * *`、异常写失败审计。
2. 运行测试确认失败。
3. 使用 PostgreSQL advisory lock 防多实例重复同步。
4. 注册 cron 并更新定时任务数量/说明。
5. 测试通过。

### Task 8: 管理员页面和导航

**Files:**
- Create: `src/app/(admin)/admin/ai-outbound/page.tsx`
- Create: `src/app/(admin)/admin/ai-outbound/_components/ai-outbound-settings-form.tsx`
- Create: `src/tests/app/admin-ai-outbound.test.tsx`
- Modify: `src/components/layout/admin-shell.tsx`

**Steps:**
1. 写组件测试，覆盖未配置、保存 Key、测试连接、预览 A/B、执行同步和显示错误。
2. 运行测试确认失败。
3. 页面仅系统管理员可进；显示脱敏 Key、自动同步开关、最近同步、最近记录和手工操作。
4. 增加导航“AI 外呼接入”到“系统接入”组。
5. 测试通过。

### Task 9: 真实 MCP 联调与安全清理

**Files:**
- Modify: `src/server/settings/external-call-stats.ts`
- Create: `docs/verification/2026-12-10-ai-outbound-integration.md`

**Steps:**
1. 用已创建只读凭据实际调用 `task_list`、`task_records_list`、`task_records_quality_check`。
2. 预览真实 B 级记录，脱敏展示手机号，确认不写库。
3. 在隔离测试库导入同一记录两次，核对客户=1、线索=1、活动=1。
4. 运行目标测试、类型检查和相关回归测试。
5. 验证日志和页面不含明文 Key；临时凭据文件在配置入库后安全删除。

### Task 10: 最终验证

**Commands:**
- `npx vitest run src/tests/lib/crm-ai-outbound-schema.test.ts src/tests/server/ai-outbound-settings.test.ts src/tests/server/ai-outbound-mcp-client.test.ts src/tests/lib/ai-outbound-mapper.test.ts src/tests/server/ai-outbound-sync.test.ts src/tests/server/ai-outbound-actions.test.ts src/tests/server/cron-ai-outbound-sync.test.ts src/tests/app/admin-ai-outbound.test.tsx`
- `npm run typecheck`
- 相关 Prisma 集成测试（使用项目测试库）

**Expected:** 全部通过；真实 MCP 可读取 A/B；重复同步不新增任何重复主体。
