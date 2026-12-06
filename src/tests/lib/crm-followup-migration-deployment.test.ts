// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS = [
  "20261206050000_crm_team_followup_dashboard",
  "20261206060000_crm_followup_reminder_notification_lock",
  "20261206120000_crm_followup_reminder_scan_indexes",
] as const;
const EXPECTED_INDEXES = [
  "ClientActivity_createdById_outcome_visitAt_idx",
  "Notification_refType_refId_createdAt_idx",
  "ClientFollowUp_status_dueAt_idx",
  "SalesLead_poolStatus_closedAt_ownerId_idx",
] as const;

const root = process.cwd();
const migrationPath = (name: string) =>
  path.join(root, "prisma/migrations", name, "migration.sql");
const concurrentIndexPath = path.join(
  root,
  "prisma/concurrent-indexes/20261206-crm-team-followup.sql",
);

const stripSqlComments = (sql: string) =>
  sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");

describe("CRM 跟进提醒迁移的生产部署安全性", () => {
  it.each(MIGRATIONS)(
    "%s 只负责 Prisma 记账且不创建索引",
    async (name) => {
      const sql = await fs.readFile(migrationPath(name), "utf8");
      const executableSql = stripSqlComments(sql);

      expect(executableSql).not.toMatch(
        /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i,
      );
      expect(sql).toContain("prisma/concurrent-indexes/");
      expect(sql).toContain("scripts/prisma-migrate-deploy.mjs");
    },
  );

  it("独立并发索引 SQL 包含全部四个幂等索引和锁超时", async () => {
    const sql = await fs.readFile(concurrentIndexPath, "utf8");
    const executableSql = stripSqlComments(sql);
    const indexStatements = executableSql.match(
      /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b[^;]*;/gim,
    );

    expect(sql).toContain("SET lock_timeout = '5s';");
    expect(indexStatements).toHaveLength(EXPECTED_INDEXES.length);
    for (const statement of indexStatements ?? []) {
      expect(statement.trim()).toMatch(
        /^CREATE INDEX CONCURRENTLY IF NOT EXISTS\b/i,
      );
    }
    for (const indexName of EXPECTED_INDEXES) {
      expect(executableSql).toContain(`"${indexName}"`);
    }
    expect(executableSql).not.toMatch(
      /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)/i,
    );
    expect(executableSql).not.toMatch(/\bBEGIN\b/i);
    expect(executableSql).not.toMatch(/\bCOMMIT\b/i);
  });
});
