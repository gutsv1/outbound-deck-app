-- Outbound Deck core: tenants, users, invites, sessions (spec §5).
--
-- Table prefix `sdr_` is kept even though this D1 has a single Worker on it:
-- dataweb's database is shared and Cloudflare tracks applied migrations in ONE
-- d1_migrations table per database, so a co-tenant added later costs nothing
-- if the names are already disjoint.

-- The dashboard's `clients.id`, verbatim -- NOT autoincrement. 583 has to stay
-- 583, because every ingest payload carries the dashboard's id and every read
-- query scopes on it.
CREATE TABLE IF NOT EXISTS sdr_clients (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Exactly one client at launch. An unknown client_id is accepted-and-dropped
-- at ingest (202 `unknown_client`, §4.1), so onboarding the next client is an
-- INSERT here and nothing else. ON CONFLICT DO NOTHING so a re-apply cannot
-- revert a name edited in place.
INSERT INTO sdr_clients (id, name) VALUES (583, 'Westpeak')
ON CONFLICT(id) DO NOTHING;

-- Google-SSO users. There is deliberately no password column: sign-in is
-- Google only, so this table holds no credential to leak.
CREATE TABLE IF NOT EXISTS sdr_users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Written lowercased by the app. COLLATE NOCASE on the column so a lookup
  -- that skipped the lowercasing still hits the same row on the same index,
  -- and so UNIQUE rejects `AE@x.com` vs `ae@x.com` as the duplicate it is.
  email        TEXT NOT NULL COLLATE NOCASE UNIQUE,
  name         TEXT,
  role         TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  -- NULL for admins (not scoped to one client); required for members -- see
  -- the table CHECK below. Tenant scope is enforced in SQL on every read
  -- (§1.8), and a member row with a NULL client_id would either read nothing
  -- or, with a careless query, read everything.
  client_id    INTEGER,
  status       TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'disabled')),
  -- Google's stable subject id, recorded on first sign-in. NULL until then:
  -- a user row can exist from a consumed invite before the IdP round trip.
  google_sub   TEXT,
  invited_by   TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT,
  CHECK (role = 'admin' OR client_id IS NOT NULL)
);

-- One invite binds one email to exactly one client, for 7 days, once.
-- The raw token exists only in the email that carried it; this table holds
-- SHA-256 of it, so a read of this table cannot mint an acceptance link.
CREATE TABLE IF NOT EXISTS sdr_invites (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  email       TEXT NOT NULL COLLATE NOCASE,
  token_hash  TEXT NOT NULL UNIQUE,
  role        TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  client_id   INTEGER,
  invited_by  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'consumed', 'revoked')),
  -- Issued + 7 days (INVITE_TTL_DAYS). Expiry is checked on redemption, not
  -- swept: an expired-but-pending row is still wanted in the admin list.
  expires_at  TEXT NOT NULL,
  consumed_at TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Same rule as sdr_users: a member invite must name the client it binds to.
  CHECK (role = 'admin' OR client_id IS NOT NULL),
  -- Single-use means the consumption is dated. Forces the redeem UPDATE to
  -- set both columns in one statement, so the audit trail cannot go missing.
  CHECK (status <> 'consumed' OR consumed_at IS NOT NULL)
);

-- "Is there already a live invite for this address?" on every create, and the
-- admin list filters the same way.
CREATE INDEX IF NOT EXISTS idx_sdr_invites_email_status
  ON sdr_invites (email, status);

-- Server-side sessions. The cookie carries an opaque random token; only its
-- SHA-256 lands here, so a DB read cannot mint a session.
CREATE TABLE IF NOT EXISTS sdr_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES sdr_users(id),
  -- Issued + 30 days (SESSION_TTL_DAYS).
  expires_at TEXT NOT NULL,
  -- Truncated to 300 chars by the app before it gets here.
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Revoking a user (disable / sign out everywhere) deletes by user_id.
CREATE INDEX IF NOT EXISTS idx_sdr_sessions_user ON sdr_sessions (user_id);
