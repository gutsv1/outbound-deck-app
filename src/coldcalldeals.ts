// Cold Calling sync (2026-11-09): mirrors the deals of Pipedrive pipelines 72/75
// into sdr_cold_call_deals so Reports > Bookings and AE Load can split
// bookings into Cold Calling vs Cold email (rules in src/callcore.ts).
// Budget rules (Pipedrive daily quota is tight):
// - Runs inside the */10 audit cron, at most every CALL_SYNC_EVERY_MINUTES per
//   pipeline (sdr_cold_call_sync.last_run_at), never on red quota (cached
//   reading only, no probe).
// - Only GET /api/v2/deals?pipeline_id=..&sort_by=update_time desc; follows
//   the cursor only while update_time > the stored watermark, <= CALL_MAX_PAGES.
//   No per-deal calls. Never throws. Log tag `sdr_cold_call`.

import { listPipelineDealsV2, type CallDeal } from "./pipedrive";
import { bookedAtFor, CALL_MAX_PAGES, CALL_PIPELINES, CALL_SYNC_EVERY_MINUTES } from "./callcore";
import { quotaLevel, readQuota } from "./quota";
import type { Env } from "./types";

export interface CallSyncResult { pipeline_id: number; outcome: string; pages: number; upserted: number }

const ms = (t: string | null | undefined) => (t ? Date.parse(t) : NaN);

async function applyPage(env: Env, deals: CallDeal[], now: string): Promise<void> {
  if (!deals.length) return;
  const ids = deals.map((d) => d.id);
  const { results } = await env.DB.prepare(
    `SELECT deal_id, stage_id, booked_at FROM sdr_cold_call_deals WHERE deal_id IN (${ids.map(() => "?").join(",")})`,
  ).bind(...ids).all<{ deal_id: number; stage_id: number; booked_at: string | null }>();
  const prev = new Map((results ?? []).map((r) => [r.deal_id, r]));
  await env.DB.batch(deals.map((d) => env.DB.prepare(
    `INSERT INTO sdr_cold_call_deals (deal_id, pipeline_id, stage_id, owner_id, title, booked_at, first_seen_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
     ON CONFLICT(deal_id) DO UPDATE SET pipeline_id = excluded.pipeline_id, stage_id = excluded.stage_id,
       owner_id = excluded.owner_id, title = excluded.title, updated_at = excluded.updated_at,
       booked_at = COALESCE(sdr_cold_call_deals.booked_at, excluded.booked_at)`,
  ).bind(d.id, d.pipeline_id, d.stage_id, d.owner_id, d.title, bookedAtFor(prev.get(d.id) ?? null, d), now)));
}

async function syncPipeline(env: Env, pipelineId: number, now: Date): Promise<CallSyncResult> {
  const st = await env.DB.prepare(`SELECT last_update_time, last_run_at FROM sdr_cold_call_sync WHERE pipeline_id = ?`)
    .bind(pipelineId).first<{ last_update_time: string | null; last_run_at: string | null }>();
  if (st?.last_run_at && now.getTime() - ms(st.last_run_at) < CALL_SYNC_EVERY_MINUTES * 60_000) {
    return { pipeline_id: pipelineId, outcome: "too_soon", pages: 0, upserted: 0 };
  }
  const mark = ms(st?.last_update_time);
  let cursor: string | null = null;
  let pages = 0, upserted = 0, newest = mark, outcome = "ok";
  for (;;) {
    const res = await listPipelineDealsV2(env, pipelineId, cursor);
    pages++;
    if (!res.ok) { outcome = "error"; console.warn("sdr_cold_call", JSON.stringify({ pipelineId, detail: res.detail })); break; }
    const fresh = res.data.deals.filter((d) => !(ms(d.update_time) <= mark));
    for (const d of fresh) if (!(ms(d.update_time) <= newest)) newest = ms(d.update_time);
    await applyPage(env, fresh, now.toISOString());
    upserted += fresh.length;
    cursor = res.data.next_cursor;
    if (!cursor || fresh.length < res.data.deals.length) break;
    if (pages >= CALL_MAX_PAGES) { outcome = "page_cap"; break; }
  }
  const wm = Number.isFinite(newest) ? new Date(newest).toISOString() : null;
  await env.DB.prepare(
    `INSERT INTO sdr_cold_call_sync (pipeline_id, last_update_time, last_run_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(pipeline_id) DO UPDATE SET last_update_time = COALESCE(excluded.last_update_time, last_update_time), last_run_at = excluded.last_run_at`,
  ).bind(pipelineId, wm, now.toISOString()).run();
  return { pipeline_id: pipelineId, outcome, pages, upserted };
}

