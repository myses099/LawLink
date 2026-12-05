# 电脑控制安卓自动外呼一期验收记录

> 更新：2026-12-06  
> 分支：`feature/crm-desktop-dialer-phase1`  
> 代码基线：`7e11a3d` 及本验收提交  
> 生产状态：未部署、未迁移、未修改生产数据

## 1. 交付范围

已交付：

- 桌面端 `/crm/call-console` 外呼控制台。
- 手机设备一次性配对、撤销、在线状态与最近心跳。
- 销售会话开始、暂停、继续和结束。
- 60 秒自动暂停和通话中快捷结果。
- 接通后领取客户、创建默认跟进和企业 24 小时冷却。
- 已加微信 14 天、明确拒绝 90 天、投诉/收案/案件/成交永久禁呼。
- 员工级企业锁、号码级和企业级频控。
- Android 受控拨号终端、前台服务、加密令牌和通话结果回传。
- 精确 CallLog 模式与无通话记录权限时的基础模式。

不包含：

- 通话录音、实时转写或 AI 通话内容分析。
- 自动添加微信。
- iPhone 自动拨号。
- 云电话、SIP 或运营商分钟数。
- 读取通讯录、短信或与本次拨号无关的历史通话。

## 2. 主要提交

| 提交 | 内容 |
|---|---|
| `6cd861e` | 外呼会话与结果状态机 |
| `96e7512` | 自动负责人结果与时间戳修正 |
| `0248816` | 并发归属与企业禁呼竞态 |
| `8d48b5d` | 桌面端外呼控制台 |
| `2e53a38` | 60 秒通话中处理与会话绑定 |
| `9e3b8c4` | Capacitor Android 壳层 |
| `16cdd56` | 迟到事件、投诉收口与会话隔离 |
| `51c6287` | 投诉真实入口和 `CALL_ENDED` 回归 |
| `7e11a3d` | Kotlin 外呼服务、加密、CallLog 匹配和 APK |

## 3. 自动验证结果

### 3.1 桌面端与业务单元/组件

- 外呼相关 Vitest：`68 passed`。
- 覆盖权限、在线门禁、当前/待处理双通话、60 秒四项操作、负责人后补、
  只读账号、导航、迟到事件、投诉、会话隔离和 Android 契约。
- `npx tsc --noEmit`：通过。
- `npm run lint -- --quiet`：通过。

### 3.2 PostgreSQL

独立临时 PostgreSQL 实例、独立 schema、合成数据运行：

| 测试文件 | 通过数 |
|---|---:|
| `crm-dialer-migration.postgres.test.ts` | 29 |
| `crm-dialer-blocks.postgres.test.ts` | 12 |
| `crm-dialer-entry-hooks.postgres.test.ts` | 16 |
| `crm-dialer-candidates.postgres.test.ts` | 5 |
| `crm-dialer-commands.postgres.test.ts` | 11 |
| `crm-dialer-pagination.postgres.test.ts` | 2 |
| `crm-dialer-session-cursor.postgres.test.ts` | 3 |
| `crm-dialer-global-order.postgres.test.ts` | 1 |
| `crm-dialer-global-order-command.postgres.test.ts` | 1 |
| `crm-dialer-session-outcomes.postgres.test.ts` | 10 |
| `crm-dialer.postgres.test.ts` | 3 |
| **合计** | **93** |

运行后结果：

```text
CRM_COUNTER_SCHEMA_REMOVED=...
CRM_COUNTER_SCHEMA_PATTERN_REMAINING=0
CRM_PUBLIC_BUSINESS_TABLES_UNCHANGED=true
CRM_TEST_ENV_RESTORED=true
CRM_DIALER_E2E=PASS
```

### 3.3 Android

环境：

- JDK 21.0.13.1
- Android SDK Platform 35
- Android Build Tools 35.0.0
- Capacitor 7.6.11
- Kotlin 2.1.21
- ASCII 构建输出：`D:\LawLinkAndroidBuild`

结果：

- Kotlin `CallLogMatcherTest`：7 passed。
- Android 样板单测：1 passed。
- Android Lint：通过。
- `assembleDebug`：通过。
- 调试 APK：
  `D:\LawLinkAndroidBuild\app\outputs\apk\debug\app-debug.apk`
- APK SHA-256：
  `A04F4C8266EC155C93509510BC4391C6B93A950DBCBD68DC76285A1135CBE261`

APK 验证：

