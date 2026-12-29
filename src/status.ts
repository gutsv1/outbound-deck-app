// GET /api/status (TASK-004-021; opened to every signed-in user by
// TASK-004-022) -- everything the Status page needs to answer "is this thing
// healthy" without anyone opening a terminal.
//
// ── SESSION-GATED, NOT ADMIN-GATED ───────────────────────────────────────
//
// TASK-004-022 removed the admin gate: watching the pipeline is not an
// administrative privilege. Every number left on this page -- worker
// liveness, the Pipedrive budget, ingest rejections -- describes the SYSTEM,
// not a tenant, so it is the same for every caller. The tenant-scoped
// conversation counts and the transcript / Pipedrive-deal queue depths went
// with the Conversations page (2026-11-03).
//
// ── WHY THIS IS A SEPARATE ROUTE AND NOT MORE OF /api/health ───────────────
//
// The brief allowed either. It is still separate, for two reasons in order of
// weight:
//
//   1. HEALTH IS THE SMOKE CHECK, AND IT MUST STAY CHEAP AND LOCAL. DEPLOY.md
//      polls it. This route can reach OUT to Pipedrive (behind a cache); the
//      route a deploy blocks on must never depend on a third party's API being
//      up to answer "is my Worker alive".
//   2. The anonymous body has to stay EXACTLY {"ok":true,"db":true,"r2":true}.
//      The fewer things that ever touch that function, the more likely it
//      stays that way.
//
import type { Env, SdrUser } from "./types";
import { probeQuota } from "./pipedrive";
import {
  isFresh,
  quotaLevel,
  quotaPercent,
  readQuota,
  recordQuotaError,
  type QuotaLevel,
  type QuotaRow,
} from "./quota";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function secondsSince(iso: string | null | undefined, now: number): number | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((now - then) / 1000));
}

// ── Worker liveness ────────────────────────────────────────────────────────

async function dbUp(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT 1 AS up").first<{ up: number }>();
    return true;
  } catch {
    return false;
  }
}

async function r2Up(env: Env): Promise<boolean> {
  try {
    await env.MEDIA.head("__healthcheck__");
    return true;
  } catch {
    return false;
  }
}

// ── Ingest rejections ──────────────────────────────────────────────────────

async function rejections(
  env: Env,
  now: number,
): Promise<{ total_24h: number; by_code_24h: Record<string, number> }> {
  const since = new Date(now - 24 * 3_600_000).toISOString().slice(0, 13);
  const rows =
    (
      await env.DB.prepare(
        `SELECT code, SUM(hits) AS n FROM sdr_ingest_rejections
          WHERE hour_bucket >= ? GROUP BY code ORDER BY n DESC`,
      )
        .bind(since)
        .all<{ code: string; n: number }>()
    ).results ?? [];

  return {
    total_24h: rows.reduce((sum, r) => sum + r.n, 0),
    by_code_24h: Object.fromEntries(rows.map((r) => [r.code, r.n])),
  };
}

// ── The Pipedrive budget ───────────────────────────────────────────────────

export interface QuotaReport {
  /** False when PIPEDRIVE_API_TOKEN is unset. Distinct from "configured but
   *  unreadable": one is a deploy step, the other is an outage. */
  configured: boolean;
  daily: {
    limit: number | null;
    remaining: number | null;
    /** Floored, so 19.9% never rounds up out of the amber band. */
    percent: number | null;
    level: QuotaLevel;
  };
  window: { limit: number | null; remaining: number | null };
  /** When the NUMBERS were read, and how long ago. Rendered, because a budget
   *  with no timestamp beside it is a number nobody can weigh. */
  observed_at: string | null;
  observed_seconds_ago: number | null;
  /** When a refresh was last attempted -- moves even when one failed. */
  checked_at: string | null;
  /** True when this response cost NO Pipedrive call. The property the brief
   *  asks for, made observable rather than merely asserted. */
  cached: boolean;
  last_error: string | null;
}

