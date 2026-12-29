// The Deals tab's read routes (spec 4.2-4.4): overview by lane,
// one deal's timeline, the reconcile findings, and the cycle history.
//
// ADMIN ONLY, gated HERE and not in the router, like handleAgents(): the
// `admin_required` 403 is a different answer from the gate's 401 and only the
// handler can tell them apart. Not tenant-scoped -- an admin has no scope,
// and there is nothing tenant-shaped in this data: a Pipedrive deal belongs
// to Westpeak, not to a SalesCanyon client.
//
// Every "minutes ago" is computed on the server against `now`, and every
// threshold ("quiet") is applied here; the SPA maps words to classes and
// makes no judgement of its own (house rule, public/agents.js precedent).
//
// A D1 failure answers 503 `deals_unavailable` with the error, the shape
// handleAgents() uses, so the page can say "the database is unreachable".

import type { Env, SdrDeal, SdrDealDrift, SdrLane, SdrReconcileRun, SdrUser } from "./types";
import { FU_MAX } from "./types";
import { nextDueAt } from "./reconcile";

export const RAISED_LIST_CAP = 50;
export const CYCLES_CAP = 30;
export const TIMELINE_CAP = 200;
/** A lane with no event for this long reads "quiet". Same number as
 *  QUIET_MINUTES in src/agents.ts, on purpose. */
export const LANE_QUIET_MINUTES = 120;

/** THE drift scope (plan A8, migration 0013): findings are read only for the
 *  newest run whose flip to `done` landed. A `running` or `failed` run's rows
 *  are never shown, so a half-written rebuild cannot leak into any reader. */
const DONE_RUN_ID_SQL = "(SELECT id FROM sdr_reconcile_runs WHERE outcome = 'done' ORDER BY id DESC LIMIT 1)";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function forbidden(): Response {
  return json({ ok: false, error: "admin_required" }, 403);
}

function unavailable(err: unknown): Response {
  return json({ ok: false, error: "deals_unavailable", last_error: String(err).slice(0, 200) }, 503);
}

/** Whole minutes since `iso`; a future timestamp clamps to 0. */
export function minutesSince(iso: string | null, now: Date): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.floor((now.getTime() - ms) / 60_000));
}

function parseCounts(cycleJson: string | null): Record<string, number | boolean> {
  if (!cycleJson) return {};
  try {
    const v: unknown = JSON.parse(cycleJson);
    return typeof v === "object" && v !== null ? (v as Record<string, number | boolean>) : {};
  } catch {
    return {};
  }
}

interface CycleRow {
  id: number;
  agent: string;
  occurred_at: string;
  cycle_json: string | null;
  summary: string | null;
}

function cycleView(c: CycleRow, now: Date) {
  const counts = parseCounts(c.cycle_json);
  const { budget_guard, ...rest } = counts;
  return {
    id: c.id,
    agent: c.agent,
    occurred_at: c.occurred_at,
    minutes_ago: minutesSince(c.occurred_at, now),
    counts: rest,
    budget_guard: budget_guard === true,
    summary: c.summary,
  };
}

async function all<T>(stmt: D1PreparedStatement): Promise<T[]> {
  return (await stmt.all<T>()).results ?? [];
}

// ── GET /api/deals ──────────────────────────────────────────────────────────

interface LaneAgg {
  lane: string;
  open: number;
  held: number;
  raised: number;
  handoff: number;
  lost_7d: number;
  won_7d: number;
  last_event_at: string | null;
  fu0: number; fu1: number; fu2: number; fu3: number; fu4: number; fu5: number;
}