/** NEVER THROWS. */
export async function runColdCallSync(env: Env, now: Date = new Date()): Promise<CallSyncResult[]> {
  try {
    if (!env.PIPEDRIVE_API_TOKEN) return [];
    const q = await readQuota(env);
    if (quotaLevel(q?.daily_remaining ?? null, q?.daily_limit ?? null) === "red") return [];
    const out: CallSyncResult[] = [];
    for (const p of CALL_PIPELINES) out.push(await syncPipeline(env, p, now));
    return out;
  } catch (err) {
    console.warn("sdr_cold_call", String(err).slice(0, 200));
    return [];
  }
}

/** The classifier's set: every deal_id seen in the Cold Calling pipelines. */
/** Readers never fail on this table: before migration 0045 is applied (or on
 *  any D1 error) they degrade to "no Cold Calling deals", so AE Load and Reports
 *  keep working and everything reads as cold email. */
async function soft<T>(what: string, fallback: T, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    console.warn("sdr_cold_call", what, String(err).slice(0, 160));
    return fallback;
  }
}

export async function loadColdCallSet(env: Env): Promise<Set<number>> {
  return soft("set_unavailable", new Set<number>(), async () => {
    const { results } = await env.DB.prepare(`SELECT deal_id FROM sdr_cold_call_deals`).all<{ deal_id: number }>();
    const set = new Set((results ?? []).map((r) => r.deal_id));
    // Post-consolidation (2026-11-09): Deal Source 834 deals tracked by the
    // Cold Calling week scan (sdr_callweek_state) are Cold Calling deals too.
    for (const [id] of await loadCallWeekEvents(env)) set.add(id);
    return set;
  });
}

const BRAND_PIPELINE: Record<string, number> = { wp: 12, plq: 59, inv: 37 };

/** deal_id -> booked events from every stored Cold Calling week scan. */
async function loadCallWeekEvents(env: Env): Promise<Map<number, { brand: string; day: string }[]>> {
  const out = new Map<number, { brand: string; day: string }[]>();
  const res = await env.DB.prepare(`SELECT state_json FROM sdr_callweek_state`).all<{ state_json: string }>().catch(() => null);
  for (const r of res?.results ?? []) {
    let st: { deals?: Record<string, { kind: string; brand: string; day: string }[]> };
    try { st = JSON.parse(r.state_json); } catch { continue; }
    for (const [k, evs] of Object.entries(st.deals ?? {})) {
      const id = Number(k);
      if (!Number.isFinite(id)) continue;
      const list = out.get(id) ?? [];
      for (const e of evs ?? []) if (e.kind === "booked" && !list.some((x) => x.day === e.day)) list.push({ brand: e.brand, day: e.day });
      out.set(id, list);
    }
  }
  return out;
}

export interface CallBookingRow { deal_id: number; pipeline_id: number; booked_at: string; owner_email: string | null; title: string | null }

/** Cold Calling bookings with booked_at in [from, to), owner -> AE email. */
export async function loadColdCallBookings(env: Env, from: string, to: string): Promise<CallBookingRow[]> {
  return soft("bookings_unavailable", [] as CallBookingRow[], async () => {
  const { results } = await env.DB.prepare(
    `SELECT d.deal_id, d.pipeline_id, d.booked_at, d.title,
            (SELECT u.email FROM sdr_pipedrive_users u WHERE u.pipedrive_user_id = d.owner_id ORDER BY u.active DESC LIMIT 1) AS owner_email
       FROM sdr_cold_call_deals d WHERE d.booked_at >= ? AND d.booked_at < ? ORDER BY d.booked_at`,
  ).bind(from, to).all<CallBookingRow>();
  const rows = results ?? [];
  const seen = new Set(rows.map((r) => r.deal_id));
  // Deal Source 834 bookings (day-level only; noon PT keeps the PT day).
  for (const [id, evs] of await loadCallWeekEvents(env)) {
    if (seen.has(id)) continue;
    const e = evs.map((x) => ({ ...x, at: `${x.day}T20:00:00.000Z` })).find((x) => x.at >= from && x.at < to);
    if (!e) continue;
    seen.add(id);
    rows.push({ deal_id: id, pipeline_id: BRAND_PIPELINE[e.brand] ?? 12, booked_at: e.at, owner_email: null, title: null });
  }
  return rows.sort((a, b) => a.booked_at.localeCompare(b.booked_at));
  });
}