function report(row: QuotaRow | null, configured: boolean, cached: boolean, now: number): QuotaReport {
  const limit = row?.daily_limit ?? null;
  const remaining = row?.daily_remaining ?? null;
  return {
    configured,
    daily: {
      limit,
      remaining,
      percent: quotaPercent(remaining, limit),
      // The threshold decision is made HERE, not in the browser -- see
      // quotaLevel() in src/quota.ts for why.
      level: quotaLevel(remaining, limit),
    },
    window: { limit: row?.window_limit ?? null, remaining: row?.window_remaining ?? null },
    observed_at: row?.observed_at ?? null,
    observed_seconds_ago: secondsSince(row?.observed_at, now),
    checked_at: row?.checked_at ?? null,
    cached,
    last_error: row?.last_error ?? null,
  };
}

/** THE CACHE IS THE POINT OF THIS FUNCTION.
 *
 *  Pipedrive publishes the daily budget only in response headers, so reading it
 *  costs a call -- and the budget is already 75% consumed. A status page that
 *  probed on every load, with one admin watching it and a health poller beside
 *  them, would be spending the very thing it exists to protect.
 *
 *  So: serve the cached row whenever it is younger than QUOTA_TTL_SECONDS, and
 *  probe at most once per TTL otherwise. src/pipedrive.ts writes the cache from
 *  EVERY drain call as well, so on a busy Worker this rarely probes at all.
 *
 *  A FAILED PROBE IS RECORDED, which is what stops a rotated token from being
 *  probed once per page load: recordQuotaError() moves `checked_at` and holds
 *  the TTL open while leaving the last known numbers in place. */
async function quota(env: Env, now: number): Promise<QuotaReport> {
  const cached = await readQuota(env);

  if (!env.PIPEDRIVE_API_TOKEN) {
    // Fails closed, like every other Pipedrive path here: no token means no
    // call, not a call that 401s. Any numbers a previously configured deploy
    // left behind are still shown -- with `configured: false` next to them.
    return report(cached, false, true, now);
  }

  if (isFresh(cached, now)) return report(cached, true, true, now);

  const probed = await probeQuota(env);
  if (!probed.ok) {
    await recordQuotaError(env, probed.detail, new Date(now));
    return report(await readQuota(env), true, false, now);
  }

  // The probe's own response wrote the fresh row on its way through
  // src/pipedrive.ts -- ONE writer for this cache, and this is the read-back.
  return report(await readQuota(env), true, false, now);
}

// ── The route ──────────────────────────────────────────────────────────────

/** SESSION-GATED ONLY. There is no role check here and there is no 403: the
 *  router's gate above has already established a live session, and that is the
 *  whole entry requirement. It must NOT become anonymous -- the
 *  CRM budget and the rejection codes are not for the open internet, and the
 *  one route that answers without a session is /api/health, which serves
 *  exactly {"ok":true,"db":true,"r2":true} to it. */
export async function handleStatus(env: Env, _user: SdrUser): Promise<Response> {
  const now = Date.now();
  const [db, r2] = await Promise.all([dbUp(env), r2Up(env)]);

  // Same discipline as src/health.ts: when D1 is unusable the numbers are
  // OMITTED rather than reported as zeroes.
  if (!db) {
    return json({ ok: false, worker: { ok: false, db: false, r2 } }, 503);
  }

  try {
    const ingest = await rejections(env, now);
    const pipedrive = await quota(env, now);

    return json({
      ok: db && r2,
      worker: { ok: db && r2, db, r2 },
      pipedrive,
      ingest,
      /** The server's clock, so the page can render "N minutes ago" against
       *  the same instant every other number on it was measured at rather than
       *  against a browser clock that may be minutes off. */
      now: new Date(now).toISOString(),
    });
  } catch (err) {
    // A reachable but un-migrated database answers `SELECT 1` and then throws
    // on the first real table -- seen for real while rendering TASK-004-011.
    // This page reporting itself as broken is more useful than a 500.
    return json(
      {
        ok: false,
        worker: { ok: false, db: false, r2 },
        error: "metrics_unavailable",
        detail: String(err).slice(0, 200),
      },
      503,
    );
  }
}
