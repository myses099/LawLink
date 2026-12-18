# 办公设备分类、借用归还与采购损失实施计划

> **For implementer:** Use TDD throughout. Write failing test first. Watch it fail. Then implement.

**Goal:** 扩展 LMP 设备资产模块，使其支持常见办公设备分类、员工借用与归还、采购信息和报失处理。

**Architecture:** 在现有 `EquipmentAsset`、`EquipmentHandover`、`EquipmentEvent` 上增加可维护类别、保管方式、采购字段、借用申请和丢失事件。借用审批仍通过现有交接表落账，保持“签收才换保管人、归还须行政验收”的不变量。

**Tech Stack:** Next.js 16、React 19、TypeScript、Prisma 5、PostgreSQL、Zod、Vitest。

---

### Task 1: 类别、采购和参考价值领域契约

**Files:**
- Modify: `src/lib/equipment/workflow.ts`
- Create: `src/tests/lib/equipment-lifecycle.test.ts`
- Modify: `src/tests/lib/equipment-label.test.ts` (只更新因类型迁移需要的 fixture)

**Step 1: Write failing tests**

在 `equipment-lifecycle.test.ts` 覆盖：
- 参照价值在未到使用年限、超过使用年限、缺少采购信息时的结果。
- 三类保管方式及临时借用的必填归还日期。
- 固定设备必须填写责任管理员。
- 类别规范化名称会去除首尾空白并统一小写。

Command: `npx vitest run src/tests/lib/equipment-lifecycle.test.ts`
Expected: FAIL because new helpers/schema do not exist.

**Step 2: Implement minimal domain code**

在 `workflow.ts` 增加：
- `EQUIPMENT_CUSTODY_MODES`、`EQUIPMENT_REQUEST_STATES`、`EQUIPMENT_LOSS_RESOLUTIONS` 及中文标签。
- `equipmentCategoryInput`、`equipmentCustodyMode`、`equipmentRegistration` 新字段、`equipmentLoanRequestInput`、`equipmentLoanDecisionInput`、`equipmentLossDecisionInput`。
- `normalizeEquipmentCategoryName` 和 `equipmentReferenceValueCents` 纯函数。
- 金额统一用分、残值率统一用基点。

**Step 3: Verify**

Command: `npx vitest run src/tests/lib/equipment-lifecycle.test.ts src/tests/lib/equipment-label.test.ts`
Expected: PASS.

**Step 4: Commit**

`git add src/lib/equipment/workflow.ts src/tests/lib/equipment-lifecycle.test.ts src/tests/lib/equipment-label.test.ts && git commit -m "feat(equipment): define categories loans and valuation"`

### Task 2: Prisma 模型与迁移

**Files:**
- Modify: `prisma/schema.prisma`
- Create: `prisma/migrations/20261218120000_equipment_office_lifecycle/migration.sql`
- Create: `src/tests/lib/equipment-lifecycle-migration.test.ts`
- Modify: `src/tests/integration/equipment-assets.postgres.test.ts` fixtures

**Step 1: Write failing migration contract tests**

断言迁移包含：
- 预置 19 个常用类别，且包含路由器、交换机、智能音箱、咖啡机、热水器、冰箱、微波炉。
- 旧 PHONE/HEADSET/OTHER 到新类别和保管方式的回填。
- `EquipmentRequest_one_active_per_asset` 与 `EquipmentLossCase_one_open_per_asset` 部分唯一索引。
- 设备提取/固定责任/采购列、申请和丢失表的非空与外键约束。

Command: `npx vitest run src/tests/lib/equipment-lifecycle-migration.test.ts`
Expected: FAIL because migration missing.

**Step 2: Implement schema and SQL**

新增：
- `EquipmentCategoryOption`、`EquipmentCustodyMode`、`EquipmentRequestState`、`EquipmentRequest`、`EquipmentLossStatus`、`EquipmentLossType`、`EquipmentLossResolution`、`EquipmentLossCase`。
- `EquipmentAsset` 的 `categoryId`、`custodyMode`、`fixedResponsibleId`、`department`、采购字段及关系。
- `User` 对新表/责任人的反向关系。
- 迁移先建新结构、插入预置类别并回填旧数据，再删除旧 `category` 列和旧 `EquipmentCategory` 枚举。

**Step 3: Verify**

Command: `npx prisma generate && npx prisma validate && npx vitest run src/tests/lib/equipment-lifecycle-migration.test.ts`
Expected: PASS.

**Step 4: Commit**

`git add prisma/schema.prisma prisma/migrations/20261218120000_equipment_office_lifecycle src/tests/lib/equipment-lifecycle-migration.test.ts src/tests/integration/equipment-assets.postgres.test.ts && git commit -m "feat(equipment): add category loan and loss persistence"`

### Task 3: 建档、资料维护和类别管理

**Files:**
- Modify: `src/lib/equipment/workflow.ts`
- Modify: `src/server/equipment/access.ts`
- Modify: `src/server/equipment/workflow.ts`
- Modify: `src/server/equipment/actions.ts`
- Modify: `src/tests/integration/equipment-assets.postgres.test.ts`

**Step 1: Add failing PostgreSQL tests**

覆盖：
- 登记 LOAN/FIXED/ASSIGNED 设备，固定设备必须关联有效责任人。
- 类别默认保管方式可被单台设备覆盖；停用类别不能用于新登记。
- 管理员新增/编辑类别；非管理员拒绝。
- 管理员更新采购字段并写审计；设备在用、待交接或有申请时禁止改保管方式。
- 金额和参考价值只由管理员读取。

