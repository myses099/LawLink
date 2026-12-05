# CRM 外呼号码库存与永久禁呼回填

脚本：`scripts/backfill-crm-dial-blocks.ts`

该脚本只用于非生产测试、预发布演练或经批准的迁移窗口。当前任务阶段不执行
生产回填。

## 安全门禁

- `NODE_ENV=production` 永远拒绝执行，即使设置了非生产标记。
- Prisma 连接串的 host、数据库名或 schema 含
  `production/prod/live/shared` 时拒绝执行。
- 仅做 URL 名称启发式检查不够。dry-run 和 apply 都必须显式设置：

```text
CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION=1
```

- `--apply` 还要求 `--actor-id` 指向在职系统超级管理员。
- `--dry-run` 只统计，不写 `CrmPhoneNumber` 或 `CrmDialBlock`。
- `--apply` 按批次和单个来源事务执行；中断后可幂等重跑。

## 命令

```bash
CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION=1 \
NODE_ENV=test \
DATABASE_URL='postgresql://.../lawlink_integration?schema=crm_dialer_test_example' \
npx tsx scripts/backfill-crm-dial-blocks.ts --dry-run --batch-size 100
```

执行前再次核对 `NODE_ENV`、数据库 URL 与 actor；任何一项不确定都应停止。
```bash
CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION=1 \
NODE_ENV=test \
DATABASE_URL='postgresql://.../lawlink_integration?schema=crm_dialer_test_example' \
npx tsx scripts/backfill-crm-dial-blocks.ts \
  --apply \
  --actor-id '<super-admin-user-id>' \
  --batch-size 100
```

Windows PowerShell：

```powershell
$env:NODE_ENV = "test"
$env:CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION = "1"
$env:DATABASE_URL = "postgresql://.../lawlink_integration?schema=crm_dialer_test_example"
npx tsx scripts/backfill-crm-dial-blocks.ts --dry-run --batch-size 100
```

PowerShell 的 `--apply` 使用同一组环境变量，并追加 `--apply` 与
`--actor-id '<super-admin-user-id>'`。
