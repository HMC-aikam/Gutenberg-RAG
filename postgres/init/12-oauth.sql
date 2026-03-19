-- Store OAuth tokens for Google Drive (read-only). One row per provider; admin-only connector.
CREATE TABLE IF NOT EXISTS oauth_connections (
  id           BIGSERIAL PRIMARY KEY,
  provider     TEXT NOT NULL UNIQUE,
  access_token TEXT,
  refresh_token TEXT,
  expires_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  updated_at   TIMESTAMPTZ DEFAULT NOW()
);
