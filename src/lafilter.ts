// Lead Automation engine: lead-rule predicates + the filtering stage
// (2026-12-04, run a629f256, Phase 2 task 19).
//
// WHY this file exists: lacore.filterRecords (spec 6.2 rules 1-10) is pure,
// with synchronous hooks for the D1-backed rules 9 (blocklisted) and 10
// (duplicate_domain). This module pre-loads those answers for a whole batch
// with a few json_each reads, so a 2,000-row BuiltWith page costs a handful
// of D1 queries, not one per record (R-9).
//
// The pulling stage filters each page as it arrives, because records the
// rules drop are counted, never stored (spec 5.1). The filtering stage then
// settles the run: it re-checks the stored candidates against the block
// list and the Customizer loads (both may change while a pull spans ticks),
// writes the final pulled / filtered_out / eligible + filter_json, and moves
// the run to verifying, or fails it no_eligible_leads.
//
// Rules:
//  - Block list values are full emails or ROOT domains (obblock.ts): a site
//    is blocked by its domain, its root domain or the chosen address.
//  - Duplicate = live in lg_la_leads for the workspace (any run, earlier
//    pages of this one included; R-11 shared westpeak workspace), or
//    load_status 'uploaded' in lg_cz_rows (index lg_cz_rows_domain), by
//    domain or root domain.
//  - Invariant pulled = filtered_out + eligible (spec 5.3). An insert lost
//    to a concurrent run's same domain is counted as duplicate_domain.
//  - Every run write is guarded by the lease (lastate.ts).

import { LA_CATEGORY_TABLE, LA_LOW_FIT, LA_NAME_RULES } from "./lacategories";
import {
  filterRecords, normDomain, numText, type LaBrand, type LaBwRecord, type LaFilterCtx,
} from "./lacore";
import { advanceStage, finishRun, type EngineRun, type Lease } from "./lastate";
import { LA_ENGINE_KEY } from "./larules";
import { rootDomain } from "./obblock";
import type { Env } from "./types";

export const LIVE_STATES_SQL = "('candidate', 'verified', 'queued', 'uploaded')";
const KEY_CHUNK = 500;

export const BLOCK_SQL = "SELECT value AS k FROM lg_blocklist WHERE value IN (SELECT value FROM json_each(?1))";
const LIVE_SQL = `SELECT domain AS k FROM lg_la_leads WHERE workspace = ?2 AND state IN ${LIVE_STATES_SQL}
  AND domain IN (SELECT value FROM json_each(?1))`;
export const CZ_SQL = "SELECT domain AS k FROM lg_cz_rows WHERE load_status = 'uploaded' AND domain IN (SELECT value FROM json_each(?1))";

/** A domain and its root domain (when different): the dedupe / block keys. */
export function domainKeys(domain: string): string[] {
  const r = rootDomain(domain);
  return r && r !== domain ? [domain, r] : [domain];
}

/** Which of `keys` a json_each SELECT returns (`k` column), in chunks of
 *  KEY_CHUNK, one D1 batch. `extra` binds as ?2. */
export async function hits(env: Env, sql: string, keys: readonly string[], extra?: string): Promise<Set<string>> {
  const uniq = [...new Set(keys.filter((k) => k))];
  if (!uniq.length) return new Set();
  const stmts = [];
  for (let i = 0; i < uniq.length; i += KEY_CHUNK) {
    const list = JSON.stringify(uniq.slice(i, i + KEY_CHUNK));
    stmts.push(extra === undefined ? env.DB.prepare(sql).bind(list) : env.DB.prepare(sql).bind(list, extra));
  }
  const res = await env.DB.batch<{ k: string }>(stmts);
  return new Set(res.flatMap((r) => (r.results ?? []).map((x) => x.k)));
}

/** The D1 answers rules 9-10 need for one batch of records. */
export interface Predicates { blocked: Set<string>; dup: Set<string> }

export async function loadPredicates(env: Env, workspace: string, records: readonly LaBwRecord[]): Promise<Predicates> {
  const domains = records.flatMap((r) => { const d = normDomain(r.domain); return d ? domainKeys(d) : []; });
  const emails = records.flatMap((r) => r.contacts.map((c) => c.email));
  const [blocked, live, cz] = await Promise.all([
    hits(env, BLOCK_SQL, [...domains, ...emails]),
    hits(env, LIVE_SQL, domains, workspace),
    hits(env, CZ_SQL, domains),
  ]);
  return { blocked, dup: new Set([...live, ...cz]) };
}

export interface FilterRule { brand: LaBrand; countries: readonly string[]; require_first_name: boolean }

/** lacore's filter context with the real tables and predicates. */
export function filterCtx(rule: FilterRule, p: Predicates): LaFilterCtx {
  return {
    brand: rule.brand,
    rule: { countries: rule.countries, require_first_name: rule.require_first_name },
    categories: LA_CATEGORY_TABLE[rule.brand],
    low_fit: LA_LOW_FIT,
    name_rules: LA_NAME_RULES[rule.brand],
    isBlocklisted: (domain, email) => p.blocked.has(email) || domainKeys(domain).some((k) => p.blocked.has(k)),
    isDuplicate: (domain) => domainKeys(domain).some((k) => p.dup.has(k)),
  };
}

