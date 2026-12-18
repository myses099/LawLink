BEGIN;

-- 行政是固定内置角色，但部分已部署库没有保留初始 RoleDefinition 行，
-- 导致岗位页能看到“行政”，用户页却无法选择。此处幂等补齐定义与权限，
-- 不自动改派任何现有账号。
INSERT INTO "RoleDefinition" (
  "id", "name", "normalizedName", "description", "active", "version", "updatedAt"
)
VALUES (
  'cmrolesadministrative00001',
  '行政',
  '行政',
  '公告、律所公共资料、快递、设备资产及外部联系人维护；审批另按事项授权。',
  true,
  1,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("id") DO UPDATE SET "active" = true;

INSERT INTO "RolePermission" ("roleId", "permissionKey", "scope") VALUES
  ('cmrolesadministrative00001', 'announcements.manage', 'ALL'),
  ('cmrolesadministrative00001', 'firm-files.manage', 'ALL'),
  ('cmrolesadministrative00001', 'equipment.manage', 'ALL'),
  ('cmrolesadministrative00001', 'express.manage', 'OWN'),
  ('cmrolesadministrative00001', 'contacts.manage', 'OWN'),
  ('cmrolesadministrative00001', 'seals.request', 'OWN')
ON CONFLICT ("roleId", "permissionKey") DO NOTHING;

UPDATE "RolePermission"
SET "scope" = 'ALL'
WHERE "roleId" = 'cmrolesadministrative00001'
  AND "permissionKey" = 'equipment.manage';

UPDATE "RoleDefinition"
SET "description" = '公告、律所公共资料、快递、设备资产及外部联系人维护；审批另按事项授权。'
WHERE "id" = 'cmrolesadministrative00001'
  AND "description" = '公告、律所公共资料、快递及外部联系人维护；审批另按事项授权。';

COMMIT;
