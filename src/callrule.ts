// 24h call rule (2026-10-15, Toby): a Westpeak/PelicanIQ lead who was offered
// real times (or the link) and has not booked within 24h gets a call
// task for the SDRs. Runs on the audit's */10 tick; skips on a red budget.

import type { Env } from "./types";
import { HUMAN_SDR_USER_ID, SDR_OWNER_ID } from "./types";
import { createActivity, getDealOwner, listDealActivities } from "./pipedrive";
import { quotaLevel, readQuota } from "./quota";

const MAX_PER_RUN = 20;
const BOOKED_RE = /\b(?:demo|booked|meeting|vip)\b/i;

export async function runCallRule(env: Env, now = new Date()): Promise<{ checked: number; created: number; skipped?: string }> {
  const q = await readQuota(env);
  if (q && quotaLevel(q.daily_remaining, q.daily_limit) === "red") return { checked: 0, created: 0, skipped: "quota_red" };
  const from = new Date(now.getTime() - 72 * 3600_000).toISOString();
  const to = new Date(now.getTime() - 24 * 3600_000).toISOString();
  // Latest offer per deal only; a newer offer restarts the 24h clock.
  const rows = await env.DB.prepare(
    `SELECT o.id, o.deal_id, o.sent_at, o.link_sent, o.slots_json FROM sdr_slot_offers o
     WHERE o.call_task_at IS NULL AND o.sent_at >= ? AND o.sent_at <= ?
       AND NOT EXISTS (SELECT 1 FROM sdr_slot_offers n WHERE n.deal_id = o.deal_id AND n.sent_at > o.sent_at)
     ORDER BY o.sent_at LIMIT ?`,
  ).bind(from, to, MAX_PER_RUN).all<{ id: number; deal_id: number; sent_at: string; link_sent: number; slots_json: string }>();
  let created = 0;
  const mark = (id: number, v: string, act: number | null = null) =>
    env.DB.prepare("UPDATE sdr_slot_offers SET call_task_at = ?, call_activity_id = ? WHERE id = ?").bind(v, act, id).run();
  for (const r of rows.results ?? []) {
    const booked = await env.DB.prepare("SELECT 1 FROM sdr_calendly_bookings WHERE deal_id = ? AND created_at >= ? LIMIT 1").bind(r.deal_id, r.sent_at).first();
    if (booked) { await mark(r.id, "skip:booked"); continue; }
    const owner = await getDealOwner(env, r.deal_id);
    if (!owner.ok) continue; // retry next tick
    if (owner.data.status !== "open" || owner.data.owner_id !== SDR_OWNER_ID) { await mark(r.id, `skip:${owner.data.status}`); continue; }
    const acts = await listDealActivities(env, r.deal_id);
    if (!acts.ok) continue;
    const selfBooked = acts.data.activities.some((a) => (a.add_time ?? "") >= r.sent_at && (a.type === "meeting" || BOOKED_RE.test(a.subject ?? "")) && !/^call: no booking/i.test(a.subject ?? ""));
    if (selfBooked) { await mark(r.id, "skip:self_booked"); continue; }
    const what = r.link_sent ? "the calendar link" : "real open times";
    const act = await createActivity(env, {
      subject: "Call: no booking 24h after times offered",
      type: "call",
      due_date: now.toISOString().slice(0, 10),
      user_id: HUMAN_SDR_USER_ID,
      deal_id: r.deal_id,
      note: `Outbound Deck 24h rule: Adam offered ${what} on ${r.sent_at.slice(0, 16).replace("T", " ")} UTC and the lead hasn't booked. Call them to lock a time.`,
    });
    if (act.ok) { created++; await mark(r.id, now.toISOString(), act.data); }
    console.log(`sdr_call_rule ${JSON.stringify({ deal_id: r.deal_id, created: act.ok })}`);
  }
  return { checked: rows.results?.length ?? 0, created };
}