Command: `$env:EQUIPMENT_TEST_DATABASE_URL=...; npx vitest run src/tests/integration/equipment-assets.postgres.test.ts`
Expected: FAIL on new behaviors.

**Step 2: Implement services/actions**

实现 `registerEquipment` 新输入、`updateEquipmentMetadata`、`saveEquipmentCategory`、分类查询。所有创建/更新在事务内锁资产并校验版本；变更保管方式时校验状态、待交接和活动申请。

**Step 3: Verify and commit**

定向 PostgreSQL 测试通过后提交：
`git add src/lib/equipment/workflow.ts src/server/equipment src/tests/integration/equipment-assets.postgres.test.ts && git commit -m "feat(equipment): manage office categories and asset costs"`

### Task 4: 员工借用申请到签收

**Files:**
- Modify: `src/server/equipment/workflow.ts`
- Modify: `src/server/equipment/queries.ts`
- Modify: `src/server/equipment/actions.ts`
- Modify: `src/tests/integration/equipment-assets.postgres.test.ts`
- Modify: `src/tests/integration/equipment-assets.postgres.test.ts`

**Step 1: Add failing PostgreSQL tests**

覆盖：
- 员工只能申请 `LOAN` 且可用设备，必须填写用途和未来归还日期。
- 同一设备或已有待交接时不能创建并行申请。
- 普通员工不能审批；管理员批准后创建 `ISSUE` 交接，保管人仍不变。
- 接收人签收后才变更保管人，申请变为 `COMPLETED`；拒绝申请不创建交接。
- 取消待审批申请释放设备；交接退回/取消后申请变为 `CANCELLED`。
- 固定在用设备不能申请或直接领用；长期配发不能走员工自助借用。

**Step 2: Implement**

新增 `requestEquipmentLoan`、`decideEquipmentRequest`、`cancelEquipmentRequest`、借用列表查询，并让 `decideHandover` 同步关联申请状态。批准在单事务内锁定资产、请求和用户。

**Step 3: Verify and commit**

`git add ... && git commit -m "feat(equipment): add employee loan request workflow"`

### Task 5: 报失快照、处理决定和找回

**Files:**
- Modify: `src/server/equipment/workflow.ts`
- Modify: `src/server/equipment/queries.ts`
- Modify: `src/server/equipment/actions.ts`
- Modify: `src/tests/integration/equipment-assets.postgres.test.ts`

**Step 1: Add failing PostgreSQL tests**

覆盖：
- 报失自动创建一笔开放丢失事件，快照原价和参考价值，取消待确认交接并保留最后保管人。
- 重复报失不产生第二条开放事件。
- 管理员记录处理决定和金额，事件结案并写审计；金额不触碰工资/薪酬数据。
- 普通员工不能处理丢失事件。
- 管理员核对找回后，设备恢复原保管状态且开放事件自动以 `FOUND` 结案。
- 丢失处理列表只向管理员显示采购金额和参考价值。

**Step 2: Implement**

实现 `resolveEquipmentLossCase`、自动创建/结束逻辑与查询，采购快照在报失事务中固定，后续编辑不改历史快照。

**Step 3: Verify and commit**

`git add ... && git commit -m "feat(equipment): track loss cases and valuation snapshots"`

### Task 6: 页面与员工入口

**Files:**
- Modify: `src/app/(app)/assets/page.tsx`
- Modify: `src/app/(app)/assets/new/page.tsx`
- Modify: `src/app/(app)/assets/new/register-equipment-form.tsx`
- Modify: `src/app/(app)/assets/[tag]/page.tsx`
- Modify: `src/app/(app)/assets/[tag]/equipment-forms.tsx`
- Create: `src/app/(app)/assets/available/page.tsx`
- Create: `src/app/(app)/assets/requests/page.tsx`
- Create: `src/app/(app)/assets/categories/page.tsx`
- Create corresponding `_components` client forms

**Step 1: Add UI contract tests**

用服务端/组件测试确认：
- 普通员工看不到序列号、采购金额、参考价值和其他人申请。
- 固定资产显示位置、责任部门和责任人，不出现个人领用按钮。
- 临时借用设备向员工显示申请表单；管理员看到审批入口。
- 管理员可在详情编辑资料和处理开放丢失事件。

**Step 2: Implement UI**

复用墨案 `PageHeader`、`Panel`、`Tag`、`EmptyState` 和现有表单组件。保持主操作在顶栏或面板内唯一，不添加原生 `alert/confirm`。

**Step 3: Verify**

运行相关 Vitest、`npx tsc --noEmit`、`npm run lint`、生产构建，并用 GEO 验收桌面和窄屏。

**Step 4: Commit**

`git add ... && git commit -m "feat(equipment): add loan loss and category workspaces"`

### Task 7: 文档、技能和发布验证

**Files:**
- Modify: `C:/Users/Administrator/.codex/skills/lawlink-equipment-assets/SKILL.md`
- Create: `docs/verification/2026-12-18-equipment-office-lifecycle.md`

**Step 1:** 更新技能中的类别、保管方式、借用申请、采购快照、丢失处理和发布验收步骤。
**Step 2:** 运行技能校验、全量相关测试、隔离 PostgreSQL 完整迁移、生产构建和 GEO。
**Step 3:** 按 `lawlink-nas-release` 备份当前生产并只把本次设备模块变更叠加到当前线上版本，发布后验证健康、业务计数、权限和真实页面。
