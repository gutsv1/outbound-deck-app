// Outbound Campaign board (slice 1): GET /api/outbound/campaigns.
//
// WHY: the six NEW campaigns (cloudpeak / inlume / pelican x DM / Generic)
// and their HOLD campaigns are judged on bounce rate before anyone scales
// them. This route shows them live, READ-ONLY, from Instantly.
// Rules:
// - GET only: listCampaigns() (search NEW, HOLD) then campaignAnalytics(ids)
//   from src/instantly.ts,
//   read keys preferred (instantlyReadKey). No write action exists.
// - one Instantly snapshot per workspace per OB_CACHE_MINUTES (10), kept in
//   lg_campaign_cache. A failed refresh serves the last snapshot, marked
//   stale with the error code, never a 500.
// - every refresh CLAIMS its calls in sdr_mh_calls first (the Mailbox Health
//   per-workspace daily budget, MH_DAILY_CALLS_PER_WORKSPACE): over budget =
//   no call, `budget` state.
// - cell.quality / bucket quality = the lead quality gate state the leadgen
//   host POSTs (src/obgate.ts), read from D1 only.
// - every judgement (gate level, bounce %, status words, launched_at) is
//   computed here; public/outbound*.js only repeats it.
// - launched_at = first time a NEW campaign was seen with sends > 0
//   (lg_campaign_seen), back-dated to its schedule start when that is earlier.

import { campaignAnalytics, instantlyReadKey, listCampaigns, type InstantlyCampaign, type InstantlyCampaignStats } from "./instantly";
import { KW_BUCKETS } from "./obkeywords";
import { loadLeadGate, type GateView } from "./obgate";
import { guarded, json, LOG } from "./obshared";
import { MH_DAILY_CALLS_PER_WORKSPACE, type Env, type SdrUser } from "./types";

export const OB_WORKSPACES = ["westpeak", "pelicaniq"] as const;
export const OB_CACHE_MINUTES = 10;
/** Bounce gate (percent of sent): < GREEN = ready to scale, >= RED = pause. */
export const OB_GATE_GREEN_PCT = 2;
export const OB_GATE_RED_PCT = 3;
const CALLS_PER_REFRESH = 3;
/** Board campaigns read per workspace (list page size). */
const MAX_BOARD_CAMPAIGNS = 100;
const NAME_RE = /^\s*(NEW|HOLD)\s*[·•|:-]\s*/i;
const STATUS_TEXT: Record<string, string> = {
  "0": "Draft", "1": "Active", "2": "Paused", "3": "Completed", "4": "Running subsequences",
  "-99": "Account suspended", "-1": "Accounts unhealthy", "-2": "Bounce protect",
};

export type Snapshot = { campaigns: (InstantlyCampaignStats & { start_date: string | null; created: string | null })[] };
type WsState = { workspace: string; state: string; fetched_at: string | null; age_min: number | null; stale: boolean };

/** "NEW · Cloudpeak · DM" -> {stage, bucket, kind}; null when not a board campaign. */
export function parseCampaignName(name: string): { stage: "new" | "hold"; bucket: string | null; kind: "dm" | "generic" | null } | null {
  const m = name.match(NAME_RE);
  if (!m) return null;
  const lower = name.toLowerCase();
  const bucket = KW_BUCKETS.find((b) => lower.includes(b)) ?? null;
  const kind = /\bdm\b|decision[\s-]*maker/i.test(name) ? "dm" : /generic/i.test(name) ? "generic" : null;
  return { stage: m[1].toLowerCase() as "new" | "hold", bucket, kind };
}

/** Bounce gate from sent/bounced. No sends yet = "waiting". */
export function gateFor(sent: number, bounced: number): { level: string; label: string; bounce_pct: number | null } {
  if (!sent) return { level: "waiting", label: "no sends yet", bounce_pct: null };
  const pct = Math.round((bounced / sent) * 10_000) / 100;
  if (pct < OB_GATE_GREEN_PCT) return { level: "green", label: "ready to scale", bounce_pct: pct };
  if (pct < OB_GATE_RED_PCT) return { level: "yellow", label: "watch", bounce_pct: pct };
  return { level: "red", label: "pause", bounce_pct: pct };
}

/** Claims `n` calls of today's per-workspace budget in ONE guarded upsert. */
export async function claimCalls(env: Env, ws: string, now: Date, n: number): Promise<boolean> {
  const r = await env.DB.prepare(
    `INSERT INTO sdr_mh_calls (workspace, day, calls) SELECT ?1, ?2, ?3 WHERE ?3 <= ?4
     ON CONFLICT (workspace, day) DO UPDATE SET calls = calls + ?3 WHERE calls + ?3 <= ?4`,
  ).bind(ws, now.toISOString().slice(0, 10), n, MH_DAILY_CALLS_PER_WORKSPACE).run();
  return (r.meta.changes ?? 0) === 1;
}

