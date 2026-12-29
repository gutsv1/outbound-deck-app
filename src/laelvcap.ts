// Lead Automation: per-rule daily ceiling on EmailListVerify sends
// (2026-12-04, TASK-004-026, code review P2 M1).
//
// WHY this file exists: ELV bills per address. A rule whose runs keep
// loading nothing (every lead already in the workspace) would otherwise buy
// a list every cooldown, all day. A rule may send at most
// daily_cap x LA_ELV_CEILING_X addresses per Pacific day (laDayKey);
// sdr_settings LA_ELV_CEILING_KEY overrides the multiplier.
//
// Rules:
//  - lg_la_elv_sends (migration 0071) holds the count. The upload adds the
//    list size in the SAME batch as its "uploading" marker (lease-guarded),
//    so an upload is never made without being counted. It is given back
//    only when ELV proved no list was made (429 / 503 / 408).
//  - Checked by the rule evaluation (no queue), Run now (409), preflight
//    (skipped elv_ceiling_reached) and the upload (trimmed to the room left,
//    skipped when none is left).

import { laDayKey } from "./lacore";
import { LA_ELV_CEILING_KEY, LA_ELV_CEILING_X, type Env } from "./types";

/** Lease guard: ?1 = run id, ?2 = lease token. */
const LEASED = "EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?2 AND status = 'running')";

/** ?3 rule, ?4 day, ?5 delta (negative gives back), ?6 now. Never below 0. */
export const ELV_SPEND_SQL = `INSERT INTO lg_la_elv_sends (rule_id, day, sent, updated_at)
  SELECT ?3, ?4, MAX(0, ?5), ?6 WHERE ${LEASED}
  ON CONFLICT (rule_id, day) DO UPDATE SET sent = MAX(0, sent + ?5), updated_at = excluded.updated_at`;

/** The day's ceiling for a rule: floor(daily_cap x multiplier). A missing,
 *  non-numeric or non-positive setting uses LA_ELV_CEILING_X. */
export function elvCeiling(dailyCap: number, raw: string | null | undefined): number {
  const x = Number(raw);
  const mult = raw != null && String(raw).trim() !== "" && Number.isFinite(x) && x > 0 ? x : LA_ELV_CEILING_X;
  return Math.floor(Math.max(0, dailyCap) * mult);
}

export interface ElvRoom { day: string; sent: number; ceiling: number; room: number }

/** Addresses the rule sent to ELV today, its ceiling and what is left. */
export async function elvRoom(env: Env, ruleId: number, dailyCap: number, now: Date): Promise<ElvRoom> {
  const day = laDayKey(now);
  const [s, c] = await env.DB.batch<{ v: string | number }>([
    env.DB.prepare("SELECT value AS v FROM sdr_settings WHERE key = ?").bind(LA_ELV_CEILING_KEY),
    env.DB.prepare("SELECT sent AS v FROM lg_la_elv_sends WHERE rule_id = ? AND day = ?").bind(ruleId, day),
  ]);
  const raw = s.results?.[0]?.v;
  const ceiling = elvCeiling(dailyCap, raw == null ? null : String(raw));
  const sent = Number(c.results?.[0]?.v ?? 0) || 0;
  return { day, sent, ceiling, room: Math.max(0, ceiling - sent) };
}

/** rule id -> true when today's ELV sends reached the ceiling (evaluation). */
export async function elvCeilingHit(env: Env, rules: readonly { id: number; daily_cap: number }[], now: Date): Promise<Set<number>> {
  const out = new Set<number>();
  if (!rules.length) return out;
  const day = laDayKey(now);
  const [s, c] = await env.DB.batch<{ k: number | string; v: string | number }>([
    env.DB.prepare("SELECT key AS k, value AS v FROM sdr_settings WHERE key = ?").bind(LA_ELV_CEILING_KEY),
    env.DB.prepare(`SELECT rule_id AS k, sent AS v FROM lg_la_elv_sends WHERE day = ?
      AND rule_id IN (SELECT value FROM json_each(?))`).bind(day, JSON.stringify(rules.map((r) => r.id))),
  ]);
  const raw = s.results?.[0]?.v;
  const sent = new Map((c.results ?? []).map((r) => [Number(r.k), Number(r.v) || 0]));
  for (const r of rules) {
    if ((sent.get(r.id) ?? 0) >= elvCeiling(r.daily_cap, raw == null ? null : String(raw))) out.add(r.id);
  }
  return out;
}
