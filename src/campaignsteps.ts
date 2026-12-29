// Campaign steps report (2026-12-04, Jasper): emails sent and replies per
// campaign and per sequence step, next to the number of steps each campaign
// is configured with and the leads it has left.
//
// Rules:
// - Campaigns come from sdr_cold_campaigns (the hourly Cold Emailing sync):
//   the "NEW · .." / "LEGACY · .." campaigns of the Westpeak and PelicanIQ
//   workspaces. SalesCanyon is not reported, by design (OB_WORKSPACES).
// - Instantly is READ-ONLY (GET campaign, GET analytics/steps). Every call is
//   claimed in the shared per-workspace daily budget (claimCalls).
// - Only campaigns that can send (STEPS_LIVE_STATUS) are read.
// - The answer is cached in sdr_settings for STEPS_CACHE_MIN minutes per
//   window; a failed refresh serves the previous answer marked stale.
// - Admin only. Days are UTC, like Instantly's.

import { addDays } from "./aecore";
import { campaignStepAnalytics, campaignSteps, instantlyReadKey } from "./instantly";
import { claimCalls, OB_WORKSPACES } from "./obcampaigns";
import { json } from "./obshared";
import type { Env, SdrUser } from "./types";

const LOG = "sdr_campaign_steps";
export const STEPS_DAYS = [1, 7, 14, 30];
export const STEPS_CACHE_MIN = 30;
/** Active, subsequences, accounts unhealthy, bounce protect. */
export const STEPS_LIVE_STATUS = [1, 4, -1, -2];
const CONCURRENCY = 6;

export interface StepCell { step: number; sent: number; replies: number }
export interface CampIn { campaign_id: string; workspace: string; name: string; family: string; brand: string; kind: string;
  status: number | null; leads_left: number | null; leads_left_capped: number }
export interface LiveIn { configured: number | null; delays: (number | null)[]; steps: StepCell[]; error: string | null }
export interface StepsRow extends Omit<CampIn, "leads_left_capped"> { leads_left_capped: boolean; steps_configured: number | null;
  delays: (number | null)[]; steps: StepCell[]; sent: number; replies: number; error: string | null }

/** Steps 1..n, zero-filled. */
function fill(cells: StepCell[], n: number): StepCell[] {
  const by = new Map(cells.map((c) => [c.step, c]));
  return Array.from({ length: n }, (_, i) => by.get(i + 1) ?? { step: i + 1, sent: 0, replies: 0 });
}

/** Rows plus per-brand and overall step totals. Pure. */
export function buildSteps(camps: CampIn[], live: Map<string, LiveIn>) {
  const rows: StepsRow[] = camps.map((c) => {
    const l = live.get(c.campaign_id) ?? { configured: null, delays: [], steps: [], error: "not_read" };
    return { ...c, leads_left_capped: c.leads_left_capped === 1, steps_configured: l.configured, delays: l.delays, steps: l.steps,
      sent: l.steps.reduce((n, s) => n + s.sent, 0), replies: l.steps.reduce((n, s) => n + s.replies, 0), error: l.error };
  });
  const max = Math.max(1, ...rows.map((r) => Math.max(r.steps_configured ?? 0, ...r.steps.map((s) => s.step))));
  for (const r of rows) r.steps = fill(r.steps, max);
  const total = (pick: StepsRow[]) => {
    const steps = fill([], max);
    for (const r of pick) for (const s of r.steps) { steps[s.step - 1].sent += s.sent; steps[s.step - 1].replies += s.replies; }
    return { campaigns: pick.length, steps, sent: steps.reduce((n, s) => n + s.sent, 0), replies: steps.reduce((n, s) => n + s.replies, 0),
      leads_left: pick.reduce((n, r) => n + (r.leads_left ?? 0), 0), leads_left_capped: pick.some((r) => r.leads_left_capped) };
  };
  const brands = [...new Set(rows.map((r) => r.brand))].sort();
  return { max_step: max, rows, totals: { all: total(rows), by_brand: brands.map((b) => ({ brand: b, ...total(rows.filter((r) => r.brand === b)) })) } };
}

async function readOne(env: Env, c: CampIn, from: string, to: string, now: Date): Promise<LiveIn> {
  const key = instantlyReadKey(env, c.workspace);
  if (!key) return { configured: null, delays: [], steps: [], error: "no_key" };
  if (!(await claimCalls(env, c.workspace, now, 2))) return { configured: null, delays: [], steps: [], error: "budget" };
  const [cfg, st] = await Promise.all([campaignSteps(env, key, c.campaign_id), campaignStepAnalytics(env, key, c.campaign_id, from, to)]);
  return { configured: cfg.ok ? cfg.data.length : null, delays: cfg.ok ? cfg.data.map((s) => s.delay) : [], steps: st.ok ? st.data : [],
    error: !st.ok ? `steps_${st.error}` : !cfg.ok ? `config_${cfg.error}` : null };
}

/** GET /api/reports/campaign-steps?days=1|7|14|30 (default 7, ending today UTC). */
export async function handleCampaignSteps(env: Env, user: SdrUser, url: URL, now = new Date()): Promise<Response> {
  if (user.role !== "admin") return json({ ok: false, error: "admin_required" }, 403);
  try {
    const dq = Number(url.searchParams.get("days"));
    const days = STEPS_DAYS.includes(dq) ? dq : 7;
    const to = now.toISOString().slice(0, 10), from = addDays(to, -(days - 1));
    const cacheKey = `campaign_steps.cache.${days}`;
    const hit = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(cacheKey).first<{ value: string }>();
    let prev: Record<string, unknown> | null = null;
    try { prev = hit ? (JSON.parse(hit.value) as Record<string, unknown>) : null; } catch { prev = null; }
    const age = prev && typeof prev.generated_at === "string" ? now.getTime() - Date.parse(prev.generated_at) : Infinity;
    if (prev && prev.to === to && age < STEPS_CACHE_MIN * 60_000) return json({ ...prev, cached: true });

    const marks = OB_WORKSPACES.map(() => "?").join(", ");
    const camps = ((await env.DB.prepare(
      `SELECT campaign_id, workspace, name, family, brand, kind, status, leads_left, leads_left_capped FROM sdr_cold_campaigns
       WHERE workspace IN (${marks}) ORDER BY brand, family, kind`,
    ).bind(...OB_WORKSPACES).all<CampIn>()).results ?? []).filter((c) => STEPS_LIVE_STATUS.includes(c.status ?? 0));
    const live = new Map<string, LiveIn>();
    for (let i = 0; i < camps.length; i += CONCURRENCY) {
      const part = camps.slice(i, i + CONCURRENCY);
      const got = await Promise.all(part.map((c) => readOne(env, c, from, to, now)));
      part.forEach((c, j) => live.set(c.campaign_id, got[j]));
    }
    const errors = [...live.values()].filter((l) => l.error).length;
    // Nothing could be read: keep serving the last good answer, marked stale.
    if (camps.length > 0 && errors === camps.length && prev) return json({ ...prev, cached: true, stale: true });
    const at = now.toISOString();
    const body = { ok: true, generated_at: at, days, from, to, errors, ...buildSteps(camps, live) };
    if (errors < camps.length || camps.length === 0) {
      await env.DB.prepare(
        "INSERT INTO sdr_settings (key, value, updated_by, updated_at) VALUES (?, ?, NULL, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(cacheKey, JSON.stringify(body), at).run();
    }
    return json({ ...body, cached: false });
  } catch (err) {
    console.warn(`${LOG} failed`, String(err).slice(0, 200));
    return json({ ok: false, error: "reports_unavailable" }, 503);
  }
}
