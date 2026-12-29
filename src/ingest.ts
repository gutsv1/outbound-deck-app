// Shared plumbing for the bearer-gated ingest routes: rejection logging and
// counting, the OUTBOUND_DECK_INGEST_TOKEN check, and the 410 for the retired
// call ingest.
//
// POST /api/ingest/conversion and /api/ingest/transcript (spec 4.1 / 4.2,
// the dashboard's call funnel and transcript emissions) wrote
// `sdr_conversations`. They were retired with the Conversations page on
// 2026-11-03 (Pedro: "remove the page and the call ingest"); the table was
// exported and dropped by migration 0037. Both paths now answer 410 Gone.

import type { Env } from "./types";
import { timingSafeEqual } from "./crypto";

function json(data: unknown, status: number): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** ONE greppable token in front of every rejection line. `grep
 *  sdr_ingest_reject` over `wrangler tail` finds all of them and nothing else;
 *  the payload after it is JSON, so a log pipeline can facet on `.code`
 *  without parsing prose. */
const REJECT_TAG = "sdr_ingest_reject";

/** `sdr-event` added by TASK-004-001; the 0005 route CHECK was dropped in
 *  0011 so its drops can be counted (GAP-1). `calendly-webhook` is the
 *  Calendly booking receiver (calendlyhook.ts); no migration needed. */
export type IngestRoute = "conversion" | "transcript" | "sdr-event" | "reply-guard" | "activity-guard" | "book-demo" | "send-reply" | "reply-sla" | "calendly-webhook" | "calendly-subscription" | "ai-draft";

/** What a rejection line carries besides its code. Every field is optional
 *  because the rejections differ in how much they know: a malformed body knows
 *  nothing, a client_id conflict knows everything.
 *
 *  `auth` describes HOW the Authorization header failed and never what it
 *  contained. A wrong bearer has to be diagnosable -- that is the whole point
 *  -- but logging the presented token would put a credential someone typed
 *  into a config file into the log stream, where it is a credential again. */
export interface RejectContext {
  client_id?: number | null;
  auth?: "absent" | "not_bearer" | "mismatch" | "secret_unset";
  detail?: string;
}

/** Logs the line and bumps the hourly counter -- the counter is what
 *  `rejections_24h` on /api/health and the Status page report (GAP-5). */
export async function recordRejection(
  env: Env,
  route: IngestRoute,
  code: string,
  ctx: RejectContext,
  loud: boolean,
): Promise<void> {
  const at = new Date().toISOString();
  const payload = JSON.stringify({ route, code, at, ...ctx });
  if (loud) console.error(`${REJECT_TAG} ${payload}`);
  else console.warn(`${REJECT_TAG} ${payload}`);

  try {
    await env.DB.prepare(
      `INSERT INTO sdr_ingest_rejections (hour_bucket, route, code, hits, last_at, last_detail)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(hour_bucket, route, code) DO UPDATE SET
         hits        = sdr_ingest_rejections.hits + 1,
         last_at     = excluded.last_at,
         last_detail = excluded.last_detail`,
    )
      .bind(at.slice(0, 13), route, code, at, payload.slice(0, 300))
      .run();
  } catch (err) {
    // Counting a rejection must never CHANGE it. A failed counter write here
    // would otherwise throw out of the handler and be caught by index.ts as a
    // 500 -- turning a diagnosable 400 into an opaque server error that the
    // dashboard listener retries forever.
    console.warn(`${REJECT_TAG}_store_failed ${String(err).slice(0, 160)}`);
  }
}

/** Buckets older than this are deleted by the minute cron. Twice the reporting
 *  window, so a clock skew or a late tick can never eat a bucket that
 *  `rejections_24h` still needs. */
const REJECTION_RETENTION_HOURS = 48;

export async function pruneRejections(env: Env, now: Date = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - REJECTION_RETENTION_HOURS * 3_600_000)
    .toISOString()
    .slice(0, 13);
  await env.DB.prepare("DELETE FROM sdr_ingest_rejections WHERE hour_bucket < ?")
    .bind(cutoff)
    .run();
}

/** Fails CLOSED (R-4). An unset `OUTBOUND_DECK_INGEST_TOKEN` rejects EVERY
 *  request rather than accepting the literal `Bearer undefined` a
 *  misconfigured caller sends; the secret is set before the dashboard
 *  listener is enabled, so "unset" only ever means misconfigured.
 *  `timingSafeEqual` returns false on a length mismatch, so a token that is a
 *  prefix or a superstring of the secret is refused too (INGEST-U-002/024). */
export function bearerAuthorized(request: Request, env: Env): boolean {
  const secret = env.OUTBOUND_DECK_INGEST_TOKEN;
  if (!secret) return false;
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

/** The draft callback's OWN bearer (AI reply drafts, spec GAP-7). The
 *  JetHatch drafting agent holds AIDRAFT_INGEST_TOKEN and nothing else, so
 *  this check must never accept OUTBOUND_DECK_INGEST_TOKEN and bearerAuthorized()
 *  must never accept this one: with one shared token the drafting agent
 *  could call /api/ingest/send-reply and send mail. Fails CLOSED the same
 *  way: unset or blank refuses every request. */
export function aiDraftBearerAuthorized(request: Request, env: Env): boolean {
  const secret = env.AIDRAFT_INGEST_TOKEN;
  if (typeof secret !== "string" || secret.trim() === "") return false;
  const header = request.headers.get("Authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

// ── POST /api/ingest/conversion, /api/ingest/transcript: retired ───────────

/** 410, not 404: a stray sender (an un-updated dashboard listener, a replayed
 *  queue) is told the endpoint was removed on purpose rather than left
 *  guessing at a typo. Answered before any auth check -- it reveals nothing --
 *  and counted as `gone` in sdr_ingest_rejections so /api/status shows
 *  whether anything still sends. The dashboard listeners treat a 4xx as
 *  terminal, so they will not retry. */
export async function handleRetiredCallIngest(
  route: "conversion" | "transcript",
  env: Env,
): Promise<Response> {
  await recordRejection(env, route, "gone", { detail: "call ingest retired 2026-11-03" }, false);
  return json(
    {
      ok: false,
      error: "gone",
      message:
        "The Outbound Deck call ingest was retired on 2026-11-03 together with the " +
        "Conversations page. Stop sending to this endpoint.",
    },
    410,
  );
}
