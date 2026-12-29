// Early "Demo Held" (Rue, 2026-10-09, deal 801661): Adam moved a deal to
// Demo Held the moment the lead BOOKED (demo 5 days out). On the audit's
// */10 tick, deals that entered a Demo Held stage recently, moved there by
// Adam Stone, with a demo activity still in the future, go back to the
// pipeline's booked stage. Skips on a red Pipedrive budget.
// 2026-10-14 (Rue, deal 801739): Adam also moved a deal to Demo Held because
// the lead WROTE "I had a good meeting with Bob" (the lead had not shown).
// Adam never sees a demo happen, so ANY recent move into Demo Held by Adam is
// reverted, demo activity or not. Only humans (the AE) mark a demo held.
// 2026-11-10 (Cameron, deal 800101): the Pipedrive consolidation moved open
// deals from satellite pipelines into the company pipeline's Demo Held stage
// under the Adam Stone token, and this sweep reverted 109 of them to booked.
// A cross-pipeline move is a migration, not Adam claiming a demo happened, so
// it is left alone; and a deal this sweep already reverted once is not
// reverted again (moving it back to Demo Held after a revert is deliberate).

import type { Env } from "./types";
import { SDR_OWNER_ID } from "./types";
import { lastStageEntry, listStageDeals, stagePipeline, updateDealStage } from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";

/** Demo Held stage -> booked stage, per pipeline (12, 37, 59, 63, 66, 45). */
export const EARLY_HELD_MAP: Record<number, number> = { 79: 54, 185: 184, 373: 372, 404: 401, 444: 441, 254: 253 };
/** Demo Held stage -> its pipeline. */
export const HELD_PIPELINE: Record<number, number> = { 79: 12, 185: 37, 373: 59, 404: 63, 444: 66, 254: 45 };
const RECENT_MS = 30 * 60_000;

export function isFutureDemo(a: { subject: string | null; type: string | null; done?: boolean | null; due_date: string | null; due_time?: string | null }, now: Date): boolean {
  if (a.done) return false;
  if (!(a.type === "meeting" || a.type === "vip_demo" || /demo/i.test(a.subject ?? ""))) return false;
  if (!a.due_date) return false;
  const t = Date.parse(`${a.due_date}T${a.due_time && /^\d\d:\d\d/.test(a.due_time) ? a.due_time.slice(0, 5) : "23:59"}:00Z`);
  return !Number.isNaN(t) && t > now.getTime();
}

export async function runEarlyHeldFix(env: Env, now = new Date()): Promise<{ checked: number; moved: number; skipped?: string }> {
  const q = await readQuota(env);
  if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") return { checked: 0, moved: 0, skipped: "quota_red" };
  let checked = 0, moved = 0;
  for (const [heldStr, booked] of Object.entries(EARLY_HELD_MAP)) {
    const held = Number(heldStr);
    const deals = await listStageDeals(env, held);
    if (!deals.ok) continue;
    for (const d of deals.data) {
      const upd = d.update_time ? Date.parse(d.update_time.replace(" ", "T") + "Z") : NaN;
      if (Number.isNaN(upd) || now.getTime() - upd > RECENT_MS) continue;
      checked++;
      const entry = await lastStageEntry(env, d.id, held, booked, SDR_OWNER_ID);
      if (!entry.ok || !entry.data || entry.data.user_id !== SDR_OWNER_ID) continue;
      if (entry.data.reverted_before) { console.log(`sdr_early_held ${JSON.stringify({ deal_id: d.id, skip: "reverted_before" })}`); continue; }
      if (entry.data.old_stage !== null) {
        const from = await stagePipeline(env, entry.data.old_stage);
        if (!from.ok || from.data !== HELD_PIPELINE[held]) { console.log(`sdr_early_held ${JSON.stringify({ deal_id: d.id, skip: "cross_pipeline", from_stage: entry.data.old_stage })}`); continue; }
      }
      const r = await updateDealStage(env, d.id, booked);
      console.log(`sdr_early_held ${JSON.stringify({ deal_id: d.id, from: held, to: booked, moved: r.ok })}`);
      if (r.ok) moved++;
    }
  }
  return { checked, moved };
}