/** One live read of a workspace: the NEW and HOLD campaign lists (by name),
 *  then analytics for exactly those ids. 3 calls, claimed up front. */
export async function fetchSnapshot(env: Env, ws: string, now: Date): Promise<{ ok: true; snap: Snapshot } | { ok: false; error: string }> {
  const key = instantlyReadKey(env, ws);
  if (!key) return { ok: false, error: "no_key" };
  if (!(await claimCalls(env, ws, now, CALLS_PER_REFRESH))) return { ok: false, error: "budget" };
  const meta = new Map<string, InstantlyCampaign>();
  for (const search of ["NEW", "HOLD"]) {
    const list = await listCampaigns(env, key, search);
    if (!list.ok) return { ok: false, error: list.error };
    for (const c of list.data) if (parseCampaignName(c.name)) meta.set(c.id, c);
  }
  const ids = [...meta.keys()].slice(0, MAX_BOARD_CAMPAIGNS);
  const stats = await campaignAnalytics(env, key, ids);
  if (!stats.ok) return { ok: false, error: stats.error };
  const byId = new Map(stats.data.map((c) => [c.id, c]));
  const campaigns = ids.map((id) => {
    const m = meta.get(id)!;
    const st = byId.get(id) ?? { id, name: m.name, status: m.status, leads: 0, contacted: 0, sent: 0, replies: 0, bounced: 0, completed: 0 };
    return { ...st, name: m.name, status: st.status ?? m.status, start_date: m.start_date, created: m.created };
  });
  return { ok: true, snap: { campaigns } };
}

/** Cached snapshot per workspace; refreshes those older than OB_CACHE_MINUTES. */
async function snapshots(env: Env, now: Date): Promise<{ states: WsState[]; rows: (Snapshot["campaigns"][number] & { workspace: string })[] }> {
  const { results } = await env.DB.prepare("SELECT workspace, fetched_at, body_json FROM lg_campaign_cache").all<{ workspace: string; fetched_at: string; body_json: string }>();
  const cached = new Map(results.map((r) => [r.workspace, r]));
  const states: WsState[] = []; const rows: (Snapshot["campaigns"][number] & { workspace: string })[] = [];
  await Promise.all(OB_WORKSPACES.map(async (ws) => {
    let row = cached.get(ws) ?? null;
    let state = "ok";
    const age = row ? (now.getTime() - Date.parse(row.fetched_at)) / 60_000 : Infinity;
    if (!(age < OB_CACHE_MINUTES)) {
      const live = await fetchSnapshot(env, ws, now);
      if (live.ok) {
        row = { workspace: ws, fetched_at: now.toISOString(), body_json: JSON.stringify(live.snap) };
        await env.DB.prepare(
          `INSERT INTO lg_campaign_cache (workspace, fetched_at, body_json) VALUES (?1, ?2, ?3)
           ON CONFLICT (workspace) DO UPDATE SET fetched_at = excluded.fetched_at, body_json = excluded.body_json`,
        ).bind(ws, row.fetched_at, row.body_json).run();
      } else {
        state = live.error;
        console.warn(`${LOG} campaigns_refresh ${JSON.stringify({ ws, error: live.error })}`);
      }
    }
    const ageMin = row ? Math.max(0, Math.floor((now.getTime() - Date.parse(row.fetched_at)) / 60_000)) : null;
    states.push({ workspace: ws, state, fetched_at: row?.fetched_at ?? null, age_min: ageMin, stale: state !== "ok" });
    if (row) for (const c of (JSON.parse(row.body_json) as Snapshot).campaigns) rows.push({ ...c, workspace: ws });
  }));
  states.sort((a, b) => OB_WORKSPACES.indexOf(a.workspace as never) - OB_WORKSPACES.indexOf(b.workspace as never));
  return { states, rows };
}

/** Stamps launched_at for NEW campaigns first seen sending; returns id -> launched_at. */
async function launchStamps(env: Env, rows: { id: string; workspace: string; name: string; sent: number; start_date: string | null }[], now: Date): Promise<Map<string, string>> {
  const nowIso = now.toISOString();
  const fresh = rows.filter((r) => r.sent > 0).map((r) => {
    const s = r.start_date && Date.parse(r.start_date) < now.getTime() ? new Date(Date.parse(r.start_date)).toISOString() : nowIso;
    return { id: r.id, ws: r.workspace, name: r.name, at: s };
  });
  if (fresh.length) {
    await env.DB.prepare(
      `INSERT INTO lg_campaign_seen (campaign_id, workspace, name, launched_at)
       SELECT json_extract(j.value, '$.id'), json_extract(j.value, '$.ws'), json_extract(j.value, '$.name'), json_extract(j.value, '$.at')
       FROM json_each(?1) j WHERE true ON CONFLICT (campaign_id) DO NOTHING`,
    ).bind(JSON.stringify(fresh)).run();
  }
  const { results } = await env.DB.prepare("SELECT campaign_id, launched_at FROM lg_campaign_seen").all<{ campaign_id: string; launched_at: string }>();
  return new Map(results.map((r) => [r.campaign_id, r.launched_at]));
}

