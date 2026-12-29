-- MCP server + Integrations page (2026-11-08, Pedro): personal API tokens
-- that let an MCP client (Claude, Cursor, JetHatch) read Outbound Deck at /mcp.
-- Admin-only in v1. Only the SHA-256 of a token is stored; the raw value is
-- shown once at creation. A token acts as its creator and dies with them
-- (creator removed or no longer admin -> rejected at resolve time).

CREATE TABLE IF NOT EXISTS sdr_api_tokens (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES sdr_users(id),
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  token_hint    TEXT NOT NULL,            -- "obd_…" + last 4, for display
  created_at    TEXT NOT NULL,
  expires_at    TEXT,                     -- NULL = never
  last_used_at  TEXT,
  revoked_at    TEXT,
  revoked_by    INTEGER REFERENCES sdr_users(id)
);
CREATE INDEX IF NOT EXISTS idx_sdr_api_tokens_user ON sdr_api_tokens(user_id);

-- One row per MCP tools/call: the audit trail and the rate-limit window.
CREATE TABLE IF NOT EXISTS sdr_mcp_calls (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id   INTEGER NOT NULL REFERENCES sdr_api_tokens(id),
  tool       TEXT NOT NULL,
  status     INTEGER NOT NULL,            -- HTTP status of the wrapped route; 429 = rate limited
  called_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_mcp_calls_token_time ON sdr_mcp_calls(token_id, called_at);
