// Lead quality gate (2026-11-02): POST /api/ingest/lead-gate + board data.
//
// WHY: every NEW campaign must only email ELV-verified leads, and a bucket
// bouncing at 3% or more must stop (Usman sections 7-8). The leadgen host
// enforces it every 30 minutes (verify sweep -> HOLD moves,
// bounce stop-rule -> pauses, never resumes) and POSTs its WHOLE state here.
// Rules:
// - Bearer LEADGEN_INGEST_TOKEN (same principal as /api/ingest/mh-dbl),
//   above the session gate, fails closed (403).
// - The host decides; this file stores (lg_lead_gate, replace-all), shows
//   (loadLeadGate -> obcampaigns cell.quality) and alerts: one Slack message
//   per POST listing campaigns whose gate_state changed since the last alert
//   (SLACK_WEBHOOK_LEAD_GATE, else SLACK_WEBHOOK_URL, else log only).
// - Every host string reaching Slack goes through slackEscape().

import { postSlackCard, slackEscape } from "./bookingcards";
import { timingSafeEqual } from "./crypto";
import type { Env } from "./types";

const LOG = "lg_lead_gate";
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CAMPAIGNS = 200;
/** A host report older than this is shown as stale on the board. */
export const GATE_STALE_MINUTES = 75;
export const GATE_STATES = ["PAUSED-BY-GATE", "WARN", "OK"] as const;
export type GateState = (typeof GATE_STATES)[number];
const ID_RE = /^[0-9a-f-]{36}$/i;

export type GateRow = {
  campaign_id: string; workspace: string; name: string; gate_state: GateState;
  gate_reason?: string | null; bucket?: string | null; kind?: string | null;
  pending?: number | null; pending_verified?: number | null; catchall?: number | null;
  blocked?: number | null; moved_last?: number | null; moved_total?: number | null;
  sent?: number | null; bounced?: number | null; bounce_pct?: number | null;
  sent_24h?: number | null; bounced_24h?: number | null; bounce_pct_24h?: number | null;
  bucket_bounce_pct?: number | null; last_sweep_at?: string | null; last_bounce_at?: string | null;
  paused_at?: string | null; sweep_error?: string | null;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

function authorized(request: Request, env: Env): boolean {
  const secret = env.LEADGEN_INGEST_TOKEN;
  const h = request.headers.get("Authorization");
  if (!secret || !h || !h.startsWith("Bearer ")) return false;
  return timingSafeEqual(h.slice("Bearer ".length), secret);
}

/** One host row -> a clean GateRow, or null (skipped). */
export function parseGateRow(x: unknown): GateRow | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (typeof r.campaign_id !== "string" || !ID_RE.test(r.campaign_id)) return null;
  if (!GATE_STATES.includes(r.gate_state as GateState)) return null;
  if (typeof r.name !== "string" || typeof r.workspace !== "string") return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.slice(0, 300);
  }
  return out as GateRow;
}

const UPSERT_SQL = `INSERT INTO lg_lead_gate (campaign_id, workspace, name, gate_state, body_json, reported_at)
  SELECT json_extract(v.value, '$.campaign_id'), json_extract(v.value, '$.workspace'), json_extract(v.value, '$.name'),
    json_extract(v.value, '$.gate_state'), v.value, ?2
  FROM json_each(?1) AS v WHERE true
  ON CONFLICT (campaign_id) DO UPDATE SET workspace = excluded.workspace, name = excluded.name,
    gate_state = excluded.gate_state, body_json = excluded.body_json, reported_at = excluded.reported_at`;