/** Lead quality gate block for one campaign (null = the gate has not reported it). */
export function qualityFor(q: GateView | undefined, now: Date) {
  if (!q) return null;
  const sweep = q.last_sweep_at ? Math.max(0, Math.floor((now.getTime() - Date.parse(q.last_sweep_at)) / 60_000)) : null;
  return {
    state: q.gate_state, reason: q.gate_reason ?? q.sweep_error ?? null, stale: q.stale,
    pending: q.pending ?? null, verified_pct: q.verified_pct, catchall: q.catchall ?? null, blocked: q.blocked ?? null,
    moved_total: q.moved_total ?? null, last_sweep_at: q.last_sweep_at ?? null, sweep_age_min: sweep,
    paused_at: q.paused_at ?? null, reported_at: q.reported_at,
  };
}

function cell(c: Snapshot["campaigns"][number] & { workspace: string }, launched: string | null, q: ReturnType<typeof qualityFor> = null) {
  const g = gateFor(c.sent, c.bounced);
  return {
    id: c.id, name: c.name, workspace: c.workspace, status: c.status,
    status_text: STATUS_TEXT[String(c.status)] ?? "Unknown", live: c.status === 1 || c.status === 4,
    leads: c.leads, contacted: c.contacted, sent: c.sent, replies: c.replies, bounced: c.bounced,
    bounce_pct: g.bounce_pct, gate: { level: g.level, label: g.label }, launched_at: launched,
    quality: q,
  };
}

/** GET /api/outbound/campaigns: the board, by bucket. */
export async function handleCampaigns(env: Env, user: SdrUser, now = new Date()): Promise<Response> {
  return guarded(user, "campaigns", async () => {
    const { states, rows } = await snapshots(env, now);
    const parsed = rows.map((r) => ({ r, p: parseCampaignName(r.name)! }));
    const launched = await launchStamps(env, parsed.filter((x) => x.p.stage === "new").map((x) => x.r), now);
    const lg = await loadLeadGate(env, now);
    const buckets = KW_BUCKETS.map((bucket) => {
      const mine = parsed.filter((x) => x.p.bucket === bucket);
      const pick = (kind: string) => mine.filter((x) => x.p.stage === "new" && x.p.kind === kind).map((x) => cell(x.r, launched.get(x.r.id) ?? null, qualityFor(lg.byId.get(x.r.id), now)));
      const dm = pick("dm"); const generic = pick("generic");
      const news = [...dm, ...generic];
      const holds = mine.filter((x) => x.p.stage === "hold").map((x) => x.r);
      const sent = news.reduce((s, c) => s + c.sent, 0); const bounced = news.reduce((s, c) => s + c.bounced, 0);
      const g = gateFor(sent, bounced);
      const stamps = news.map((c) => c.launched_at).filter((v): v is string => !!v).sort();
      return {
        bucket, dm, generic,
        hold: { leads: holds.reduce((s, c) => s + c.leads, 0), campaigns: holds.map((c) => ({ id: c.id, name: c.name, workspace: c.workspace, leads: c.leads, status_text: STATUS_TEXT[String(c.status)] ?? "Unknown" })) },
        totals: { sent, bounced, replies: news.reduce((s, c) => s + c.replies, 0), bounce_pct: g.bounce_pct, gate: { level: g.level, label: g.label } },
        launched_at: stamps[0] ?? null,
        quality: lg.buckets.has(bucket) ? { catchall_release_ok: lg.buckets.get(bucket)!.catchall_release_ok === true, worst_pct: lg.buckets.get(bucket)!.worst_pct ?? null } : null,
      };
    });
    const other = parsed.filter((x) => !x.p.bucket || (x.p.stage === "new" && !x.p.kind)).map((x) => ({ id: x.r.id, name: x.r.name, workspace: x.r.workspace }));
    return json({
      ok: true, generated_at: now.toISOString(), cache_minutes: OB_CACHE_MINUTES,
      gate: { green_below_pct: OB_GATE_GREEN_PCT, red_from_pct: OB_GATE_RED_PCT },
      workspaces: states, buckets, other,
    });
  });
}