export async function handleDealsOverview(env: Env, user: SdrUser, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    const nowIso = now.toISOString();
    const d7 = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const d30 = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    const h24 = new Date(now.getTime() - 86_400_000).toISOString();

    const lanes = await all<SdrLane>(
      env.DB.prepare("SELECT * FROM sdr_lanes WHERE active = 1 ORDER BY sort_order"),
    );
    const fuCols = Array.from({ length: FU_MAX + 1 }, (_, i) =>
      `SUM(CASE WHEN status = 'open' AND fu_count = ${i} THEN 1 ELSE 0 END) AS fu${i}`,
    ).join(", ");
    const aggs = await all<LaneAgg>(
      env.DB.prepare(
        "SELECT lane, " +
          "SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open, " +
          "SUM(CASE WHEN status = 'open' AND hold_reason IS NOT NULL THEN 1 ELSE 0 END) AS held, " +
          "SUM(CASE WHEN status = 'open' AND raised_at IS NOT NULL THEN 1 ELSE 0 END) AS raised, " +
          "SUM(CASE WHEN status = 'handoff' THEN 1 ELSE 0 END) AS handoff, " +
          "SUM(CASE WHEN status = 'lost' AND last_event_at >= ? THEN 1 ELSE 0 END) AS lost_7d, " +
          "SUM(CASE WHEN status = 'won' AND last_event_at >= ? THEN 1 ELSE 0 END) AS won_7d, " +
          `MAX(last_event_at) AS last_event_at, ${fuCols} FROM sdr_deals GROUP BY lane`,
      ).bind(d7, d7),
    );
    const aggByLane = new Map(aggs.map((a) => [a.lane, a]));

    const lastCycles = await all<CycleRow>(
      env.DB.prepare(
        "SELECT id, agent, occurred_at, cycle_json, summary FROM sdr_deal_events e " +
          "WHERE kind = 'cycle' AND id = (SELECT MAX(id) FROM sdr_deal_events WHERE kind = 'cycle' AND agent = e.agent)",
      ),
    );
    const cycleByLane = new Map(lastCycles.map((c) => [c.agent, c]));

    const laneViews = lanes.map((l) => {
      const key = l.key.toLowerCase();
      const a = aggByLane.get(key);
      const mins = minutesSince(a?.last_event_at ?? null, now);
      const lc = cycleByLane.get(key);
      return {
        key,
        label: l.label,
        brand: l.brand,
        pipeline_id: l.pipeline_id,
        stage_id: l.stage_id,
        open: a?.open ?? 0,
        held: a?.held ?? 0,
        raised: a?.raised ?? 0,
        handoff: a?.handoff ?? 0,
        lost_7d: a?.lost_7d ?? 0,
        won_7d: a?.won_7d ?? 0,
        fu: a ? [a.fu0, a.fu1, a.fu2, a.fu3, a.fu4, a.fu5] : [0, 0, 0, 0, 0, 0],
        last_event_at: a?.last_event_at ?? null,
        last_event_minutes_ago: mins,
        quiet: mins === null || mins > LANE_QUIET_MINUTES,
        last_cycle: lc ? cycleView(lc, now) : null,
      };
    });

    const totals = await env.DB.prepare(
      "SELECT COUNT(*) AS deals, " +
        "SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open, " +
        "SUM(CASE WHEN status = 'open' AND raised_at IS NOT NULL THEN 1 ELSE 0 END) AS raised, " +
        "SUM(CASE WHEN status = 'open' AND hold_reason IS NOT NULL THEN 1 ELSE 0 END) AS held " +
        "FROM sdr_deals",
    ).first<{ deals: number; open: number | null; raised: number | null; held: number | null }>();
    const events24h = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sdr_deal_events WHERE received_at >= ?",
    ).bind(h24).first<{ n: number }>();

    const raised = (await all<SdrDeal>(
      env.DB.prepare(
        "SELECT deal_id, lane, raised_at, phase, fu_count, pd_title, pd_stage_id, last_event_id " +
          "FROM sdr_deals WHERE status = 'open' AND raised_at IS NOT NULL ORDER BY raised_at DESC LIMIT ?",
      ).bind(RAISED_LIST_CAP),
    ));
    const raisedNotes = raised.length === 0 ? [] : await all<{ event_id: string; note: string | null }>(
      env.DB.prepare(
        `SELECT event_id, note FROM sdr_deal_events WHERE event_id IN (${raised.map(() => "?").join(",")})`,
      ).bind(...raised.map((r) => r.last_event_id)),
    );
    const noteById = new Map(raisedNotes.map((n) => [n.event_id, n.note]));

    const fuRows = await all<{ fu_count: number; n: number }>(
      env.DB.prepare("SELECT fu_count, COUNT(*) AS n FROM sdr_deals WHERE status = 'open' GROUP BY fu_count"),
    );
    const fu_distribution: Record<string, number> = {};
    for (let i = 0; i <= FU_MAX; i += 1) fu_distribution[String(i)] = 0;
    for (const r of fuRows) fu_distribution[String(r.fu_count)] = r.n;

    const lost_reasons = await all<{ reason: string; n: number }>(
      env.DB.prepare(
        "SELECT COALESCE(lost_reason, 'unspecified') AS reason, COUNT(*) AS n FROM sdr_deals " +
          "WHERE status = 'lost' AND last_event_at >= ? GROUP BY reason ORDER BY n DESC",
      ).bind(d30),
    );

    const cycles = await all<CycleRow>(
      env.DB.prepare(
        "SELECT id, agent, occurred_at, cycle_json, summary FROM sdr_deal_events " +
          "WHERE kind = 'cycle' ORDER BY occurred_at DESC, id DESC LIMIT ?",
      ).bind(CYCLES_CAP),
    );

    const lastRun = await env.DB.prepare("SELECT * FROM sdr_reconcile_runs ORDER BY id DESC LIMIT 1")
      .first<SdrReconcileRun>();
    // The last DONE run rides beside last_run so the page can say "showing
    // findings from <date>" when last night was skipped or failed (SPA handoff
    // item 3). Same row shape as last_run.
    const lastDone = await env.DB.prepare(
      "SELECT * FROM sdr_reconcile_runs WHERE outcome = 'done' ORDER BY id DESC LIMIT 1",
    ).first<SdrReconcileRun>();
    const driftCounts = await all<{ kind: string; n: number }>(
      env.DB.prepare(`SELECT kind, COUNT(*) AS n FROM sdr_deal_drift WHERE run_id = ${DONE_RUN_ID_SQL} GROUP BY kind`),
    );
    const dc = Object.fromEntries(driftCounts.map((r) => [r.kind, r.n]));
    const lastRunMins = minutesSince(lastRun?.started_at ?? null, now);

    return json({
      ok: true,
      generated_at: nowIso,
      totals: {
        deals: totals?.deals ?? 0,
        open: totals?.open ?? 0,
        raised: totals?.raised ?? 0,
        held: totals?.held ?? 0,
        events_24h: events24h?.n ?? 0,
      },
      lanes: laneViews,
      raised: raised.map((r) => ({
        deal_id: r.deal_id,
        lane: r.lane,
        raised_at: r.raised_at,
        raised_minutes_ago: minutesSince(r.raised_at, now),
        phase: r.phase,
        fu_count: r.fu_count,
        note: noteById.get(r.last_event_id ?? "") ?? null,
        pd_title: r.pd_title,
        pd_stage_id: r.pd_stage_id,
      })),
      fu_distribution,
      lost_reasons,
      cycles: cycles.map((c) => cycleView(c, now)),
      reconcile: {
        configured: Boolean(env.PIPEDRIVE_API_TOKEN),
        last_run: lastRun ?? null,
        last_done: lastDone ?? null,
        last_run_hours_ago: lastRunMins === null ? null : Math.floor(lastRunMins / 60),
        next_due_at: nextDueAt(lastDone ? new Date(Date.parse(lastDone.started_at)) : now),
        drift_count: (dc.status ?? 0) + (dc.stage ?? 0),
        untouched_count: dc.untouched ?? 0,
        // A truncated sweep (page_cap) computes no orphans: null, never 0,
        // so the panel says "not computed" rather than "none" (plan A10).
        orphan_count: lastDone?.scan_complete === 0 ? null : (dc.orphan ?? 0),
      },
    });
  } catch (err) {
    return unavailable(err);
  }
}

