// Lead Automation engine: loading stage + lead-history prune (2026-12-04,
// run a629f256, Phase 2 task 21).
//
// WHY this file exists: the run's verified leads go to the campaign through
// the one Instantly write the feature may make (addLeads, POST leads/add).
// A load spans ticks and crashes, so every lead carries its own state
// (verified -> queued -> uploaded | skipped_existing | load_failed) and the
// run counters are always re-derived from those rows, never incremented.
//
// Rules:
//  - stageGate() first (GAP-5): engine off -> skipped engine_off; rule
//    disabled -> skipped rule_disabled. Chunks already sent stay counted.
//    Exception: the campaign itself is auto-paused by Instantly (-1/-2/-99)
//    -> the rule is auto-disabled and the run ends with campaign_auto_paused
//    (failed, or partial once something was loaded).
//  - Queue once: the first loading tick moves at most min(goal, today's cap
//    left) verified leads to queued (lowest id first) and drops the ELV
//    address list from cursor_json. Extra verified leads stay 'verified'.
//  - Chunk = the lowest LA_LOAD_CHUNK queued ids; idempotency key
//    la-<run>-<first lead id>. A chunk that was sent but not settled (crash,
//    timeout) is the SAME rows and key next tick, so Instantly replays its
//    stored answer and nothing is created twice. Uploaded rows are never
//    selected again.
//  - A chunk answer is recorded guarded by the rows (state = 'queued') and
//    the run being open, not by the lease: what Instantly created is always
//    written down. Its breakdown is a `stage` event keyed by the idempotency
//    key (written once), and load_json sums those events.
//  - Errors: 401/403 -> instantly_scope_missing (stop now); 429/5xx/network
//    -> retry the same chunk on the ladder; the LA_STAGE_MAX_ATTEMPTS-th
//    try, or a terminal 4xx, marks that chunk load_failed and the load goes
//    on. End: no failed chunk -> done; some -> partial (something loaded)
//    or failed (nothing loaded), with the first failure's code. Nothing
//    loaded and nothing failed -> partial no_new_leads (TASK-004-026 M1).
//  - Each chunk is re-checked against the block list and the workspace's
//    loads just before it is sent (laloadguard.ts, M3). leads/add gets
//    LA_LOAD_TIMEOUT_MS (m3).
//  - Stopping early returns the unsent queued leads to 'verified'.

import { addLeads, instantlyKey, type AddLeadsResult } from "./instantly";
import { laLeadBody, numText, runGoal } from "./lacore";
import { stageGate } from "./lafilter";
import { autoPausedText } from "./lapreflight";
import { loadedToday } from "./larules";
import { autoDisableRule, errText, eventStmt, finishRun, retryRun, type EngineRun, type Lease } from "./lastate";
import { guardChunk } from "./laloadguard";
import { LEASED } from "./laverifyelv";
import {
  LA_AUTO_PAUSED_STATUSES, LA_CANDIDATE_RETENTION_DAYS, LA_LOAD_CHUNK, LA_LOAD_CHUNKS_PER_TICK, LA_PRUNE_BATCH,
  LA_LOAD_TIMEOUT_MS, LA_RUN_MAX_LEADS, LA_STAGE_MAX_ATTEMPTS, type Env,
} from "./types";

const LOG = "sdr_lead_automation";

export type LoadingOutcome = "waiting" | "retry" | "done" | "partial" | "failed" | "skipped" | "lost";

/** Instantly's per-call skip counters kept in load_json (addLeads detail). */
export const LA_LOAD_BREAKDOWN = ["skipped_count", "duplicated_leads", "in_blocklist", "invalid_email_count", "duplicate_email_count"] as const;

const COUNT = (state: string) => `(SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = '${state}')`;
const SUMS = LA_LOAD_BREAKDOWN.map((k) => `'${k}', COALESCE(SUM(json_extract(detail_json, '$.${k}')), 0)`).join(", ");
/** Re-derives the run's load counters from the lead rows and the chunk
 *  events (idempotent: safe after any crash or replay). ?1 run, ?2 now. */
