// SalesCanyon outbound self-signup policy (2026-11-24, Abe via Pedro).
//
// Invariant: SalesCanyon OUTBOUND (Saleout, Pipedrive pipeline 63) no longer
// books demos or calls. Every reply sends the lead to sign up themselves:
// the Shopify App Store listing for Shopify stores, https://salescanyon.example
// for everyone else. No Calendly link, no meeting time, no "Call to Book" /
// availability task for these leads.
//
// This module is the ONE definition of "SalesCanyon outbound", shared by the
// reply guard (replyguard.ts) and the intent audit (audit.ts) so the two can
// never disagree. Pure, no I/O.
//
// Rules:
// - A known pipeline always wins; the workspace (guard) or the lane (audit)
//   only decides when the pipeline is unknown.
// - Pipeline 66 (Salein, inbound) is NOT SalesCanyon outbound (decision D1):
//   do not reuse brandguard's SC_PIPELINES, which is {63, 66}.
// - Not exported from src/index.ts (named exports of the main module break
//   wrangler, see JETHATCH.md pitfalls).

import { SC_WORKSPACES } from "./brandguard";

/** Saleout. 66 is Salein (inbound), excluded by D1. */
export const SC_OUTBOUND_PIPELINE = 63;
/** sdr_lanes.key for pipeline 63. */
export const SC_OUTBOUND_LANE = "saleout";
/** Self-signup destination for everyone who is not a Shopify store. */
export const SC_SIGNUP_URL = "https://salescanyon.example";
/** Self-signup destination for Shopify stores (Addendum A). The guard does
 *  not decide which link a lead gets; the lane does. */
export const SC_SHOPIFY_LISTING = "https://apps.shopify.com/salescanyon-ai-sales-agent";
/** Reply-guard action for an SC outbound draft that still books. */
export const SC_SELF_SIGNUP_ACTION = "sc_self_signup";

/** Guard: a known pipeline always wins; the workspace only decides when the
 *  pipeline is unknown (no deal, or Pipedrive down with no cache). */
export function isScOutbound(pipelineId: number | null, workspace: unknown): boolean {
  if (pipelineId !== null) return pipelineId === SC_OUTBOUND_PIPELINE;
  return typeof workspace === "string" && SC_WORKSPACES.has(workspace.trim().toLowerCase());
}

/** Audit: same rule with the lane in place of the workspace. */
export function isScOutboundDeal(pipelineId: number | null, lane: string | null): boolean {
  if (pipelineId !== null) return pipelineId === SC_OUTBOUND_PIPELINE;
  return lane === SC_OUTBOUND_LANE;
}
