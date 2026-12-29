// GET /api/reports/cold-calling-week?week=YYYY-MM-DD (2026-11-13): Rue's Cold Calling
// table, Mon-Fri of the week, from Pipedrive deals whose Deal Source is
// Cold Calling Campaign (rules in src/callweekcore.ts).
// Budget (Pipedrive quota is shared and tight; a Worker request may make at
// most 50 subrequests):
// - Resumable scan per week, state in sdr_callweek_state (migration 0049). Each
//   request runs at most CALLW_STEP_CALLS Pipedrive calls and persists the
//   cursor; the UI re-requests while `complete` is false.
// - First scan of a week: v2 /deals?pipeline_id&updated_since=<Monday 00:00
//   PT> for 12/59/37, filter Deal Source == 834, then one v1 flow per match.
// - Afterwards at most every CALLW_REFRESH_MINUTES: updated_since = the last
//   completed scan's start, so only deals changed since are re-flowed.
// - Never steps on a red cached quota (serves the stored grid). Admin only.
// Dial rows: no data source exists (Rue's sheet stopped 2026-10-30); the
// response says so and the UI draws them as a dash. Log tag `sdr_callweek`.
import { addDays, ptDate, ptInstant } from "./aecore";
import { validDay } from "./dailyreport";
import { json } from "./obshared";
import { buildDialRows, loadDials } from "./callstats";
import { listDealStageChanges, listDealsUpdatedSinceV2 } from "./pipedrive";
import { buildWeekGrid, dealEvents, isColdCalling, mondayOf, CALLW_PIPELINES, type CallEvent } from "./callweekcore";
import { quotaLevel, readQuota } from "./quota";
import type { Env, SdrUser } from "./types";

export const CALLW_REFRESH_MINUTES = 15;
export const CALLW_STEP_CALLS = 40;

export interface CallwScan { started_at: string; since: string; pi: number; cursor: string | null; pending: number[] }
export interface CallwState { synced_since: string | null; completed_at: string | null; scan: CallwScan | null; deals: Record<string, CallEvent[]>; last_error: string | null }

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

async function loadState(env: Env, week: string): Promise<CallwState> {
  const r = await env.DB.prepare(`SELECT state_json FROM sdr_callweek_state WHERE week = ?`).bind(week).first<{ state_json: string }>();
  if (r) { try { return JSON.parse(r.state_json) as CallwState; } catch { /* reset */ } }
  return { synced_since: null, completed_at: null, scan: null, deals: {}, last_error: null };
}

async function saveState(env: Env, week: string, st: CallwState, now: Date): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO sdr_callweek_state (week, state_json, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(week) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at`,
  ).bind(week, JSON.stringify(st), now.toISOString()).run();
}

/** One bounded step of the scan. Mutates `st`. Returns calls made. */
export async function stepScan(env: Env, monday: string, st: CallwState, now: Date, budget = CALLW_STEP_CALLS): Promise<number> {
  if (!st.scan) {
    if (st.completed_at && now.getTime() - Date.parse(st.completed_at) < CALLW_REFRESH_MINUTES * 60_000) return 0;
    st.scan = { started_at: now.toISOString(), since: st.synced_since ?? iso(ptInstant(monday, 0)), pi: 0, cursor: null, pending: [] };
  }
  const sc = st.scan;
  let calls = 0;
  st.last_error = null;
  while (calls < budget) {
    if (sc.pi < CALLW_PIPELINES.length) {
      const res = await listDealsUpdatedSinceV2(env, CALLW_PIPELINES[sc.pi], sc.since, sc.cursor);
      calls++;
      if (!res.ok) { st.last_error = res.detail.slice(0, 160); break; }
      for (const d of res.data.deals) if (isColdCalling(d.custom_fields) && !sc.pending.includes(d.id)) sc.pending.push(d.id);
      sc.cursor = res.data.next_cursor;
      if (!sc.cursor) sc.pi++;
    } else if (sc.pending.length) {
      const id = sc.pending[0];
      const r = await listDealStageChanges(env, id);
      calls++;
      if (!r.ok) { st.last_error = r.detail.slice(0, 160); break; }
      st.deals[String(id)] = dealEvents(id, r.data);
      sc.pending.shift();
    } else {
      // Overlap a minute so a deal updated during the scan is seen next time.
      st.synced_since = iso(Date.parse(sc.started_at) - 60_000);
      st.completed_at = now.toISOString();
      st.scan = null;
      break;
    }
  }
  if (st.last_error) console.warn("sdr_callweek", JSON.stringify({ monday, error: st.last_error }));
  return calls;
}

export async function handleColdCallWeek(env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const q = url.searchParams.get("week");
    const today = ptDate(now);
    const monday = mondayOf(q && validDay(q) ? q : today);
    const st = await loadState(env, monday);
    let calls = 0, skipped: string | null = null;
    if (monday > today) skipped = "future_week";
    else if (!env.PIPEDRIVE_API_TOKEN) skipped = "pipedrive_unconfigured";
    else {
      const quota = await readQuota(env).catch(() => null);
      if (quotaLevel(quota?.daily_remaining ?? null, quota?.daily_limit ?? null) === "red") skipped = "quota_red";
      else {
        calls = await stepScan(env, monday, st, now);
        if (calls) await saveState(env, monday, st, now);
      }
    }
    const events = Object.values(st.deals).flat();
    const grid = buildWeekGrid(monday, events);
    const dl = await loadDials(env, grid.days);
    const bookedBy = (b: string) => grid.rows.find((r) => r.brand === b && r.kind === "booked")?.days ?? [];
    const dialRows = buildDialRows(grid.days, dl.rows, { wp: bookedBy("wp"), plq: bookedBy("plq"), inv: bookedBy("inv") });
    return json({
      ok: true, week: monday, days: grid.days, rows: grid.rows,
      prev_week: addDays(monday, -7), next_week: addDays(monday, 7),
      dials: dl.rows.length
        ? { available: true, rows: dialRows, updated_at: dl.updated_at }
        : { available: false, rows: dialRows, updated_at: dl.updated_at, note: "dial counts not available" },
      complete: !st.scan && (!!st.completed_at || skipped === "future_week"),
      completed_at: st.completed_at, pending: st.scan ? st.scan.pending.length : 0,
      scanning_pipeline: st.scan && st.scan.pi < CALLW_PIPELINES.length ? CALLW_PIPELINES[st.scan.pi] : null,
      deals_tracked: Object.keys(st.deals).length, pipedrive_calls: calls, skipped, last_error: st.last_error,
    });
  } catch (err) {
    console.warn("sdr_callweek failed", String(err).slice(0, 200));
    return json({ ok: false, error: "cold_calling_week_unavailable" }, 503);
  }
}