const COUNTERS_SQL = `UPDATE lg_la_runs SET loaded = ${COUNT("uploaded")}, skipped_existing = ${COUNT("skipped_existing")},
  load_failed = ${COUNT("load_failed")}, load_json = (SELECT json_object(${SUMS}, 'load_failed', ${COUNT("load_failed")})
  FROM lg_la_run_events WHERE run_id = ?1 AND kind = 'stage' AND json_extract(detail_json, '$.key') IS NOT NULL),
  attempts = 0, heartbeat_at = ?2 WHERE id = ?1 AND status = 'running'`;
const SETTLE_SQL = `UPDATE lg_la_leads SET state = CASE WHEN id IN (SELECT value FROM json_each(?2)) THEN 'uploaded'
  ELSE 'skipped_existing' END, loaded_at = ?3 WHERE run_id = ?1 AND state = 'queued' AND id IN (SELECT value FROM json_each(?4))
  AND EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND status = 'running')`;
const CHUNK_EVENT_SQL = `INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) SELECT ?1, 'stage', 'loading', ?2, ?3
  WHERE NOT EXISTS (SELECT 1 FROM lg_la_run_events WHERE run_id = ?1 AND kind = 'stage' AND json_extract(detail_json, '$.key') = ?4)`;
const FAIL_ROWS_SQL = `UPDATE lg_la_leads SET state = 'load_failed' WHERE run_id = ?1 AND state = 'queued'
  AND id IN (SELECT value FROM json_each(?3)) AND ${LEASED}`;
const FAIL_EVENT_SQL = `INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) SELECT ?1, 'stage', 'loading', ?3, ?4
  WHERE ${LEASED}`;
const UNQUEUE_SQL = `UPDATE lg_la_leads SET state = 'verified' WHERE run_id = ?1 AND state = 'queued' AND ${LEASED}`;
const QUEUE_SQL = `UPDATE lg_la_leads SET state = 'queued' WHERE id IN (SELECT id FROM lg_la_leads WHERE run_id = ?1
  AND state = 'verified' ORDER BY id LIMIT ?3) AND ${LEASED}`;
const FIRST_FAIL_SQL = `SELECT json_extract(detail_json, '$.code') AS code, json_extract(detail_json, '$.reason') AS reason
  FROM lg_la_run_events WHERE run_id = ? AND kind = 'stage' AND json_extract(detail_json, '$.fail_key') IS NOT NULL ORDER BY id LIMIT 1`;

interface LeadRow {
  id: number; domain: string; email: string; first_name: string; company: string; website: string;
  country: string | null; tech: string | null; vars_json: string; verified_at: string | null;
}
interface Tally { loaded: number; skipped_existing: number; load_failed: number; stock_before: number | null }

