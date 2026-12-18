import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationPath = path.join(
  process.cwd(),
  "prisma/migrations/20261218110000_restore_administrative_role/migration.sql",
);

describe("行政岗位恢复迁移", () => {
  it("补建行政岗位并授予管理设备资产权限", () => {
    expect(fs.existsSync(migrationPath)).toBe(true);
    const sql = fs.readFileSync(migrationPath, "utf8");
    expect(sql).toContain('cmrolesadministrative00001');
    expect(sql).toContain("INSERT INTO \"RoleDefinition\"");
    expect(sql).toContain("'equipment.manage'");
    expect(sql).toContain("ON CONFLICT");
  });
});
