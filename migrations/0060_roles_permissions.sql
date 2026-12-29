-- 0060: Outbound Deck roles + page permissions (2026-11-30).
-- Existing role column keeps its CHECK ('admin','member') so nothing that
-- reads it breaks; the new five-level model lives in app_role and is the
-- effective role wherever it is set.
ALTER TABLE sdr_users ADD COLUMN app_role TEXT;

-- ONE-TIME: every user that exists today becomes Super Admin. The WHERE makes
-- it idempotent and safe forever: new users are created with app_role set, so
-- this statement can never promote them later.
UPDATE sdr_users SET app_role = 'super_admin' WHERE app_role IS NULL;

-- Per-user page permissions. Absence of a row = the role default (see
-- PAGE_ROLE_DEFAULTS in src/users.ts). level: none | view | edit | action.
CREATE TABLE IF NOT EXISTS sdr_page_perms (
  user_id INTEGER NOT NULL,
  page    TEXT NOT NULL,
  level   TEXT NOT NULL CHECK (level IN ('none','view','edit','action')),
  PRIMARY KEY (user_id, page)
);

-- Audit trail for role and permission changes (who, what, when).
CREATE TABLE IF NOT EXISTS sdr_perm_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id    INTEGER,
  actor_email TEXT,
  action      TEXT NOT NULL,
  target_id   INTEGER,
  target_email TEXT,
  detail      TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perm_audit_created ON sdr_perm_audit (created_at);
