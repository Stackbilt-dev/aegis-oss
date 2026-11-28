-- agent_timers: timers for the always-on run model (aegis-oss#100 step 4).
-- Apply to an existing database:
--   npx wrangler d1 execute <db> --remote --file=migrations/0006_agent_timers.sql
-- Fresh installs get the table from schema.sql. Safe to re-run.

CREATE TABLE IF NOT EXISTS agent_timers (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL DEFAULT 'operator',
  due_at TEXT NOT NULL,                          -- ISO-8601; next occurrence for recurring timers
  rrule TEXT,                                    -- NULL = one-shot
  event_kind TEXT NOT NULL DEFAULT 'timer',      -- agent_events.kind of each fire
  event_payload TEXT NOT NULL DEFAULT '{}',      -- JSON
  created_by TEXT NOT NULL CHECK (created_by IN ('system', 'agent', 'operator')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'cancelled')),
  fire_count INTEGER NOT NULL DEFAULT 0,
  last_fired_at TEXT,
  note TEXT,
  ref TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_timers_due ON agent_timers(status, due_at);
CREATE INDEX IF NOT EXISTS idx_agent_timers_principal ON agent_timers(principal, created_by, status);
