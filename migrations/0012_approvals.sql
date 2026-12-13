-- "Agent requests, user approves" (server/approvals). Never edit migrations 0001-0011.
-- Apply with: bun run db:migrate:local  |  bun run db:migrate:remote
--
-- An agent that hits a rule only the user may decide (emailing an invoice
-- whose sender details or recipient the user has not confirmed, changing the
-- sender settings, automatic emailing for a recurring schedule, more
-- permissions) gets a pending request instead of a bare 403. The user
-- approves or denies it in the app (/approvals) with their own workspace or
-- device token; approving runs exactly the stored action, as the user,
-- after re-checking it against the current data.
--
-- payload: JSON with only what the action needs (never a secret);
-- summary: server-written one-line description (email addresses masked);
-- note: optional plain-text reason the agent gave (untrusted, rendered as text);
-- reasons: JSON array of the rule codes that made approval necessary;
-- result: JSON outcome once decided ({ "email": {...} } / { "error": {...} } …).
CREATE TABLE approval_requests (
  workspace_id    TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  id              TEXT NOT NULL,
  agent_id        TEXT NOT NULL,
  agent_name      TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('invoice.send', 'settings.update', 'recurring.auto_email', 'scope.grant')),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled', 'failed')),
  payload         TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  summary         TEXT NOT NULL,
  note            TEXT,
  reasons         TEXT NOT NULL DEFAULT '[]',
  target_type     TEXT,
  target_id       TEXT,
  target_label    TEXT,
  idempotency_key TEXT,
  created_at      TEXT NOT NULL,
  expires_at      TEXT NOT NULL,
  decided_at      TEXT,
  decided_by      TEXT CHECK (decided_by IS NULL OR decided_by IN ('user', 'agent', 'system')),
  result          TEXT,
  PRIMARY KEY (workspace_id, id)
);

-- One open request per agent and identical action (a retry returns the same request).
CREATE UNIQUE INDEX approval_requests_open ON approval_requests (workspace_id, agent_id, payload_hash) WHERE status = 'pending';
CREATE INDEX approval_requests_by_status ON approval_requests (workspace_id, status, created_at);
CREATE INDEX approval_requests_by_agent ON approval_requests (workspace_id, agent_id, created_at);
CREATE INDEX approval_requests_by_key ON approval_requests (workspace_id, agent_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX approval_requests_expiry ON approval_requests (status, expires_at);
