// Lead Automation loading: the last block-list / dedupe check before a
// chunk goes to Instantly (2026-12-04, TASK-004-026, code review P2 M3).
//
// WHY this file exists: verifying can take hours (MX, site language, ELV),
// and the last check was at the filtering stage. An address or domain added
// to lg_blocklist in the meantime, or a domain loaded into the workspace by
// another run or by the Customizer, must not reach leads/add.
//
// Rules:
//  - Same keys as lafilter: the address, the domain and its root domain.
//  - Duplicate = lg_cz_rows uploaded, or an lg_la_leads row of the SAME
//    workspace that is uploaded (any run, this one included) or live in
//    another run. The chunk's own queued rows never match themselves.
//  - Hits move queued -> excluded (blocklisted / duplicate_domain), lease
//    guarded, with one `stage` event; they are dropped from the body.
//  - A few reads + one write per chunk (D1 budget, LA-ENG-027).

import { numText } from "./lacore";
import { BLOCK_SQL, CZ_SQL, domainKeys, hits } from "./lafilter";
import type { EngineRun, Lease } from "./lastate";
import type { Env } from "./types";

const LEASED = "EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?2 AND status = 'running')";
const KEY_CHUNK = 500;

/** ?1 keys, ?2 workspace, ?3 run id. */
const LOADED_SQL = `SELECT domain AS k FROM lg_la_leads WHERE workspace = ?2 AND domain IN (SELECT value FROM json_each(?1))
  AND (state = 'uploaded' OR (state IN ('candidate', 'verified', 'queued') AND run_id != ?3))`;
const EXCLUDE_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = ?3
  WHERE run_id = ?1 AND state = 'queued' AND id IN (SELECT value FROM json_each(?4)) AND ${LEASED}`;
const EVENT_SQL = `INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) SELECT ?1, 'stage', 'loading', ?3, ?4
  WHERE ${LEASED}`;

export interface GuardRow { id: number; domain: string; email: string }
export type GuardResult = { keep: Set<number>; excluded: Record<string, number> } | "lost";

async function loadedHits(env: Env, keys: readonly string[], ws: string, runId: number): Promise<Set<string>> {
  const uniq = [...new Set(keys.filter((k) => k))];
  if (!uniq.length) return new Set();
  const stmts = [];
  for (let i = 0; i < uniq.length; i += KEY_CHUNK) {
    stmts.push(env.DB.prepare(LOADED_SQL).bind(JSON.stringify(uniq.slice(i, i + KEY_CHUNK)), ws, runId));
  }
  const res = await env.DB.batch<{ k: string }>(stmts);
  return new Set(res.flatMap((r) => (r.results ?? []).map((x) => x.k)));
}

/** Re-check one chunk's rows; exclude the hits. "lost" = lease gone. */
export async function guardChunk(
  env: Env, run: EngineRun, lease: Lease, rows: readonly GuardRow[], now: Date,
): Promise<GuardResult> {
  const keys = rows.flatMap((r) => domainKeys(r.domain));
  const [blocked, cz, loaded] = await Promise.all([
    hits(env, BLOCK_SQL, [...keys, ...rows.map((r) => r.email)]),
    hits(env, CZ_SQL, keys),
    loadedHits(env, keys, run.workspace ?? "", run.id),
  ]);
  const drop: Record<"blocklisted" | "duplicate_domain", number[]> = { blocklisted: [], duplicate_domain: [] };
  const keep = new Set<number>();
  for (const r of rows) {
    const k = domainKeys(r.domain);
    if (blocked.has(r.email) || k.some((x) => blocked.has(x))) drop.blocklisted.push(r.id);
    else if (k.some((x) => cz.has(x) || loaded.has(x))) drop.duplicate_domain.push(r.id);
    else keep.add(r.id);
  }
  const excluded = Object.fromEntries(Object.entries(drop).filter(([, ids]) => ids.length).map(([k, ids]) => [k, ids.length]));
  if (keep.size === rows.length) return { keep, excluded };
  const at = now.toISOString();
  const n = rows.length - keep.size;
  const detail = { stage: "loading", excluded,
    text: `${numText(n)} lead${n === 1 ? " was" : "s were"} left out just before loading: blocked or already in the workspace.` };
  const stmts = Object.entries(drop).filter(([, ids]) => ids.length)
    .map(([reason, ids]) => env.DB.prepare(EXCLUDE_SQL).bind(run.id, lease.token, reason, JSON.stringify(ids)));
  stmts.push(env.DB.prepare(EVENT_SQL).bind(run.id, lease.token, JSON.stringify(detail), at));
  const out = await env.DB.batch(stmts);
  if ((out[out.length - 1].meta.changes ?? 0) !== 1) { lease.lost = true; return "lost"; }
  console.log(`sdr_lead_automation load_guard ${JSON.stringify({ run_id: run.id, ...excluded })}`);
  return { keep, excluded };
}