/** One page through rules 1-10 with the D1 predicates pre-loaded. */
export async function filterPage(env: Env, workspace: string, rule: FilterRule, records: readonly LaBwRecord[]) {
  return filterRecords(records, filterCtx(rule, await loadPredicates(env, workspace, records)));
}

export interface StageRule {
  id: number; brand: LaBrand; workspace: string; state: string; deleted_at: string | null; require_first_name: number;
}

/** Re-check at the top of every later stage (test-plan GAP-5, ENG-INT-041):
 *  the switch off -> engine_off, the rule gone or not enabled -> rule_disabled. */
export async function stageGate(env: Env, run: EngineRun): Promise<{ rule: StageRule } | { skip: "engine_off" | "rule_disabled" }> {
  const sw = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(LA_ENGINE_KEY).first<{ value: string }>();
  if (sw?.value !== "on") return { skip: "engine_off" };
  const rule = run.rule_id == null ? null : await env.DB.prepare(`SELECT id, brand, workspace, state, deleted_at,
    require_first_name FROM lg_la_rules WHERE id = ?`).bind(run.rule_id).first<StageRule>();
  if (!rule || rule.deleted_at || rule.state !== "enabled") return { skip: "rule_disabled" };
  return { rule };
}

export const parseBreakdown = (raw: string | null | undefined): Record<string, number> => {
  try {
    const v = JSON.parse(raw ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === "number" && n > 0)) as Record<string, number>;
  } catch { return {}; }
};
const sum = (b: Record<string, number>) => Object.values(b).reduce((a, n) => a + n, 0);

const EXCLUDE_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = ?2
  WHERE run_id = ?1 AND state = 'candidate' AND id IN (SELECT value FROM json_each(?3))
  AND EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?4 AND status = 'running')`;

export type FilteringOutcome = "verifying" | "loading" | "failed" | "skipped" | "lost";

/** One filtering step (stage filtering): re-check the stored candidates,
 *  settle the counts, then verifying or no_eligible_leads. */
export async function runFiltering(env: Env, run: EngineRun, lease: Lease, now: Date): Promise<FilteringOutcome> {
  const gate = await stageGate(env, run);
  if ("skip" in gate) return (await finishRun(env, lease, run, "skipped", gate.skip, null, now)) ? "skipped" : "lost";
  const tally = await env.DB.prepare(`SELECT pulled, filter_json, verify_json,
    (SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = 'verified') AS adopted FROM lg_la_runs WHERE id = ?1`).bind(run.id)
    .first<{ pulled: number | null; filter_json: string | null; verify_json: string | null; adopted: number }>();
  const cands = (await env.DB.prepare("SELECT id, domain, email FROM lg_la_leads WHERE run_id = ? AND state = 'candidate' ORDER BY id")
    .bind(run.id).all<{ id: number; domain: string; email: string }>()).results ?? [];
  const [blocked, cz] = await Promise.all([
    hits(env, BLOCK_SQL, cands.flatMap((c) => [...domainKeys(c.domain), c.email])),
    hits(env, CZ_SQL, cands.flatMap((c) => domainKeys(c.domain))),
  ]);
  const drop: Record<"blocklisted" | "duplicate_domain", number[]> = { blocklisted: [], duplicate_domain: [] };
  for (const c of cands) {
    const keys = domainKeys(c.domain);
    if (blocked.has(c.email) || keys.some((k) => blocked.has(k))) drop.blocklisted.push(c.id);
    else if (keys.some((k) => cz.has(k))) drop.duplicate_domain.push(c.id);
  }
  const breakdown = parseBreakdown(tally?.filter_json);
  const pulled = tally?.pulled ?? 0;
  const eligible = cands.length - drop.blocklisted.length - drop.duplicate_domain.length;
  for (const [reason, ids] of Object.entries(drop)) if (ids.length) breakdown[reason] = (breakdown[reason] ?? 0) + ids.length;
  // Inserts a concurrent run won (same domain, same workspace) are in
  // neither eligible nor the page breakdowns: they were duplicates.
  const gap = pulled - eligible - sum(breakdown);
  if (gap > 0) breakdown.duplicate_domain = (breakdown.duplicate_domain ?? 0) + gap;
  const stmts = Object.entries(drop).filter(([, ids]) => ids.length)
    .map(([reason, ids]) => env.DB.prepare(EXCLUDE_SQL).bind(run.id, reason, JSON.stringify(ids), lease.token));
  if (stmts.length) await env.DB.batch(stmts);
  const sets = { pulled, filtered_out: pulled - eligible, eligible, filter_json: JSON.stringify(breakdown) };
  const adopted = tally?.adopted ?? 0;
  if (eligible <= 0 && adopted > 0) {
    // ENG-INT-039: nothing new to verify; load the adopted leads.
    const ok = await advanceStage(env, lease, run, "loading", { ...sets, verified: adopted, verify_json: tally?.verify_json ?? null },
      `Filtering done: no new candidates. Loading the ${numText(adopted)} verified leads adopted from earlier runs.`, now);
    return ok ? "loading" : "lost";
  }
  if (eligible <= 0) {
    return (await finishRun(env, lease, run, "failed", "no_eligible_leads", null, now, sets)) ? "failed" : "lost";
  }
  const ok = await advanceStage(env, lease, run, "verifying", sets,
    `Filtering done: ${numText(eligible)} of ${numText(pulled)} records passed the lead rules.`, now);
  return ok ? "verifying" : "lost";
}
