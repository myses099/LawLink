-- LawLink CRM 外呼迁移生产锁评估（只读）
-- 在脱敏生产规模克隆上执行；不要直接在生产库执行维护或索引操作。

SET statement_timeout = '30s';

SELECT
  c.relname AS table_name,
  s.n_live_tup,
  s.n_dead_tup,
  pg_size_pretty(pg_table_size(c.oid)) AS table_size,
  pg_size_pretty(pg_indexes_size(c.oid)) AS index_size,
  pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_user_tables AS s ON s.relid = c.oid
WHERE n.nspname = current_schema()
  AND c.relname IN ('Contact', 'SalesLead', 'CrmOperationReceipt')
ORDER BY c.relname;

SELECT
  schemaname,
  relname AS table_name,
  seq_scan,
  idx_scan,
  n_tup_ins,
  n_tup_upd,
  n_tup_del,
  autovacuum_count,
  last_autovacuum,
  last_analyze
FROM pg_stat_user_tables
WHERE schemaname = current_schema()
  AND relname IN ('Contact', 'SalesLead', 'CrmOperationReceipt')
ORDER BY relname;

SELECT
  tablename,
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = current_schema()
  AND tablename IN ('Contact', 'SalesLead', 'CrmOperationReceipt')
ORDER BY tablename, indexname;

-- 如果测试克隆已批准安装 pgstattuple，可取消注释后评估实际膨胀：
-- CREATE EXTENSION IF NOT EXISTS pgstattuple;
-- SELECT * FROM pgstattuple('"Contact"');
-- SELECT * FROM pgstattuple('"SalesLead"');
-- SELECT * FROM pgstattuple('"CrmOperationReceipt"');
