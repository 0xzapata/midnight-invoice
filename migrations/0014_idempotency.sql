-- Idempotent creates for agents (feat/agent-core): an `Idempotency-Key`
-- header on REST POST creates, or `idempotencyKey` on the matching MCP tools.
-- One row per (workspace, caller, endpoint, key): the first request reserves
-- it (`pending`), success stores the answer (`done`) so a replay within 24 h
-- returns it unchanged; a different request with the same key is refused.
-- `caller` is `user` or `agent:<id>`, so two agents never share keys.
-- Rows expire after 24 h and are pruned by the hourly oauth.prune job.
CREATE TABLE idempotency_keys (
  workspace_id TEXT NOT NULL,
  caller TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'done')),
  status_code INTEGER,
  response TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, caller, endpoint, key)
);
CREATE INDEX idempotency_keys_expires ON idempotency_keys (expires_at);
