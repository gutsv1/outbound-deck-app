// Brand guard (2026-11-16, Abe/Kit escalation). Inlume replies (Westpeak
// workspace, Inlume mailboxes) were answered with SalesCanyon demo slots and
// booked on the SalesCanyon calendar after a lane opened a duplicate deal in
// the SalesCanyon pipeline (63) next to the listener's Inlume deal (37).
//
// Rules (server-side, both refuse with a FINAL instruction):
//  - send-reply: a thread outside the SalesCanyon workspaces may not name
//    SalesCanyon / link its Calendly, and may not be sent against a deal in a
//    SalesCanyon pipeline (63/66).
//  - book-demo: the SalesCanyon Calendly org (salescanyon-ai) may only be
//    booked for a deal in a SalesCanyon pipeline whose conversation (our own
//    send log) runs in a SalesCanyon workspace.
// Pipeline lookups fail OPEN with a warning, like the customer guard.

import type { Env } from "./types";
import { getDealLite } from "./pipedrive";

export const SC_WORKSPACES: ReadonlySet<string> = new Set(["salescanyon", "salescanyon_ws2"]);
export const SC_PIPELINES: ReadonlySet<number> = new Set([63, 66]);
export const SC_CALENDLY_ORGS: ReadonlySet<string> = new Set(["salescanyon-ai"]);
export const SC_MARKER_RE = /sales\s*canyon|salescanyon\.example|calendly\.com\/salescanyon-ai/i;

export interface BrandRefusal { action: "wrong_brand"; reason: string; instruction: string }
export type BrandResult = { refuse: BrandRefusal | null; warning: string | null };

const NEVER = "This is final: do not resend it another way, do not create or move deals to get around it.";

async function dealPipeline(env: Env, dealId: number): Promise<{ pipeline: number | null; warning: string | null }> {
  try {
    const d = await getDealLite(env, dealId);
    if (!d.ok) return { pipeline: null, warning: "brand_pipeline_lookup_failed" };
    return { pipeline: d.data.pipeline_id, warning: null };
  } catch {
    return { pipeline: null, warning: "brand_pipeline_lookup_failed" };
  }
}

/** sdr_settings key: JSON array of deal ids exempt from the brand guard
 *  (legacy SalesCanyon deals whose threads live in the Westpeak workspace,
 *  approved by Abe/Pedro 2026-11-16). */
export const BRAND_ALLOW_KEY = "brand_guard.allow_deals";

export async function brandAllowed(env: Env, dealId: number | null): Promise<boolean> {
  if (dealId === null) return false;
  try {
    const row = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(BRAND_ALLOW_KEY).first<{ value: string }>();
    const ids: unknown = row ? JSON.parse(row.value) : [];
    return Array.isArray(ids) && ids.map(Number).includes(dealId);
  } catch {
    return false;
  }
}

export async function checkSendBrand(env: Env, a: { workspace: string; dealId: number | null; body: string }): Promise<BrandResult> {
  if (SC_WORKSPACES.has(a.workspace)) return { refuse: null, warning: null };
  if (await brandAllowed(env, a.dealId)) return { refuse: null, warning: "brand_allowlisted" };
  if (SC_MARKER_RE.test(a.body)) {
    return { refuse: { action: "wrong_brand", reason: "salescanyon_offer_outside_salescanyon_workspace",
      instruction: `This thread is in the ${a.workspace} workspace, not SalesCanyon. Never offer SalesCanyon, its demo slots or its booking link here; answer for the brand of the mailbox you are replying from. ${NEVER}` }, warning: null };
  }
  if (a.dealId === null) return { refuse: null, warning: null };
  const p = await dealPipeline(env, a.dealId);
  if (p.pipeline !== null && SC_PIPELINES.has(p.pipeline)) {
    return { refuse: { action: "wrong_brand", reason: "salescanyon_deal_outside_salescanyon_workspace",
      instruction: `Deal ${a.dealId} is in the SalesCanyon pipeline (${p.pipeline}) but this thread is in the ${a.workspace} workspace. Use the lead's deal in the brand's own pipeline (Inlume 37, Westpeak 12, PelicanIQ 59); never work this thread from a SalesCanyon deal. If that deal does not exist yet, do not create it -- skip the lead for now; the reply listener / orphan check creates it. ${NEVER}` }, warning: null };
  }
  return { refuse: null, warning: p.warning };
}

export async function checkBookBrand(env: Env, a: { org: string; dealId: number }): Promise<BrandResult> {
  if (!SC_CALENDLY_ORGS.has(a.org)) return { refuse: null, warning: null };
  if (await brandAllowed(env, a.dealId)) return { refuse: null, warning: "brand_allowlisted" };
  const last = await env.DB.prepare(
    "SELECT workspace FROM sdr_sent_replies WHERE deal_id = ? ORDER BY id DESC LIMIT 1",
  ).bind(a.dealId).first<{ workspace: string }>().catch(() => null);
  if (last && !SC_WORKSPACES.has(last.workspace)) {
    return { refuse: { action: "wrong_brand", reason: "salescanyon_booking_for_non_salescanyon_thread",
      instruction: `Deal ${a.dealId}'s conversation runs in the ${last.workspace} workspace. Never book the SalesCanyon calendar for it; book the brand's own demo page. ${NEVER}` }, warning: null };
  }
  const p = await dealPipeline(env, a.dealId);
  if (p.pipeline !== null && !SC_PIPELINES.has(p.pipeline)) {
    return { refuse: { action: "wrong_brand", reason: "salescanyon_booking_for_non_salescanyon_deal",
      instruction: `Deal ${a.dealId} is in pipeline ${p.pipeline}, not SalesCanyon. Never book the SalesCanyon calendar for it. ${NEVER}` }, warning: null };
  }
  return { refuse: null, warning: p.warning };
}