// ── GET /api/deals/:deal_id ─────────────────────────────────────────────────

export async function handleDealDetail(env: Env, user: SdrUser, dealId: number, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    const deal = await env.DB.prepare("SELECT * FROM sdr_deals WHERE deal_id = ?").bind(dealId).first<SdrDeal>();
    if (!deal) return json({ ok: false, error: "not_found" }, 404);
    const drift = await env.DB.prepare(`SELECT * FROM sdr_deal_drift WHERE deal_id = ? AND run_id = ${DONE_RUN_ID_SQL}`)
      .bind(dealId).first<SdrDealDrift>();
    const events = await all<Record<string, unknown> & { occurred_at: string; applied: number; raw: string | null; action: string | null }>(
      env.DB.prepare(
        "SELECT id, event_id, kind, agent, occurred_at, received_at, action, phase, fu_count, status, " +
          "hold_reason, lost_reason, instantly_send_id, note, applied, session_id, run_id, raw " +
          "FROM sdr_deal_events WHERE deal_id = ? ORDER BY occurred_at DESC, id DESC LIMIT ?",
      ).bind(dealId, TIMELINE_CAP + 1),
    );
    const truncated = events.length > TIMELINE_CAP;
    const { pd_status, pd_stage_id, pd_pipeline_id, pd_owner_id, pd_title, pd_updated_at, pd_seen_at, last_event_id, ...rest } = deal;
    void last_event_id;
    const seenMins = minutesSince(pd_seen_at, now);
    return json({
      ok: true,
      deal: {
        ...rest,
        last_event_minutes_ago: minutesSince(deal.last_event_at, now),
        raised_minutes_ago: minutesSince(deal.raised_at, now),
        pipedrive: pd_seen_at === null ? null : {
          status: pd_status, stage_id: pd_stage_id, pipeline_id: pd_pipeline_id, title: pd_title,
          owner_id: pd_owner_id, updated_at: pd_updated_at, seen_at: pd_seen_at,
          seen_hours_ago: seenMins === null ? null : Math.floor(seenMins / 60),
        },
      },
      drift: drift ? { kind: drift.kind, bot_value: drift.bot_value, pipedrive_value: drift.pipedrive_value, detected_at: drift.detected_at } : null,
      events: events.slice(0, TIMELINE_CAP).map((e) => {
        // The original string for an `other` action, so an under-count is
        // diagnosable from the page (GAP-3).
        let raw_action: string | null = null;
        if (e.action === "other" && e.raw) {
          try { const a = (JSON.parse(e.raw) as { action?: unknown }).action; raw_action = typeof a === "string" ? a : null; } catch { raw_action = null; }
        }
        const { raw, ...view } = e;
        void raw;
        return { ...view, applied: e.applied === 1, minutes_ago: minutesSince(e.occurred_at, now), raw_action };
      }),
      events_truncated: truncated,
    });
  } catch (err) {
    return unavailable(err);
  }
}

