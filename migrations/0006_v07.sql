-- 0.7 MCP authorization, confirmation tokens and the audit log (design.md "MCP authorization").
-- register_ip counts registrations (10 an hour per IP). The spec's table had no place to store that.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT,
  uri TEXT,
  logo_uri TEXT,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL,
  fetched_at TEXT,
  register_ip TEXT
);
CREATE TABLE oauth_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  scope TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE mcp_confirmations (
  token_hash TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  operation TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE mcp_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  principal TEXT NOT NULL,
  client TEXT,
  project_id INTEGER,
  operation TEXT NOT NULL,
  target TEXT,
  class TEXT NOT NULL,
  ok INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX idx_mcp_audit_at ON mcp_audit(at);
CREATE INDEX idx_mcp_audit_principal ON mcp_audit(principal);
CREATE INDEX idx_oauth_clients_ip ON oauth_clients(register_ip, created_at);
