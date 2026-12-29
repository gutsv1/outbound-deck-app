// Pipedrive's rate-limit budget: reading it, caching it, and deciding what
// counts as alarming.
//
// ── WHY THIS IS ITS OWN MODULE ─────────────────────────────────────────────
//
// src/pipedrive.ts WRITES here (every real response carries the headers) and
// src/status.ts READS here. If the cache lived in either one of them the other
// would have to import it and close a cycle. This file imports only ./types,
// which is why it can sit between them.
//
// ── TWO RULES ──────────────────────────────────────────────────────────────
//
//   1. NOTHING HERE EVER THROWS. The writer is inside the Pipedrive client,
//      which is inside the cron drain: a failed cache write must not turn a
//      successfully created deal into a retried one. Every failure is
//      swallowed with a warning, because the cache is an observability
//      convenience and the drain is the product.
//   2. A FAILED REFRESH STILL HOLDS THE TTL OPEN. Otherwise an invalid token
//      would be probed once per page load -- the monitor becoming the problem,
//      which is the exact thing this cache exists to prevent.

import type { Env } from "./types";

const TABLE = "sdr_pipedrive_quota";
const ROW = "current";
const TAG = "sdr_pipedrive_quota";

/** How long a reading is served without asking Pipedrive again.
 *
 *  60s is not a guess about how fast the budget moves -- it moves in single
 *  tokens -- it is a cap on how often THIS PRODUCT may spend budget to look at
 *  budget. One admin with the page open refreshing every 30s costs one probe a
 *  minute, ~1440 a day, against a 5.09M daily allowance. */
export const QUOTA_TTL_SECONDS = 60;

/** Under 20% of the daily budget is amber, under 10% is red. Percent of
 *  REMAINING, so smaller is worse. */
export const QUOTA_AMBER_PERCENT = 20;
export const QUOTA_RED_PERCENT = 10;

export type QuotaLevel = "ok" | "amber" | "red" | "unknown";

/** THE POLICY, IN ONE PLACE AND ON THE SERVER.
 *
 *  Server-side rather than in the stylesheet or in public/status.js for one
 *  reason: it is a threshold, thresholds are the kind of thing that gets
 *  quietly mistyped, and a unit test can only reach it here. The browser maps
 *  `level` onto a colour and makes no judgement of its own.
 *
 *  STRICTLY UNDER, both times: exactly 20% is `ok` and exactly 10% is `amber`.
 *  A boundary has to fall on one side and "under 20%" is what was asked for.
 *
 *  `unknown` -- not `red` -- when there is nothing to divide. A missing
 *  reading is not a depleted budget, and colouring it red would train whoever
 *  is on call to ignore the one colour that has to mean something. */
export function quotaLevel(remaining: number | null, limit: number | null): QuotaLevel {
  if (remaining === null || limit === null || limit <= 0) return "unknown";
  const pct = (remaining / limit) * 100;
  if (pct < QUOTA_RED_PERCENT) return "red";
  if (pct < QUOTA_AMBER_PERCENT) return "amber";
  return "ok";
}

/** Percent of the daily budget still available, rounded DOWN -- so 19.9%
 *  reads as 19 and never rounds up out of the amber band it is in. */
export function quotaPercent(remaining: number | null, limit: number | null): number | null {
  if (remaining === null || limit === null || limit <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((remaining / limit) * 100)));
}

// ── Reading the headers ────────────────────────────────────────────────────

export interface QuotaHeaders {
  daily_limit: number | null;
  daily_remaining: number | null;
  window_limit: number | null;
  window_remaining: number | null;
}

/** A header as a non-negative integer, or null. Anything unparseable is null
 *  rather than 0: a budget of "0 remaining" is an outage and must not be
 *  manufactured out of a header Pipedrive changed the format of. */
function intHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null) return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/** The four headers, from any Pipedrive response.
 *
 *  Returns null when the DAILY pair is absent, and that is the load-bearing
 *  case: the burst headers alone are not worth a cache write, and a stubbed
 *  fetch in a test carries neither -- so a test double can never overwrite a
 *  real reading with nulls. */
export function parseQuotaHeaders(headers: Headers): QuotaHeaders | null {
  const daily_limit = intHeader(headers, "x-daily-ratelimit-token-limit");
  const daily_remaining = intHeader(headers, "x-daily-ratelimit-token-remaining");
  if (daily_limit === null || daily_remaining === null) return null;
  return {
    daily_limit,
    daily_remaining,
    window_limit: intHeader(headers, "x-ratelimit-limit"),
    window_remaining: intHeader(headers, "x-ratelimit-remaining"),
  };
}

