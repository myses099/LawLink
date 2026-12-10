# AI 外呼意向客户接入 LMP 设计

**日期：** 2026-12-10  
**状态：** 已批准，进入实施

## 目标

将智能外呼平台判定为 A 级或 B 级的意向客户自动同步到 LawLink/LMP 客户公海，并保证重复同步不重复建档、已有客户不重复创建、永久禁呼号码不重新入池。

## 平台能力核实

- 外呼平台原生提供 MCP：`https://ai.telrobot.top/cli/mcp`
- 已创建 30 天只读凭据，仅授予：
  - `task.read`
  - `task.record.read`
- 已实际完成 MCP `initialize`、`tools/list`、`tools/call`。
- 可用工具：
  - `task_list`
  - `task_records_list`
  - `task_records_quality_check`
  - `task_records_transcript`
  - `task_customers_by_intention`
  - `task_stat`
- `task_records_list` 支持按 `intention_tags: ["1", "2"]` 精确筛选 A/B。
- 通话唯一 ID 为 `record.id`。
- B 级样例可读取手机号、通话时间、时长、意向等级、质检理由和 AI 标签。

## 数据映射

| 外呼字段 | LMP 字段 |
| --- | --- |
| `record.id` | 同步记录唯一键 |
| `task_id` / 任务名 | 来源、审计上下文 |
| `callee` | `Client.phone`、`SalesLead.contactPhone`、`CrmPhoneNumber` |
| `intention_results=1` | `LeadIntentLevel.A` |
| `intention_results=2` | `LeadIntentLevel.B` |
| 质检理由 / AI 标签 | `SalesLead.summary`、`ClientActivity.summary` |
| `calldate` | `ClientActivity.occurredAt` |
| `duration` | 活动摘要中的通话时长 |

## 同步规则

1. 自动发现全部非测试外呼任务。
2. 每 5 分钟拉取任务中的 A/B 通话记录。
3. `provider + externalRecordId` 幂等；同一通话永远不会创建第二条线索。
4. 按规范化手机号盲索引匹配已有客户：
   - 新客户：创建 `Client` 和公海 `SalesLead`。
   - 已有客户但无未关闭线索：新增公海线索。
   - 已有未关闭线索：追加 AI 外呼活动，不改变原负责人。
   - 永久禁呼号码：跳过并记录原因。
5. 新线索：
   - `poolStatus=POOL`
   - `ownerId=null`
   - `stage=CONTACTED`
   - `intentLevel=A|B`
   - 来源为 `AI外呼 / {任务名}`
6. 不保存原始录音地址和完整逐字稿；只保存质检理由、AI 标签和通话元数据。
7. 所有自动导入写审计；失败记录可见并可人工重试。

## 安全边界

- MCP Key 使用现有 `STORAGE_ENCRYPTION_KEY` AES-256-GCM 加密存于 `SystemSetting`。
- 前端仅显示“已配置”和脱敏标识，不回传明文 Key。
- 第一版不申请平台写权限，不修改外呼任务、号码或通话结果。
- 同步只允许系统管理员触发和查看配置。

## 非目标

- 不做 LMP → 外呼平台的任务创建或停止外呼。
- 不把录音或完整逐字稿复制进 LMP。
- 第一版不自动把高意向线索指定给某个销售，统一进入公海。

## 验收标准

- 只有 A/B 记录会入库。
- 同一 `record.id` 同步两次，客户、线索和活动均不重复。
- 新号码生成 1 个客户、1 个公海线索和 1 条 AI 通话活动。
- 已有客户且销售正在跟进时，只追加活动，不更改负责人。
- 永久禁呼号码不入池。
- 管理员页面可保存凭据、测试连接、预览、手工同步并查看最近结果。
- 定时任务每 5 分钟执行，失败写审计且不静默。

