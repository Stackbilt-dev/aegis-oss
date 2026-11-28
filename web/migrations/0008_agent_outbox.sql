-- Adds the agent outbox (#100 step 3). Safe to re-run.

-- Outbox (aegis-oss#100 step 3, src/kernel/outbox.ts).
-- agent_runs: one row per run, with its single outcome.
CREATE TABLE IF NOT EXISTS agent_runs (
  run_id TEXT PRIMARY KEY,
  principal TEXT NOT NULL DEFAULT 'operator',
  outcome TEXT NOT NULL CHECK (outcome IN ('send', 'silent', 'ask')),
  events INTEGER NOT NULL DEFAULT 0,             -- events in the run's batch
  requested INTEGER NOT NULL DEFAULT 0,          -- messages the handler asked to send
  messages INTEGER NOT NULL DEFAULT 0,           -- messages actually queued
  error TEXT,                                    -- set when the handler threw or the commit failed (nothing was queued)
  created_at TEXT NOT NULL                       -- ISO-8601; compared as text
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_principal ON agent_runs(principal, created_at);

-- agent_outbox: messages waiting for, or finished with, the dispatcher.
CREATE TABLE IF NOT EXISTS agent_outbox (
  id TEXT PRIMARY KEY,                           -- also the idempotency key given to the channel
  principal TEXT NOT NULL DEFAULT 'operator',
  run_id TEXT,                                   -- NULL for a digest
  event_id TEXT,                                 -- agent_events row the message answers; NULL for a digest
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'folded')),
  digest_id TEXT,                                -- the digest this message was folded into
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  claim_id TEXT,
  lease_until TEXT,
  send_after TEXT NOT NULL,                      -- ISO-8601; not sent before this
  sent_at TEXT,
  error TEXT,                                    -- last failure
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_outbox_ready ON agent_outbox(principal, channel, status, send_after);
CREATE INDEX IF NOT EXISTS idx_agent_outbox_status ON agent_outbox(status, send_after);
CREATE INDEX IF NOT EXISTS idx_agent_outbox_event ON agent_outbox(principal, event_id);
CREATE INDEX IF NOT EXISTS idx_agent_outbox_digest ON agent_outbox(digest_id);

-- agent_outbox_attempts: one row per send attempt; the rate limit counts these.
CREATE TABLE IF NOT EXISTS agent_outbox_attempts (
  id TEXT PRIMARY KEY,                           -- the attempt's claim_id
  message_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  channel TEXT NOT NULL,
  attempted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_outbox_attempts ON agent_outbox_attempts(principal, channel, attempted_at);