// ── GET /api/deals/drift ────────────────────────────────────────────────────

const DRIFT_KINDS = ["status", "stage", "untouched", "orphan"];

export async function handleDealsDrift(env: Env, user: SdrUser, url: URL): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    const kind = url.searchParams.get("kind");
    const lane = url.searchParams.get("lane");
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit")) || 200));
    const run = await env.DB.prepare(
      "SELECT id, started_at, finished_at, outcome, deals_scanned FROM sdr_reconcile_runs " +
        "WHERE outcome = 'done' ORDER BY id DESC LIMIT 1",
    ).first<Record<string, unknown>>();
    if (!run) return json({ ok: true, run: null, items: [], total: 0 });
    const where: string[] = [];
    const binds: unknown[] = [];
    if (kind && DRIFT_KINDS.includes(kind)) { where.push("kind = ?"); binds.push(kind); }
    if (lane) { where.push("lane = ?"); binds.push(lane.toLowerCase()); }
    // Bound to the run just read, not the subquery, so `run` and `items`
    // cannot straddle a flip that lands between the two queries.
    where.unshift("run_id = ?");
    binds.unshift(run.id);
    const w = `WHERE ${where.join(" AND ")}`;
    const items = await all<SdrDealDrift>(
      env.DB.prepare(`SELECT * FROM sdr_deal_drift ${w} ORDER BY kind, detected_at DESC, deal_id LIMIT ?`).bind(...binds, limit),
    );
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM sdr_deal_drift WHERE run_id = ?").bind(run.id).first<{ n: number }>();
    return json({ ok: true, run, items, total: total?.n ?? 0 });
  } catch (err) {
    return unavailable(err);
  }
}

// ── GET /api/deals/cycles ───────────────────────────────────────────────────

export async function handleDealsCycles(env: Env, user: SdrUser, url: URL, now: Date = new Date()): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  try {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit")) || CYCLES_CAP));
    const agent = url.searchParams.get("agent");
    const rows = await all<CycleRow>(
      env.DB.prepare(
        "SELECT id, agent, occurred_at, cycle_json, summary FROM sdr_deal_events " +
          `WHERE kind = 'cycle' ${agent ? "AND agent = ? " : ""}ORDER BY occurred_at DESC, id DESC LIMIT ?`,
      ).bind(...(agent ? [agent.toLowerCase()] : []), limit),
    );
    return json({ ok: true, cycles: rows.map((c) => cycleView(c, now)) });
  } catch (err) {
    return unavailable(err);
  }
}
