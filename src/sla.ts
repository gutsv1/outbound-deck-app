// Reply SLA is deliberately a pure rollup read. The note indexer owns all
// upstream work; this module computes bounded metrics without network calls.

import type { Env, SdrAcDealRollup, SdrLane, SdrUser } from "./types";
import {
  SLA_BREACH_CAP,
  SLA_BREACH_HOURS,
  SLA_CAPLOCKED_CAP,
  UNMAPPED_LANE,
} from "./types";
import { pipedriveDealUrl } from "./pipedrive";

const HOUR_MS = 3_600_000;

export interface SlaBucket {
  lane: string; label: string; inbound: number; answered: number;
  unanswered: number; p50_hours: number | null; p90_hours: number | null;
  breaching: number;
  /** breaching / answered as a percent, one decimal, CAPPED AT 100 (F28,
   *  product default): breaching also counts open deals, so the raw ratio can
   *  pass 100. null when nothing was answered. The SPA quotes this. */
  breach_percent: number | null;
}
export interface SlaBreach {
  deal_id: number; lane: string; inbound_at: string;
  first_reply_at: string | null; latency_hours: number | null;
  open_hours?: number; reply_head: string | null; pipedrive_url: string;
}
export interface SlaCapLocked {
  deal_id: number; lane: string; cap_at: string; cap_head: string | null;
  inbound_after_cap_at: string; gap_hours: number;
  reply_after_cap_at: string | null; reply_after_cap_head: string | null;
  pipedrive_url: string;
}
export interface SlaResult {
  overall: Omit<SlaBucket, "lane" | "label">; lanes: SlaBucket[]; breaches: SlaBreach[];
  cap_locked: SlaCapLocked[];
}

/** One decimal, half-up. Used for hours and for breach_percent. */
function roundHours(value: number): number { return Math.round(value * 10) / 10; }
function percentile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return roundHours(sorted[Math.ceil(q * sorted.length) - 1]);
}
function blank(lane: string, label: string): SlaBucket {
  return { lane, label, inbound: 0, answered: 0, unanswered: 0,
    p50_hours: null, p90_hours: null, breaching: 0, breach_percent: null };
}
function bucket(rows: SdrAcDealRollup[], lane: string, label: string, nowMs: number): SlaBucket {
  const out = blank(lane, label); const latencies: number[] = [];
  for (const row of rows) {
    if (!row.first_inbound_at) continue;
    const inbound = Date.parse(row.first_inbound_at);
    if (!Number.isFinite(inbound)) continue;
    out.inbound++;
    const reply = row.first_reply_at ? Date.parse(row.first_reply_at) : NaN;
    if (Number.isFinite(reply) && reply > inbound) {
      out.answered++;
      const hours = (reply - inbound) / HOUR_MS; latencies.push(hours);
      if (hours > SLA_BREACH_HOURS) out.breaching++;
    } else {
      out.unanswered++;
      if (nowMs - inbound > SLA_BREACH_HOURS * HOUR_MS) out.breaching++;
    }
  }
  out.p50_hours = percentile(latencies, 0.5);
  out.p90_hours = percentile(latencies, 0.9);
  out.breach_percent = out.answered ? Math.min(100, roundHours((out.breaching / out.answered) * 100)) : null;
  return out;
}


