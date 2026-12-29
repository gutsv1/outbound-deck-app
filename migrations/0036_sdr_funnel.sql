-- Full Funnel Performance (2026-11-03, Pedro). Additive: three new tables.
--
-- sdr_funnel_pd: per-day counts the Worker pulls from Pipedrive on the */10
-- audit cron (src/funnelsync.ts, at most hourly, budget-gated). metric is
-- 'held' (VIP DEMO activities marked done, by due day PT, cancels excluded)
-- or 'won' (won deals by won_time PT day). brand in plq / westpeak / inlume.
-- A successful sync of a metric REPLACES that metric's rows in its window.
CREATE TABLE IF NOT EXISTS sdr_funnel_pd (
  day        TEXT NOT NULL,
  brand      TEXT NOT NULL,
  metric     TEXT NOT NULL CHECK (metric IN ('held', 'won')),
  n          INTEGER NOT NULL DEFAULT 0,
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (day, brand, metric)
);

-- Admin overrides of any count cell (Rue's sheet: type to override, clear
-- to fall back). One live row per cell. Rates are never stored.
CREATE TABLE IF NOT EXISTS sdr_funnel_overrides (
  brand       TEXT NOT NULL,
  day         TEXT NOT NULL,
  metric      TEXT NOT NULL,
  value       INTEGER NOT NULL,
  updated_by  TEXT,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (brand, day, metric)
);

-- Every set / change / clear of an override: who, when, old, new.
-- new_value NULL = cleared (fell back to the computed value).
CREATE TABLE IF NOT EXISTS sdr_funnel_override_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  brand      TEXT NOT NULL,
  day        TEXT NOT NULL,
  metric     TEXT NOT NULL,
  old_value  INTEGER,
  new_value  INTEGER,
  user_email TEXT NOT NULL,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sdr_funnel_override_log_day ON sdr_funnel_override_log (day);