const obj = (raw: string | null | undefined): Record<string, unknown> => {
  try {
    const v = JSON.parse(raw ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
};
const vars = (raw: string): Record<string, string> =>
  Object.fromEntries(Object.entries(obj(raw)).filter((e): e is [string, string] => typeof e[1] === "string"));

async function tally(env: Env, runId: number, now: Date): Promise<Tally> {
  await env.DB.prepare(COUNTERS_SQL).bind(runId, now.toISOString()).run();
  const t = await env.DB.prepare("SELECT loaded, skipped_existing, load_failed, stock_before FROM lg_la_runs WHERE id = ?")
    .bind(runId).first<Tally>();
  return { loaded: t?.loaded ?? 0, skipped_existing: t?.skipped_existing ?? 0, load_failed: t?.load_failed ?? 0, stock_before: t?.stock_before ?? null };
}

/** Terminal write of the loading stage: counters re-derived, stock_after
 *  estimated (stock_before + loaded), counts on the `finished` event. */
async function end(
  env: Env, lease: Lease, run: EngineRun, status: "done" | "partial" | "failed" | "skipped", code: string | null,
  reason: string | null, now: Date,
): Promise<LoadingOutcome> {
  const t = await tally(env, run.id, now);
  const stockAfter = t.stock_before == null ? null : t.stock_before + t.loaded;
  const counts = { loaded: t.loaded, skipped_existing: t.skipped_existing, load_failed: t.load_failed };
  const ok = await finishRun(env, lease, run, status, code, reason, now, { stock_after: stockAfter }, { counts });
  return ok ? status : "lost";
}

/** Stop before the next chunk: unsent queued leads go back to verified;
 *  skipped stays skipped, a failure is partial once anything was sent. */
async function stop(
  env: Env, lease: Lease, run: EngineRun, kind: "skipped" | "failed", code: string, reason: string | null, now: Date,
): Promise<LoadingOutcome> {
  await env.DB.prepare(UNQUEUE_SQL).bind(run.id, lease.token).run();
  if (kind === "skipped") return end(env, lease, run, "skipped", code, reason, now);
  const t = await tally(env, run.id, now);
  return end(env, lease, run, t.loaded + t.skipped_existing > 0 ? "partial" : "failed", code, reason, now);
}

/** The loading step of a claimed run (stage loading). */
export async function runLoading(env: Env, run: EngineRun, lease: Lease, now: Date): Promise<LoadingOutcome> {
  const gate = await stageGate(env, run);
  if ("skip" in gate && gate.skip === "engine_off") return stop(env, lease, run, "skipped", "engine_off", null, now);
  const camp = run.campaign_id == null ? null : await env.DB.prepare(
    "SELECT status FROM sdr_cold_campaigns WHERE campaign_id = ?").bind(run.campaign_id).first<{ status: number | null }>();
  if (camp?.status != null && LA_AUTO_PAUSED_STATUSES.includes(camp.status)) {
    const text = autoPausedText(camp.status);
    if ("rule" in gate) {
      const r = await env.DB.prepare("SELECT name FROM lg_la_rules WHERE id = ?").bind(gate.rule.id).first<{ name: string }>();
      await autoDisableRule(env, { id: gate.rule.id, name: r?.name ?? "", campaign_name: run.campaign_name }, "campaign_auto_paused",
        text, { kind: "auto_paused", status_text: text }, now);
    }
    return stop(env, lease, run, "failed", "campaign_auto_paused", `Instantly status: ${text}`, now);
  }
  if ("skip" in gate) return stop(env, lease, run, "skipped", gate.skip, null, now);
  const key = instantlyKey(env, run.workspace ?? "");
  if (key === null) return stop(env, lease, run, "failed", "instantly_unconfigured", null, now);

  const cursor = obj(run.cursor_json);
  if (!cursor.load) {
    const queued = await queue(env, run, lease, cursor, gate.rule.id, now);
    if (queued !== null) return queued;
  }
  const evDate = String((cursor.elv as { at?: unknown } | undefined)?.at ?? now.toISOString()).slice(0, 10);
  for (let i = 0; i < LA_LOAD_CHUNKS_PER_TICK; i++) {
    const queued = (await env.DB.prepare(`SELECT id, domain, email, first_name, company, website, country, tech, vars_json, verified_at FROM lg_la_leads
      WHERE run_id = ? AND state = 'queued' ORDER BY id LIMIT ${LA_LOAD_CHUNK}`).bind(run.id).all<LeadRow>()).results ?? [];
    if (!queued.length) return finish(env, lease, run, now);
    if (!(await lease.renew(new Date()))) return "lost";
    // M3: block list + workspace dedupe again, right before
    // the chunk leaves; hits are excluded and dropped from the body.
    const g = await guardChunk(env, run, lease, queued, now);
    if (g === "lost") return "lost";
    const rows = queued.filter((r) => g.keep.has(r.id));
    if (!rows.length) continue;
    const ids = rows.map((r) => r.id);
    const idem = `la-${run.id}-${ids[0]}`;
    const body = rows.map((r) => laLeadBody(
      { email: r.email, first_name: r.first_name, company: r.company, website: r.website, vars: vars(r.vars_json) },
      // An adopted lead (ENG-INT-039) keeps the day ELV verified it.
      { ev_date: r.verified_at ? r.verified_at.slice(0, 10) : evDate, tech: r.tech ?? "", country: r.country ?? "", run_id: run.id }));
    const res = await addLeads(env, key, run.campaign_id as string, body, idem, LA_LOAD_TIMEOUT_MS);
    if (res.ok) {
      await settle(env, run, ids, idem, res.data, now);
      continue;
    }
    console.warn(`${LOG} load_chunk_failed ${JSON.stringify({ run_id: run.id, key: idem, status: res.status, error: res.error })}`);
    if (res.error === "scope_missing") {
      return stop(env, lease, run, "failed", "instantly_scope_missing", `HTTP ${res.status}`, now);
    }
    if (res.retryable && run.attempts + 1 < LA_STAGE_MAX_ATTEMPTS) {
      const r = await retryRun(env, lease, run, "instantly_unavailable", `${res.error} (chunk ${idem})`, now);
      return r === "lost" ? "lost" : r;
    }
    const code = res.retryable ? "instantly_unavailable" : "instantly_rejected";
    const why = res.retryable ? `${res.error} after ${LA_STAGE_MAX_ATTEMPTS} tries` : `HTTP ${res.status} ${res.error}`;
    if (!(await failChunk(env, lease, run, ids, idem, code, why, now))) return "lost";
  }
  await lease.release();
  return "waiting";
}

/** First loading tick: queue min(goal, cap left today) verified leads and
 *  free the ELV address list. null = queued, go on with the chunks. */
async function queue(
  env: Env, run: EngineRun, lease: Lease, cursor: Record<string, unknown>, ruleId: number, now: Date,
): Promise<LoadingOutcome | null> {
  const rule = await env.DB.prepare("SELECT daily_cap FROM lg_la_rules WHERE id = ?").bind(ruleId).first<{ daily_cap: number }>();
  const capLeft = runGoal(rule?.daily_cap ?? 0, (await loadedToday(env, now, ruleId)).get(ruleId) ?? 0);
  const limit = Math.min(run.goal ?? LA_RUN_MAX_LEADS, capLeft);
  const v = await env.DB.prepare("SELECT COUNT(*) AS n FROM lg_la_leads WHERE run_id = ? AND state = 'verified'")
    .bind(run.id).first<{ n: number }>();
  const verified = v?.n ?? 0;
  if (limit <= 0) return end(env, lease, run, "skipped", "daily_cap_reached", null, now);
  const n = Math.min(limit, verified);
  const at = now.toISOString();
  const elv = cursor.elv as Record<string, unknown> | undefined;
  if (elv && Array.isArray(elv.emails)) {
    elv.emails_sent = elv.emails.length;
    delete elv.emails;
  }
  cursor.load = { queued: n, at };
  const [, upd] = await env.DB.batch([
    env.DB.prepare(QUEUE_SQL).bind(run.id, lease.token, n),
    env.DB.prepare(`UPDATE lg_la_runs SET cursor_json = ?3, loaded = 0, skipped_existing = 0, load_failed = 0, heartbeat_at = ?4
      WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`).bind(run.id, lease.token, JSON.stringify(cursor), at),
  ]);
  if (upd.meta.changes !== 1) { lease.lost = true; return "lost"; }
  run.cursor_json = JSON.stringify(cursor);
  const chunks = Math.ceil(n / LA_LOAD_CHUNK);
  const why = capLeft < (run.goal ?? LA_RUN_MAX_LEADS) ? "today's daily cap is reached" : "the run's goal is reached";
  const kept = verified > n ? ` ${numText(verified - n)} more verified leads are kept, not loaded: ${why}.` : "";
  await eventStmt(env, run.id, "stage", "loading", { stage: "loading", queued: n, verified,
    text: `Loading ${numText(n)} verified leads into Instantly (${numText(chunks)} chunk${chunks === 1 ? "" : "s"}).${kept}` }, at).run();
  return null;
}

/** Instantly answered a chunk: created rows uploaded, the rest
 *  skipped_existing; the chunk event (once per key); counters. */
async function settle(env: Env, run: EngineRun, ids: number[], idem: string, d: AddLeadsResult, now: Date): Promise<void> {
  const at = now.toISOString();
  const created = ids.filter((_, i) => d.created.has(i));
  const skipped = ids.length - created.length;
  const detail: Record<string, unknown> = { stage: "loading", key: idem, rows: ids.length, uploaded: created.length, skipped };
  for (const k of LA_LOAD_BREAKDOWN) detail[k] = Number(d.detail[k]) || 0;
  detail.text = `Chunk sent: ${numText(created.length)} loaded, ${numText(skipped)} skipped by Instantly.`;
  await env.DB.batch([
    env.DB.prepare(SETTLE_SQL).bind(run.id, JSON.stringify(created), at, JSON.stringify(ids)),
    env.DB.prepare(CHUNK_EVENT_SQL).bind(run.id, JSON.stringify(detail), at, idem),
    env.DB.prepare(COUNTERS_SQL).bind(run.id, at),
  ]);
  run.attempts = 0;
  console.log(`${LOG} load_chunk ${JSON.stringify({ run_id: run.id, key: idem, rows: ids.length, uploaded: created.length })}`);
}

/** A chunk Instantly refused for good: its rows load_failed, one event
 *  carrying the code (the run's final code is the first one). */
async function failChunk(
  env: Env, lease: Lease, run: EngineRun, ids: number[], idem: string, code: string, reason: string, now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const detail = { stage: "loading", fail_key: idem, code, reason, rows: ids.length,
    text: `Instantly refused ${numText(ids.length)} leads (${reason}); they were not loaded.` };
  const [, ev] = await env.DB.batch([
    env.DB.prepare(FAIL_ROWS_SQL).bind(run.id, lease.token, JSON.stringify(ids)),
    env.DB.prepare(FAIL_EVENT_SQL).bind(run.id, lease.token, JSON.stringify(detail), at),
    env.DB.prepare(COUNTERS_SQL).bind(run.id, at),
  ]);
  if (ev.meta.changes !== 1) { lease.lost = true; return false; }
  run.attempts = 0;
  return true;
}

/** No queued lead left: done, or partial / failed with the first chunk
 *  failure's code. M1: nothing loaded and nothing failed
 *  (every lead skipped by Instantly or left out by the load guard) is
 *  partial no_new_leads, which counts toward the rule's failure streak. */
async function finish(env: Env, lease: Lease, run: EngineRun, now: Date): Promise<LoadingOutcome> {
  const t = await tally(env, run.id, now);
  if (t.load_failed === 0 && t.loaded > 0) return end(env, lease, run, "done", null, null, now);
  if (t.load_failed === 0) {
    return end(env, lease, run, "partial", "no_new_leads",
      `${numText(t.skipped_existing)} skipped by Instantly (already in the workspace), 0 loaded`, now);
  }
  const f = await env.DB.prepare(FIRST_FAIL_SQL).bind(run.id).first<{ code: string | null; reason: string | null }>();
  const status = t.loaded + t.skipped_existing > 0 ? "partial" : "failed";
  return end(env, lease, run, status, f?.code ?? "instantly_rejected", f?.reason ?? null, now);
}

/** LA_CANDIDATE_RETENTION_DAYS prune (plan task 21): non-uploaded lead
 *  rows older than the window, never a row of an open run; uploaded rows
 *  stay as the load history. At most LA_PRUNE_BATCH per call. NEVER THROWS. */
export async function pruneLeads(env: Env, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - LA_CANDIDATE_RETENTION_DAYS * 86_400_000).toISOString();
  try {
    const res = await env.DB.prepare(`DELETE FROM lg_la_leads WHERE id IN (SELECT id FROM lg_la_leads WHERE created_at < ?1
      AND state != 'uploaded' AND run_id NOT IN (SELECT id FROM lg_la_runs WHERE status IN ('queued', 'running'))
      ORDER BY created_at LIMIT ?2)`).bind(cutoff, LA_PRUNE_BATCH).run();
    const n = res.meta.changes ?? 0;
    if (n) console.log(`${LOG} leads_pruned ${JSON.stringify({ rows: n })}`);
    return n;
  } catch (err) {
    console.warn(`${LOG} leads_prune_failed ${JSON.stringify({ error: errText(err) })}`);
    return 0;
  }
}