- applicationId：`cn.hlhlawyer.lawlink.dialer`
- 前台服务：`OutboundDialService`，`specialUse`，非导出。
- 应用自声明权限为七项；APK 另含 AndroidX 自动生成的签名级
  `DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`，不是用户隐私权限。
- 无通讯录、短信、录音权限。

## 4. CallLog 两种模式

### 精确结果模式

Android 的 `READ_CALL_LOG` 是 hard-restricted 权限。只有受管设备通过
MDM / Device Owner 或受控安装器加入白名单后，才应授予该权限。

获得权限时：

- 仅查询本次号码和拨号时间窗口。
- 只接受一条匹配的外呼记录。
- `0` 秒为未接，`<10` 秒为短通话，`>=10` 秒为接通。
- 重复行、双卡归属不明或匹配不到记录时为 `UNKNOWN`，不自动重拨。

### 基础外呼模式

未获得 `READ_CALL_LOG` 时：

- 自动拨号、60 秒暂停和电脑端快捷处理仍可用。
- 技术结果用系统通话状态和计时估算。
- 页面和部署文档明确提示精度降级。
- 不申请默认电话应用角色，不接管系统拨号盘。

## 5. 设备配对与启动

1. 安装公司签名或当前调试 APK。
2. 打开“LawLink 外呼”，填写 HTTPS 服务器地址。
3. 在电脑端 `/crm/call-console` 生成一次性配对码。
4. 手机输入 12 位配对码并绑定。
5. 点击“授予电话与通知权限”。
6. 精确模式设备由 MDM 预先授权 `READ_CALL_LOG`，然后再授予通话记录权限。
7. 点击“启动外呼服务”，保持联网和前台服务通知。
8. 回电脑端选择在线手机并开始自动外呼。

## 6. 真机测试矩阵

当前没有通过 ADB 连接的实体手机，因此以下项目仍须现场验收：

| 项目 | 华为/荣耀 | 小米 | OPPO/vivo | 三星 |
|---|---:|---:|---:|---:|
| 首次权限引导 | [ ] | [ ] | [ ] | [ ] |
| 精确 CallLog 模式 | [ ] | [ ] | [ ] | [ ] |
| 基础模式降级 | [ ] | [ ] | [ ] | [ ] |
| 锁屏自动拨号 | [ ] | [ ] | [ ] | [ ] |
| 双卡默认 SIM | [ ] | [ ] | [ ] | [ ] |
| 60 秒暂停 | [ ] | [ ] | [ ] | [ ] |
| 撤销设备停止 | [ ] | [ ] | [ ] | [ ] |
| 断网补传 | [ ] | [ ] | [ ] | [ ] |

厂商省电策略、自启动限制和锁屏后台启动必须在代表机型上逐项确认。

## 7. 生产迁移锁评估

涉及的既有表唯一索引：

- `Contact_id_clientId_key`：`Contact(id, clientId)`
- `SalesLead_id_clientId_key`：`SalesLead(id, clientId)`
- `CrmOperationReceipt_dial_pair_operationId_key`：
  `CrmOperationReceipt(operationId)`，部分唯一索引

本次采用临时小数据 schema 验证了迁移正确性，但没有生产规模克隆，不能据此
批准生产维护窗口。上线前必须另行取得批准并记录：

1. 三张表行数、表大小、索引大小和膨胀率。
2. 在脱敏生产规模克隆上的实际索引耗时。
3. `lock_timeout`、维护窗口和失败回滚方案。
4. 是否改为单独批准的 concurrent-index 迁移。

只读预检 SQL 见 `docs/deploy/CRM-DIALER-MIGRATION-PREFLIGHT.sql`。

生产库本次保持不动。

## 8. 回滚

优先使用应用级回滚，不要求回滚 Schema：

1. 将 `CrmDialSettings.enabled` 设为 `false`，停止下发新指令。
2. 撤销全部安卓外呼设备。
3. 结束未完成会话并取消待执行指令。
4. 保留 `CrmDialAttempt / CrmDialBlock / AuditLog` 供审计。
5. 如需停用入口，可移除导航与部署版本，不删除历史外呼数据。

## 9. 已知限制

- 手机必须保持联网和外呼服务运行。
- 精确结果依赖受管设备的 `READ_CALL_LOG` 授权。
- 基础模式的结果精度低于 CallLog 模式。
- 当前未完成实体手机兼容性验收。
- 当前仅交付调试 APK；正式分发必须配置公司 release keystore。
- 生产数据库迁移和生产发布仍需单独授权。
