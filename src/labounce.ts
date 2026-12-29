// Lead Automation 24h bounce read (2026-12-04, run a629f256).
//
// WHY this file exists: the stored 24h bounce figure (lg_la_bounce_24h) is
// read by the minute rule check (laeval) AND by the enable route (larules).
// A rule auto-disabled for bounce is no longer an enabled rule, so before
// this file its figure was never re-read and enable answered
// cause_still_present forever. Both callers now share one read.
//
// Rules:
//  - ONE campaignAnalytics GET per workspace (start_date yesterday UTC,
//    end_date today UTC), budget claimed first (claimCalls). Upserted into
//    lg_la_bounce_24h with checked_at = now.
//  - A campaign missing from the answer is "failed" (unknown), never zero.
//  - Never throws: { ok: false, why } on any error.

import { campaignAnalytics, instantlyReadKey } from "./instantly";
import { errText } from "./lastate";
import { claimCalls } from "./obcampaigns";
import type { Env } from "./types";

export interface BounceFigure { id: string; sent: number; bounced: number }
export type BounceRead = { ok: true; got: BounceFigure[]; missing: string[] } | { ok: false; why: string };

const UPSERT_SQL = `INSERT INTO lg_la_bounce_24h (campaign_id, sent_24h, bounced_24h, checked_at)
  SELECT json_extract(value, '$.id'), json_extract(value, '$.sent'), json_extract(value, '$.bounced'), ?2
  FROM json_each(?1) WHERE 1
  ON CONFLICT (campaign_id) DO UPDATE SET sent_24h = excluded.sent_24h, bounced_24h = excluded.bounced_24h,
  checked_at = excluded.checked_at`;

/** Reads and stores the 24h figure of `ids` (one workspace, one GET). */
export async function readBounce24h(env: Env, ws: string, ids: readonly string[], now: Date): Promise<BounceRead> {
  try {
    const key = instantlyReadKey(env, ws);
    if (!key) return { ok: false, why: "no_key" };
    if (!(await claimCalls(env, ws, now, 1))) return { ok: false, why: "budget" };
    const at = now.toISOString();
    const range = { from: new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10), to: at.slice(0, 10) };
    const st = await campaignAnalytics(env, key, [...ids], undefined, range);
    if (!st.ok) return { ok: false, why: st.error };
    const got = st.data.filter((c) => ids.includes(c.id)).map((c) => ({ id: c.id, sent: c.sent, bounced: c.bounced }));
    if (got.length) await env.DB.prepare(UPSERT_SQL).bind(JSON.stringify(got), at).run();
    return { ok: true, got, missing: ids.filter((id) => !got.some((g) => g.id === id)) };
  } catch (err) {
    return { ok: false, why: errText(err) };
  }
}
