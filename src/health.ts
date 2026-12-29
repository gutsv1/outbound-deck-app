// GET /api/health (spec 4.11) -- liveness for the deploy smoke check, and the
// operational numbers §15 asks for.
//
// ── WHY THIS ROUTE ANSWERS TWO DIFFERENT THINGS ──────────────────────────────
//
// Task 1 mounted /api/health ABOVE the session gate and left the payload to
// this task, with the question written out in index.ts: are the queue depths
// too operationally revealing to serve anonymously?
//
// They are. `rejections_24h` tells an attacker probing the ingest bearer
// whether their probes are landing.
//
// But moving the whole route below the gate breaks the thing it exists for.
// DEPLOY.md's smoke check runs before a Google OAuth client exists, let alone
// a session; a 401 there is indistinguishable from a dead Worker, which is the
// one answer a smoke check must never give.
//
// So the route stays public and the PAYLOAD is what moves. Anonymously it is
// liveness and nothing else -- is the Worker up, is D1 reachable, is R2
// reachable -- which is exactly what a smoke check asserts and reveals no
// volume at all. Everything with a number in it requires a session.
//
// `ok` is not decorative: it is false with a 503 when a dependency is down, so
// a smoke check can assert on the status line and never parse the body.

import type { Env, SdrUser } from "./types";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** One trivial round trip. Distinguishes "D1 is reachable" from "D1 has no
 *  rows", which a COUNT on a real table would not. */
async function dbUp(env: Env): Promise<boolean> {
  try {
    await env.DB.prepare("SELECT 1 AS up").first<{ up: number }>();
    return true;
  } catch {
    return false;
  }
}

/** A HEAD on a key that is not expected to exist. A reachable bucket answers
 *  null; an unreachable one throws. Cheaper than list(), and it cannot be
 *  fooled by an empty bucket the way "does any object exist?" could. */
async function r2Up(env: Env): Promise<boolean> {
  try {
    await env.MEDIA.head("__healthcheck__");
    return true;
  } catch {
    return false;
  }
}

/** The call pipeline's numbers (fetch queue, last ingest, Pipedrive deal
 *  queue) went with the Conversations page on 2026-11-03; what is left is the
 *  rejection counters every bearer-gated ingest still writes. */
interface Metrics {
  rejections_24h: number;
  rejections_24h_by_code: Record<string, number>;
}

async function metrics(env: Env, now: number): Promise<Metrics> {
  // The hourly buckets are written by recordRejection() in src/ingest.ts; see
  // 0005 for why they are counters.
  const since = new Date(now - 24 * 3_600_000).toISOString().slice(0, 13);
  const byCode =
    (
      await env.DB.prepare(
        `SELECT code, SUM(hits) AS n FROM sdr_ingest_rejections
          WHERE hour_bucket >= ? GROUP BY code ORDER BY n DESC`,
      )
        .bind(since)
        .all<{ code: string; n: number }>()
    ).results ?? [];

  return {
    rejections_24h: byCode.reduce((sum, r) => sum + r.n, 0),
    // A bare total says something is wrong; the breakdown says what. Empty
    // object, never omitted -- a missing key reads as "not measured" and a
    // `{}` reads as "measured, nothing wrong".
    rejections_24h_by_code: Object.fromEntries(byCode.map((r) => [r.code, r.n])),
  };
}

/** `user` is null for an anonymous caller. The route is matched above the
 *  session gate in index.ts, so this NEVER answers 401 -- an anonymous caller
 *  gets the liveness subset, not a refusal. */
export async function handleHealth(env: Env, user: SdrUser | null): Promise<Response> {
  const now = Date.now();
  const [db, r2] = await Promise.all([dbUp(env), r2Up(env)]);
  const ok = db && r2;

  const base = { ok, db, r2 };
  // Metrics are skipped when D1 is down rather than reported as zeroes: a
  // `fetch_queue_depth: 0` that actually means "could not ask" is the most
  // dangerous number this endpoint could serve.
  if (user === null || !db) return json(base, ok ? 200 : 503);

  try {
    return json({ ...base, ...(await metrics(env, now)) }, ok ? 200 : 503);
  } catch {
    // `SELECT 1` succeeding does not mean the SCHEMA is there. A database
    // reachable but un-migrated answers the liveness probe and then throws on
    // the first real table -- seen for real while rendering this task, when
    // the local D1 lost its tables and every route 500'd.
    //
    // Letting that throw would make the HEALTH endpoint the thing that is
    // down, which is the one route that has to keep answering when everything
    // else is broken. `db: false` because "D1 is usable" is what that flag is
    // actually reporting, and it is not.
    return json({ ...base, db: false, ok: false }, 503);
  }
}
