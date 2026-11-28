-- agent_approvals: deferred approvals for the always-on run model
-- (aegis-oss#100 step 2, src/kernel/approvals.ts, docs/agent-events.md#approvals).
-- Apply to an existing database:
--   npx wrangler d1 execute <db> --remote --file=migrations/0007_agent_approvals.sql
-- Fresh installs get the table from schema.sql. Safe to re-run.

CREATE TABLE IF NOT EXISTS agent_approvals (
  id TEXT PRIMARY KEY,                           -- the token the decision quotes
  principal TEXT NOT NULL DEFAULT 'operator',
  event_id TEXT NOT NULL,                        -- agent_events row whose run asked (parked as 'deferred')
  run_id TEXT,
  request_key TEXT NOT NULL,                     -- dedup within the event (default: hash of tool + input)
  tool_name TEXT NOT NULL,
  tool_input TEXT NOT NULL DEFAULT '{}',         -- JSON; the only input the approved call ever gets
  summary TEXT NOT NULL,
  agenda_id INTEGER,                             -- notification row in agent_agenda
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'executing', 'executed', 'failed', 'denied', 'expired')),
  decided_by TEXT,
  decided_at TEXT,
  note TEXT,
  expires_at TEXT NOT NULL,                      -- ISO-8601; compared as text
  result TEXT,                                   -- JSON result of the executed call
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (principal, event_id, request_key)
);

CREATE INDEX IF NOT EXISTS idx_agent_approvals_status ON agent_approvals(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_approvals_principal ON agent_approvals(principal, status, created_at);