export function computeSla(
  rollupRows: SdrAcDealRollup[],
  lanes: Pick<SdrLane, "key" | "label">[],
  now: Date,
  days: 7 | 14,
): SlaResult {
  const from = now.getTime() - days * 86_400_000;
  const rows = rollupRows.filter((row) => {
    if (!row.first_inbound_at) return false;
    const time = Date.parse(row.first_inbound_at);
    return Number.isFinite(time) && time >= from && time <= now.getTime();
  });
  const active = lanes.filter((lane) => lane.key !== UNMAPPED_LANE);
  // A lane key that is not an ACTIVE lane (deactivated after attribution, a
  // free-text campaign rule) reads as unmapped everywhere, so the lane table
  // always sums to the overall tiles (F29).
  const activeKeys = new Set(active.map((lane) => lane.key));
  const laneOf = (row: SdrAcDealRollup) => (row.lane && activeKeys.has(row.lane) ? row.lane : UNMAPPED_LANE);
  const laneRows = new Map<string, SdrAcDealRollup[]>();
  for (const row of rows) {
    const lane = laneOf(row);
    const group = laneRows.get(lane) ?? [];
    group.push(row); laneRows.set(lane, group);
  }
  const resultLanes = [
    ...active.map((lane) => bucket(laneRows.get(lane.key) ?? [], lane.key, lane.label, now.getTime())),
    bucket(laneRows.get(UNMAPPED_LANE) ?? [], UNMAPPED_LANE, "Unmapped", now.getTime()),
  ];
  const { lane: _lane, label: _label, ...overall } = bucket(rows, "overall", "Overall", now.getTime());
  const breaches: SlaBreach[] = [];
  for (const row of rows) {
    const inbound = Date.parse(row.first_inbound_at!);
    const reply = row.first_reply_at ? Date.parse(row.first_reply_at) : NaN;
    const lane = laneOf(row);
    if (Number.isFinite(reply) && reply > inbound) {
      const latency = (reply - inbound) / HOUR_MS;
      if (latency > SLA_BREACH_HOURS) breaches.push({
        deal_id: row.deal_id, lane, inbound_at: row.first_inbound_at!,
        first_reply_at: row.first_reply_at, latency_hours: roundHours(latency),
        reply_head: row.first_reply_head, pipedrive_url: pipedriveDealUrl(row.deal_id),
      });
    } else if (now.getTime() - inbound > SLA_BREACH_HOURS * HOUR_MS) {
      breaches.push({
        deal_id: row.deal_id, lane, inbound_at: row.first_inbound_at!,
        first_reply_at: null, latency_hours: null,
        open_hours: roundHours((now.getTime() - inbound) / HOUR_MS),
        reply_head: null, pipedrive_url: pipedriveDealUrl(row.deal_id),
      });
    }
  }
  breaches.sort((a, b) => {
    const aOpen = a.first_reply_at === null ? 1 : 0;
    const bOpen = b.first_reply_at === null ? 1 : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    if (aOpen) return (b.open_hours ?? 0) - (a.open_hours ?? 0);
    return (b.latency_hours ?? 0) - (a.latency_hours ?? 0);
  });
  const cap_locked = rows.filter((row) => row.cap_at && row.inbound_after_cap_at)
    .map((row): SlaCapLocked => ({
      deal_id: row.deal_id, lane: laneOf(row),
      cap_at: row.cap_at!, cap_head: row.cap_head,
      inbound_after_cap_at: row.inbound_after_cap_at!,
      gap_hours: roundHours((Date.parse(row.inbound_after_cap_at!) - Date.parse(row.cap_at!)) / HOUR_MS),
      reply_after_cap_at: row.reply_after_cap_at,
      reply_after_cap_head: row.reply_after_cap_head,
      pipedrive_url: pipedriveDealUrl(row.deal_id),
    }))
    .sort((a, b) => Date.parse(b.inbound_after_cap_at) - Date.parse(a.inbound_after_cap_at))
    .slice(0, SLA_CAPLOCKED_CAP);
  return { overall, lanes: resultLanes, breaches: breaches.slice(0, SLA_BREACH_CAP), cap_locked };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function forbidden(): Response { return json({ ok: false, error: "admin_required" }, 403); }

export async function handleSla(
  env: Env, user: SdrUser, url: URL, now: Date = new Date(),
): Promise<Response> {
  if (user.role !== "admin") return forbidden();
  const rawDays = url.searchParams.get("days");
  if (rawDays !== "7" && rawDays !== "14") return json({ ok: false, error: "bad_days" }, 400);
  const days = Number(rawDays) as 7 | 14;
  const from = new Date(now.getTime() - days * 86_400_000).toISOString();
  try {
    const rollups = await env.DB.prepare(
      "SELECT * FROM sdr_ac_deal_rollup WHERE first_inbound_at >= ? AND first_inbound_at <= ?",
    ).bind(from, now.toISOString()).all<SdrAcDealRollup>();
    const laneRows = await env.DB.prepare(
      "SELECT key, label FROM sdr_lanes WHERE active = 1 ORDER BY sort_order",
    ).all<Pick<SdrLane, "key" | "label">>();
    const cursors = await env.DB.prepare(
      "SELECT * FROM sdr_ac_note_cursor WHERE name IN ('ac_notes', 'ac_backfill')",
    ).all<{ name: string; status: string; seed_day: string | null; last_add_time: string | null; last_run_at: string | null }>();
    const rows = (rollups.results ?? []) as SdrAcDealRollup[];
    const computed = computeSla(rows, (laneRows.results ?? []) as Pick<SdrLane, "key" | "label">[], now, days);
    const byName = new Map((cursors.results ?? []).map((cursor) => [cursor.name, cursor]));
    const live = byName.get("ac_notes");
    const backfill = byName.get("ac_backfill");
    // Neither depends on there being rows (F30): a caught-up index over a
    // quiet window is complete and says how far it has read; only a cursor
    // that never ran answers null / false.
    const indexed_to = live?.last_add_time ?? null;
    const complete = live?.status === "caught_up" &&
      (backfill?.status === "done" || (!!live.seed_day && from.slice(0, 10) >= live.seed_day));
    // F122: "the cron has not run yet" is true only with no live cursor. A
    // cursor that ran but has no note dated today still has a last run.
    const cursor_exists = live !== undefined;
    const last_run_at = live?.last_run_at ?? null;
    return json({
      ok: true, days, breach_hours: SLA_BREACH_HOURS, indexed_to, complete, cursor_exists, last_run_at,
      window: { from, to: now.toISOString() },
      ...computed,
    });
  } catch (err) {
    console.warn("sdr_sla_read_failed", String(err).slice(0, 200));
    return json({ ok: false, error: "sla_unavailable" }, 503);
  }
}
