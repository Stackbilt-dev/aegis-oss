-- task_audit_chain: the scheduler's hash-linked task audit trail (aegis-oss#107).
-- task-audit.ts always wrote to this table, but no schema created it, so on
-- installs built from this repo every audit write was silently skipped.
--
-- Apply to an existing database:
--   npx wrangler d1 execute <db> --remote --file=migrations/0005_task_audit_chain.sql
-- Fresh installs get the table from schema.sql. IF NOT EXISTS keeps this safe
-- on deployments that already created the table themselves.

CREATE TABLE IF NOT EXISTS task_audit_chain (
  record_id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  event_type TEXT NOT NULL,
  hash TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  actor TEXT NOT NULL,
  timestamp TEXT NOT NULL,                       -- ISO-8601 with ms, part of the hashed record
  payload TEXT NOT NULL DEFAULT '{}',            -- JSON
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_task_audit_chain_ns ON task_audit_chain(namespace, created_at);
