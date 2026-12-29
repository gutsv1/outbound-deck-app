// Last-seen pipeline per deal, so a Pipedrive outage doesn't drop the
// pipeline-scoped guard rules (link flow, autobook, AC-SEQ). See 0024.

import type { Env } from "./types";

export async function rememberPipeline(env: Env, dealId: number, pipelineId: number | null): Promise<void> {
  if (pipelineId === null) return;
  await env.DB.prepare(
    "INSERT INTO sdr_deal_pipeline_cache (deal_id, pipeline_id, seen_at) VALUES (?, ?, ?) " +
    "ON CONFLICT(deal_id) DO UPDATE SET pipeline_id = excluded.pipeline_id, seen_at = excluded.seen_at",
  ).bind(dealId, pipelineId, new Date().toISOString()).run().catch(() => undefined);
}

export async function cachedPipeline(env: Env, dealId: number): Promise<number | null> {
  const row = await env.DB.prepare("SELECT pipeline_id FROM sdr_deal_pipeline_cache WHERE deal_id = ?")
    .bind(dealId).first<{ pipeline_id: number }>().catch(() => null);
  return row ? row.pipeline_id : null;
}