/** POST /api/ingest/lead-gate: { generated_at, campaigns: GateRow[], buckets: [] }. */
export async function handleLeadGateIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ ok: false, error: "too_large" }, 413);
  let body: { campaigns?: unknown; buckets?: unknown };
  try { body = JSON.parse(text); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  if (!body || typeof body !== "object" || !Array.isArray(body.campaigns)) return json({ ok: false, error: "no_campaigns" }, 400);
  if (body.campaigns.length > MAX_CAMPAIGNS) return json({ ok: false, error: "too_many_campaigns", max: MAX_CAMPAIGNS }, 413);
  const rows = body.campaigns.map(parseGateRow).filter((r): r is GateRow => r !== null);
  const buckets = (Array.isArray(body.buckets) ? body.buckets : [])
    .filter((b): b is { bucket: string } => !!b && typeof b === "object" && typeof (b as { bucket?: unknown }).bucket === "string")
    .slice(0, 50);
  const at = now.toISOString();
  const prev = await env.DB.prepare("SELECT campaign_id, alerted_state FROM lg_lead_gate").all<{ campaign_id: string; alerted_state: string | null }>();
  const alerted = new Map((prev.results ?? []).map((r) => [r.campaign_id, r.alerted_state]));
  const ids = JSON.stringify(rows.map((r) => r.campaign_id));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM lg_lead_gate WHERE campaign_id NOT IN (SELECT value FROM json_each(?1))").bind(ids),
    env.DB.prepare(UPSERT_SQL).bind(JSON.stringify(rows), at),
    env.DB.prepare("DELETE FROM lg_lead_gate_buckets"),
    env.DB.prepare(`INSERT INTO lg_lead_gate_buckets (bucket, body_json, reported_at)
      SELECT json_extract(v.value, '$.bucket'), v.value, ?2 FROM json_each(?1) AS v WHERE true
      ON CONFLICT (bucket) DO UPDATE SET body_json = excluded.body_json`).bind(JSON.stringify(buckets), at),
  ]);
  const changed = rows.filter((r) => gateTransition(alerted.get(r.campaign_id) ?? null, r.gate_state));
  const alert = changed.length ? await sendGateAlert(env, changed, alerted) : "none";
  if (changed.length && alert !== "retry") {
    await env.DB.prepare(`UPDATE lg_lead_gate SET alerted_state = gate_state, alerted_at = ?2
      WHERE campaign_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(changed.map((r) => r.campaign_id)), at).run();
  }
  console.log(`${LOG} ingest ${JSON.stringify({ received: body.campaigns.length, applied: rows.length, changed: changed.length, alert })}`);
  return json({ ok: true, received: body.campaigns.length, applied: rows.length, buckets: buckets.length, alerts: changed.length, alert });
}

/** Alert when the state moved since the last alert. First sight of an OK
 *  campaign is silent; leaving PAUSED/WARN for OK is a "cleared" alert. */
export function gateTransition(last: string | null, now: GateState): boolean {
  if (last === now) return false;
  return !(last === null && now === "OK");
}

const ICON: Record<GateState, string> = { "PAUSED-BY-GATE": ":octagonal_sign:", WARN: ":warning:", OK: ":white_check_mark:" };

/** Slack text for the changed campaigns (pure, for tests). */
export function gateAlertText(changed: GateRow[], last: Map<string, string | null>, appBaseUrl: string): string {
  const lines = changed.map((r) => {
    const was = last.get(r.campaign_id);
    const what = r.gate_state === "OK" ? `cleared (was ${was})` : r.gate_state;
    const why = r.gate_reason ? ` -- ${slackEscape(r.gate_reason)}` : "";
    return `${ICON[r.gate_state]} *${slackEscape(r.name)}* (${slackEscape(r.workspace)}): ${what}${why}`;
  });
  const paused = changed.some((r) => r.gate_state === "PAUSED-BY-GATE");
  return [
    "*Lead quality gate*",
    ...lines,
    ...(paused ? ["Paused by the gate: it never resumes. Review, then resume in Instantly. The gate then judges only sends after the resume."] : []),
    `Board: ${new URL("/outbound", appBaseUrl)}`,
  ].join("\n");
}

/** "sent" | "dead" | "unconfigured" | "retry" (transient: keep for the next POST). */
async function sendGateAlert(env: Env, changed: GateRow[], last: Map<string, string | null>): Promise<string> {
  const url = (env.SLACK_WEBHOOK_LEAD_GATE || env.SLACK_WEBHOOK_URL || "").trim();
  if (!url) { console.warn(`${LOG} slack_unconfigured ${changed.length}`); return "unconfigured"; }
  const r = await postSlackCard(url, gateAlertText(changed, last, env.APP_BASE_URL));
  if (r.ok) return "sent";
  console.warn(`${LOG} slack_failed ${JSON.stringify({ status: r.status, detail: r.detail })}`);
  return r.dead ? "dead" : "retry";
}

export type GateView = GateRow & { reported_at: string; stale: boolean; verified_pct: number | null };

/** Board data: campaign_id -> latest host row, bucket -> bucket row. */
export async function loadLeadGate(env: Env, now: Date): Promise<{ byId: Map<string, GateView>; buckets: Map<string, Record<string, unknown>> }> {
  const [c, b] = await env.DB.batch([
    env.DB.prepare("SELECT body_json, reported_at FROM lg_lead_gate"),
    env.DB.prepare("SELECT bucket, body_json, reported_at FROM lg_lead_gate_buckets"),
  ]);
  const byId = new Map<string, GateView>();
  for (const r of (c.results ?? []) as { body_json: string; reported_at: string }[]) {
    const row = JSON.parse(r.body_json) as GateRow;
    const pend = row.pending ?? null;
    const verified_pct = pend == null ? null : pend === 0 ? 100 : Math.round(((row.pending_verified ?? 0) / pend) * 1000) / 10;
    const stale = now.getTime() - Date.parse(r.reported_at) > GATE_STALE_MINUTES * 60_000;
    byId.set(row.campaign_id, { ...row, reported_at: r.reported_at, stale, verified_pct });
  }
  const buckets = new Map<string, Record<string, unknown>>();
  for (const r of (b.results ?? []) as { bucket: string; body_json: string; reported_at: string }[]) {
    buckets.set(r.bucket, { ...(JSON.parse(r.body_json) as Record<string, unknown>), reported_at: r.reported_at });
  }
  return { byId, buckets };
}
