-- 0031: Outbound control center, slice 1 (pedro/outbound-control-center-s1).
--
-- Pedro's rule: outbound must not rely on spreadsheets. Outbound Deck is the
-- source of truth for the keyword bank and the block lists the sourcing jobs
-- read. Additive only: five new lg_* tables, no existing table touched.
--
-- lg_keywords: one row per (bucket, phrase). phrase is stored lower-case and
--   whitespace-collapsed by the API, so the UNIQUE pair is the dedupe key.
--   fit_rate is a 0..1 share (NULL = not measured yet), fit_risk keeps the
--   sheet's low|medium|high word, which is all the seed knows.
-- lg_keyword_log: append-only audit of every add / edit / drop (JSON diff).
-- lg_blocklist: kind client|dnc, value = a root domain or a full email,
--   normalized lower-case by the API. UNIQUE(kind, value).
-- lg_campaign_cache: the Campaign board's 10-minute Instantly snapshot per
--   workspace. lg_campaign_seen: first-seen-sending stamp per campaign.
--
-- Seed: Usman's keyword sheet (kb.csv, 65 rows, dated 2026-10-28), generated
-- by scripts/gen-keyword-seed.mjs, inserted with ON CONFLICT DO NOTHING so a
-- re-run never duplicates or overwrites an edited row. No semicolon and no
-- double dash inside any literal or comment (the test harness splits on them).

CREATE TABLE IF NOT EXISTS lg_keywords (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  phrase      TEXT NOT NULL,
  bucket      TEXT NOT NULL CHECK (bucket IN ('cloudpeak', 'inlume', 'pelican')),
  status      TEXT NOT NULL DEFAULT 'test' CHECK (status IN ('keep', 'drop', 'test')),
  api_ok      INTEGER NOT NULL DEFAULT 0,
  fit_rate    REAL,
  fit_risk    TEXT,
  sites_found INTEGER,
  note        TEXT,
  source      TEXT NOT NULL DEFAULT 'manual',
  updated_by  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (bucket, phrase)
);

CREATE TABLE IF NOT EXISTS lg_keyword_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword_id INTEGER NOT NULL,
  action     TEXT NOT NULL,
  actor      TEXT,
  diff_json  TEXT,
  at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lg_keyword_log_kw ON lg_keyword_log (keyword_id, at);

CREATE TABLE IF NOT EXISTS lg_blocklist (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('client', 'dnc')),
  value      TEXT NOT NULL,
  reason     TEXT,
  added_by   TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (kind, value)
);

CREATE TABLE IF NOT EXISTS lg_campaign_cache (
  workspace  TEXT PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  body_json  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lg_campaign_seen (
  campaign_id TEXT PRIMARY KEY,
  workspace   TEXT NOT NULL,
  name        TEXT,
  launched_at TEXT NOT NULL
);

-- Seed: 65 rows from Usman's sheet.
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('auto body', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean auto body/collision shops / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('auto repair', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean auto repair shops / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('coffee shop', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean cafes/roasters / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('criminal defense', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean criminal defense firms / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('driving school', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean driving schools / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('electrical contractor', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean electrical contractors / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('estate planning', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean estate planning law firms / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('family owned', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'owner-run trades/retail sample on-ICP / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('fence installation', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean fence companies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('hair salon', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean hair salons / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('hvac services', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean HVAC companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('junk removal', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean junk removal companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('kitchen remodeling', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean remodeling contractors / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('lawn care', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean lawn care companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('locally owned', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'local services sample on-ICP / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('martial arts', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean martial arts schools / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('nail salon', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean nail salons / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('personal injury', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean personal injury law firms / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('personal trainer', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean trainer/fitness sites / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('pest control', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean pest control companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('plumbing services', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean plumbing companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('pressure washing', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean pressure washing companies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('roof repair', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean roofing companies / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('towing service', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean towing companies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('tree service', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'clean tree service companies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('veteran owned', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'owner-run small businesses on-ICP / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('woman owned', 'cloudpeak', 'keep', 1, NULL, 'low', 1, 'owner-run small businesses on-ICP / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('botox injections', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean med spas and derm clinics / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('chiropractic care', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean chiro clinics / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('cosmetic dentistry', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean dental practices / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('cosmetic dermatology', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean derm practices / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('dental implants', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean dental practices / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('dermal fillers', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean aesthetics clinics / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('dermatologist', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean derm practices / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('ketamine therapy', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean ketamine/mental health clinics / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('medical billing services', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean billing companies / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('medspa', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean med spas / one-word spelling passes API', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('mental health clinic', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean mental health practices / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('obgyn clinic', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean OB-GYN practices (smaller result set, all in-ICP) / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('orthopedic clinic', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean orthopedic clinics / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('pediatric dentistry', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean pediatric dental practices / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('physical therapy clinic', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean PT clinics / confirmed twice', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('plastic surgery', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean plastic surgery practices / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('revenue cycle management', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean RCM/billing companies (last phrase confirmed) / all-sample medical billing', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('spine care', 'inlume', 'keep', 1, NULL, 'low', 1, 'chiro/ortho spine clinics - in-ICP / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('sports medicine', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean sports medicine practices / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('transcranial magnetic stimulation', 'inlume', 'keep', 1, NULL, 'low', 1, 'clean TMS/psychiatry clinics / confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('content marketing', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean content agencies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('custom software', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean dev shops / clean sample', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('demand generation', 'pelican', 'keep', 1, NULL, 'low', 1, 'very clean B2B/ABM marketing agencies / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('development company', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean software development shops / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('digital agency', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample was almost purely marketing agencies / strongest pelican phrase', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('digital solutions', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean digital agencies and dev shops / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('managed services', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample noise is IT/MSP firms which ARE pelican ICP / reclassified strong keep', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('marketing agency', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample was almost purely agencies / strong pelican phrase', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('marketing services', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean marketing service companies and agencies / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('outsourcing services', 'pelican', 'keep', 1, NULL, 'low', 1, 'BPO/IT outsourcing firms - B2B services in-ICP / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('request demo', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample returned clean B2B software/SaaS companies / strongest CTA phrase - clean sample', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('saas platform', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample predominantly SaaS/software companies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('sales enablement', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean B2B sales/marketing vendors and agencies / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('schedule demo', 'pelican', 'keep', 1, NULL, 'low', 1, 'sample returned clean B2B software/SaaS companies / clean sample', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('software development', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean dev shops and consultancies / clean sample', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('software solutions', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean software/IT solution vendors / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('staff augmentation', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean IT/dev staffing and services firms / new candidate - confirmed', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
INSERT INTO lg_keywords (phrase, bucket, status, api_ok, fit_rate, fit_risk, sites_found, note, source, updated_by, created_at, updated_at) VALUES ('technology solutions', 'pelican', 'keep', 1, NULL, 'low', 1, 'clean tech consultancies and solution providers / pelican expansion wave 3', 'usman-sheet', 'usman', '2026-10-28T00:00:00.000Z', '2026-10-28T00:00:00.000Z') ON CONFLICT (bucket, phrase) DO NOTHING;