// ── The cache row ──────────────────────────────────────────────────────────

export interface QuotaRow extends QuotaHeaders {
  observed_at: string | null;
  checked_at: string;
  last_error: string | null;
}

export async function readQuota(env: Env): Promise<QuotaRow | null> {
  return env.DB.prepare(
    `SELECT daily_limit, daily_remaining, window_limit, window_remaining,
            observed_at, checked_at, last_error
       FROM ${TABLE} WHERE name = ?`,
  )
    .bind(ROW)
    .first<QuotaRow>();
}

/** True when `row` is fresh enough to answer with. A missing row is never
 *  fresh; an unparseable `checked_at` is treated as stale rather than as
 *  infinitely fresh, so a corrupt timestamp self-heals on the next read.
 *
 *  TAKES ANYTHING WITH A `checked_at`, not a QuotaRow specifically. The agent
 *  fleet cache is a second table with the same TTL discipline,
 *  and the future-timestamp rule below is exactly the kind of thing that gets
 *  re-implemented slightly wrong -- it already WAS wrong once here. One copy,
 *  one test, both callers. */
export function isFresh(
  row: { checked_at: string } | null,
  now: number,
  ttlSeconds = QUOTA_TTL_SECONDS,
): boolean {
  if (row === null) return false;
  const at = Date.parse(row.checked_at);
  if (Number.isNaN(at)) return false;

  const age = now - at;
  // A `checked_at` IN THE FUTURE IS STALE, NOT INFINITELY FRESH.
  //
  // Found by rendering: a row whose timestamp was ahead of the clock made
  // `now - at` negative, which is less than any TTL, so the cache reported
  // itself fresh forever and the budget stopped refreshing -- silently, which
  // is the one way a monitor must never fail. A host with a fast clock, a
  // hand-reconciled row or a D1 restore all produce it.
  //
  // Refusing it costs one extra probe once; accepting it hides an outage
  // indefinitely. src/health.ts clamps minutesSince() for the same reason.
  if (age < 0) return false;

  return age < ttlSeconds * 1000;
}

/** Stores a reading. Called from src/pipedrive.ts for EVERY response that
 *  carries the headers, so the drain's own traffic keeps this warm for free
 *  and the status page usually has nothing to probe for.
 *
 *  Clears `last_error`: a reading that arrived IS the evidence that whatever
 *  failed last time is no longer failing. */
export async function recordQuota(env: Env, headers: Headers, now: Date): Promise<void> {
  const parsed = parseQuotaHeaders(headers);
  if (parsed === null) return;
  const iso = now.toISOString();
  try {
    await env.DB.prepare(
      `INSERT INTO ${TABLE}
         (name, daily_limit, daily_remaining, window_limit, window_remaining,
          observed_at, checked_at, last_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(name) DO UPDATE SET
         daily_limit = excluded.daily_limit,
         daily_remaining = excluded.daily_remaining,
         window_limit = excluded.window_limit,
         window_remaining = excluded.window_remaining,
         observed_at = excluded.observed_at,
         checked_at = excluded.checked_at,
         last_error = NULL`,
    )
      .bind(
        ROW,
        parsed.daily_limit,
        parsed.daily_remaining,
        parsed.window_limit,
        parsed.window_remaining,
        iso,
        iso,
      )
      .run();
  } catch (err) {
    // Rule 1. A deal that was created must not be retried because a cache row
    // would not write.
    console.warn(`${TAG}_write_failed -- ${String(err).slice(0, 160)}`);
  }
}

/** Records that a refresh was ATTEMPTED and failed.
 *
 *  The previous numbers are deliberately KEPT and only `checked_at` moves --
 *  which is why that column is separate from `observed_at`. Two things fall
 *  out of it: the page can still show the last known budget while saying the
 *  last check failed, and the TTL holds, so a rotated token is probed once a
 *  minute rather than once per page load (rule 2). */
export async function recordQuotaError(env: Env, detail: string, now: Date): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO ${TABLE} (name, checked_at, last_error) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         checked_at = excluded.checked_at,
         last_error = excluded.last_error`,
    )
      .bind(ROW, now.toISOString(), detail.slice(0, 200))
      .run();
  } catch (err) {
    console.warn(`${TAG}_error_write_failed -- ${String(err).slice(0, 160)}`);
  }
}
