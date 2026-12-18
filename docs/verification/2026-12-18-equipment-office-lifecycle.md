# 2026-12-18 办公设备生命周期发布验收

> 分支：`feature/equipment-office-lifecycle-20261218`  
> 代码基线：`dd4b95dad0e07a907ae573bef227a7695e509373`  
> 生产镜像：`lawlink-app:20261218-equipment-office-lifecycle-r2-39ceca9`  
> 镜像 digest：`sha256:b4233ce348e978ea8d0895ca33b4b16d02feabdbf4bc8394239e0fdd06420aa2`  
> 生产状态：已切换、已完成迁移、只读页面验收通过

## 1. 发布范围

- 预置 19 个办公设备类别，包含路由器、交换机、智能音箱、咖啡机、
  热水器、冰箱、微波炉等办公和公共电器。
- 支持长期配发、临时借用、固定在用三种保管方式。
- 员工可查看空闲可借设备并提交借用申请；行政审批后，申请人核对设备与配件
  并本人签收；归还由行政验收，验收通过后才解除保管关系。
- 设备可登记购置日期、含税实付金额、供应商、采购单或发票号、保修截止日期、
  预计使用月数、预计残值率和费用归属部门，并按直线法展示参考剩余价值。
- 报失保存采购和价值快照，行政填写处理决定、说明和协商金额后结案；
  管理员刷新详情仍可回看结案记录。
- 修复“岗位管理中存在行政，但用户新增和编辑时选不到行政”的问题。
  内置行政岗位 ID 为 `cmrolesadministrative00001`，迁移幂等补建岗位并授予
  `equipment.manage / ALL`，不自动改派任何已有账号。
- 延续既有盘点、交接、配件核验、人员停用接管、二维码标签、站内通知和审计。

未包含：

- 自动到期提醒。
- 预约占用日历。
- 厂商附件上传。
- 完整财务折旧。
- 自动工资或薪酬扣款。

现有归还是日期字段、逾期筛选、完整审批签收归还链、丢失处理留痕和参考价值
评估，可作为后续提醒和财务规则的输入。

## 2. 主要提交与 GEO 验收修复

| 提交 | 内容 |
|---|---|
| `ea90735` | 员工借用申请与审批、签收、归还流程 |
| `2c882cc` | 采购信息、直线参考价值和报失快照 |
| `ab32ff6` | 办公类别、丢失处理及管理工作区 |
| `c4624db` | 行政岗位权限和用户选择说明 |
| `dd4b95d` | 修复可借用详情权限口径和丢失结案历史回看 |

本机 GEO 实际走完员工申请、行政审批、本人签收、归还验收、采购估价、报失
结案和管理员刷新回看时，发现并修复两处问题：

1. 可借用列表和详情原先使用不同查询口径，员工能看到空闲设备但点击详情返回
   404。现统一使用 `availableLoanScope()`，同时允许普通员工读取本人活动申请
   对应设备及批准后待本人签收设备。
2. 丢失结案后案件状态为 `CLOSED`，原详情只查询开放案件，导致处理决定和金额
   消失。现管理员读取最近丢失记录，详情独立展示“最近丢失处理记录”；
   普通员工仍不返回丢失历史和管理金额。

## 3. 本地验证

- 修复后定向单元测试：12 项通过。
- 修复后真实 PostgreSQL 集成测试：18 项通过，覆盖可借列表与详情共享口径、
  本人活动申请、签收后继续可见、归还后重新可借、丢失结案历史及员工字段隔离。
- 全量 Vitest：2962 项通过、120 项跳过；另有 2 项既有环境失败，不作为本次
  功能回归。
- `npx tsc --noEmit`、相关 ESLint、Prisma 校验通过。
- 生产模式构建通过，73 个静态页面生成成功。
- 本机 GEO 完成完整借用归还链、固定设备信息隔离、采购估价、报失结案回看；
  390px 与 391px 五个资产页面无横向溢出。

## 4. 发布源、镜像与门禁

- NAS 发布源：`/volume1/docker/equipment-lifecycle-source-20261218-r2`
- 发布 overlay：`equipment-lifecycle-overlay-dd4b95d.tar.gz`
- overlay SHA256：
  `09a1b18fe0085cabd3cf872cd96ca938c99da1ee81e76fa3d10184651a801eee`
- 源目录迁移总数：51。
- 镜像架构：`linux/arm64`，容器内 Node 架构：`arm64`。
- BUILD_ID：`t-U-dojcYtDK2lnJrdeSV`
- Revision：
  `39ceca90d48394cfe68c89d6b3d810a1da3faa02+equipment-office-lifecycle-r2`
- 任务提交标签：`dd4b95dad0e07a907ae573bef227a7695e509373`
- 镜像内检查：`RELEASE_IMAGE_OK`、`INSPECT_OK`。
- 镜像内 `prisma validate`、完整 `tsc --noEmit --incremental false` 和本次相关
  ESLint：全部通过，日志以 `CODE_GATE_OK` 结束。

## 5. 备份与迁移

- 复用当天完整备份：
  `/backups/pre-ai-ledger-reconciliation-20261217T203816Z`
- 备份 manifest 已更新为最终 r2 发布链：
  - previousImage：`lawlink-app:20261218-ai-ledger-reconciliation-39ceca9`
  - nextImage：`lawlink-app:20261218-equipment-office-lifecycle-r2-39ceca9`
- `database.dump`、`storage.tar.gz`、`imports.tar.gz`、`runtime-config.tar.gz`、
  `postgres.list`、`manifest.json` 六项 SHA256 全部通过。
- `pg_restore --list` 和三个 tar 归档可读性复核通过。
- 自动备份仍关闭；本次是手动复用并校验的完整恢复点。

切换前：

- 完成迁移数：49。
- Client：317629；SalesLead：315381；AI 台账：11081；Matter：1；User：7。
- 行政岗位：0；`equipment.manage` 授权：0。
- EquipmentAsset、EquipmentHandover、EquipmentEvent：均为 0。
- 活动外呼指令：0；3 个外呼会话均为 `PAUSED`。

切换后：

- 完成迁移数：51，新增：
  `20261218110000_restore_administrative_role`、
  `20261218120000_equipment_office_lifecycle`。
- Client、SalesLead、AI 台账、Matter 和 User 计数未减少。
- Office 类别：19；7 个指定类别全部存在。
- 行政岗位：1；`equipment.manage / ALL` 授权：1；行政账号仍为 0。
- EquipmentAsset、EquipmentHandover、EquipmentEvent、EquipmentRequest、
  EquipmentLossCase：均为 0。
- 全部 public 索引 `indisvalid/indisready` 异常数：0。
- 活动外呼指令：0；3 个外呼会话继续保持 `PAUSED`。

## 6. 生产验收

- `lawlink-app`：running、healthy、重启数 0。
- `lawlink-init`：exited 0。
- `lawlink-db`：running、healthy；`lawlink-caddy`：running。
- 切换后等待 30 秒复查，app `StartedAt` 保持
  `2026-12-18T07:24:02.215765561Z`，未发生重启循环。
- 公网：
  - `/api/health`：200
  - `/api/ready`：200
  - `/login`：200
  - 匿名 `/assets`：307 跳转登录
  - 匿名 `/assets/new`：307 跳转登录
- 服务端日志中 React #441、Prisma 和数据库约束错误为 0。
- 日志中的 `Failed to find Server Action` 均来自切换前已打开标签页；GEO
  新开并刷新后的生产页面未复现。
- GEO 生产只读验收：
  - 超级管理员可打开资产台账，资产总数为 0。
  - 登记设备页显示 19 个类别；7 个指定办公类别无缺失；保管方式为
    长期配发、临时借用、固定在用。
  - 设备类别、可借用与公共设备、借用审批页面均正常加载且无错误文本。
  - 用户与岗位页“新增用户”角色下拉明确包含“行政”。
  - 未使用真实账号创建、修改或删除任何生产资产。

## 7. 回滚

上一运行镜像 `lawlink-app:20261218-ai-ledger-reconciliation-39ceca9`
及历史 `lawlink-app:*` 镜像均保留。r1
`lawlink-app:20261218-equipment-office-lifecycle-39ceca9` 未切换上线，不作为
运行版本。本次迁移为新增表和权限补建，应用回滚前仍须结合迁移 SQL 评估
数据库兼容性。
