// Lead Automation engine: the pulling stage (2026-12-04, run a629f256,
// Phase 2 task 19).
//
// WHY this file exists: a run gets its raw sites from the BuiltWith MCP
// list-api tool, one technology x country page at a time, resuming where
// the rule's last run stopped (lg_la_cursors), until it holds enough
// candidates for its goal or every source pair is used up (spec 7.1 ST-006).
// Leads adopted in preflight (laadopt.ts) shrink the goal the target is
// computed from; with adopted leads a dry source still moves on.
//
// One tick = at most LA_PULL_PAGES_PER_TICK pages. Per page:
//   lease.renew() -> listTechnology() -> rules 1-10 with the real D1
//   predicates (lafilter.filterPage) -> ONE lease-guarded batch: candidate
//   rows (one live lead per domain per workspace, ON CONFLICT DO NOTHING),
//   the cursor (exact NextOffset, exhausted_at on END, pulled_total) and the
//   run counters + filter_json. A page is either fully recorded or not at
//   all, so a crash never re-counts or skips a page.
//
// Time limit (TASK-004-026 M2): cursor_json.since = the pull's first tick.
// LA_PULL_MAX_MINUTES later the run goes to filtering with what it has, or
// fails source_exhausted when it has no candidate (and adopted nothing).
// The page shows a pull past LA_STALL_MINUTES as stalled (laapi).
//
// Errors (spec 6.3, task 14 codes):
//  - builtwith_rate_limited / builtwith_unavailable: retry the stage on the
//    ladder (retryRun); pages already recorded stay.
//  - builtwith_tech_limit / builtwith_unknown_tech, and a technology the slot
//    meter refuses (tech_slots_exhausted, AD-7): per technology. That tech is
//    skipped for this run (cursor_json.skipped), a rule notice and a run event
//    are written, and the other technologies continue. The run fails with
//    the code only when every technology failed and nothing was pulled.
//  - Anything else (auth, bad_response, unconfigured, tool_blocked): fail.
//
// Slot meter: a technology not yet counted this BuiltWith period is refused
// before any call once the period's slots are full. After its first good
// page in a run it is counted (lg_la_tech_runs + lg_la_tech_usage via
// 'outbound-deck'), once per run, so a refused or unknown name never takes a slot.

import { listTechnology } from "./builtwith";
import { demoCountry, FAILURE_TEXTS, numText, techPeriod, techSlotLimit } from "./lacore";
import { filterPage, parseBreakdown, stageGate, type FilterRule, type StageRule } from "./lafilter";
import { advanceStage, eventStmt, finishRun, retryRun, type EngineRun, type Lease } from "./lastate";
import {
  LA_CANDIDATE_INSERT_CHUNK, LA_PULL_MAX_MINUTES, LA_PULL_PAGES_PER_TICK, LA_PULL_TARGET_PCT, type Env,
} from "./types";

const LEASED = "EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND lease_until = ?2 AND status = 'running')";

const INSERT_SQL = `INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, first_name,
  company, website, country, vertical, tech, vars_json, state, created_at)
  SELECT ?1, ?3, ?4, ?5, ?6, json_extract(value, '$.domain'), json_extract(value, '$.email'),
  json_extract(value, '$.first_name'), json_extract(value, '$.company'), json_extract(value, '$.website'),
  json_extract(value, '$.country'), json_extract(value, '$.vertical'), ?7, json_extract(value, '$.vars'),
  'candidate', ?8 FROM json_each(?9) WHERE ${LEASED}
  ON CONFLICT DO NOTHING`;

/** TASK-004-027 (0072): held_run_id / held_from_offset remember where the
 *  cursor stood before this run's first page of the pair, so a failed or
 *  skipped run gives the pages back (lastate RELEASE_CURSORS_SQL). */
const CURSOR_SQL = `INSERT INTO lg_la_cursors (rule_id, tech, country, next_offset, exhausted_at, pulled_total, updated_at,
  held_run_id, held_from_offset)
  SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?1, NULL WHERE ${LEASED}
  ON CONFLICT (rule_id, tech, country) DO UPDATE SET next_offset = excluded.next_offset,
  exhausted_at = excluded.exhausted_at, pulled_total = pulled_total + excluded.pulled_total, updated_at = excluded.updated_at,
  held_from_offset = CASE WHEN held_run_id IS excluded.held_run_id THEN held_from_offset ELSE next_offset END,
  held_run_id = excluded.held_run_id`;

const CANDIDATES = "(SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = 'candidate')";
const TALLY_SQL = `UPDATE lg_la_runs SET pulled = COALESCE(pulled, 0) + ?3, eligible = ${CANDIDATES},
  filtered_out = COALESCE(pulled, 0) + ?3 - ${CANDIDATES}, filter_json = ?4, cursor_json = ?5, attempts = 0,
  heartbeat_at = ?6 WHERE id = ?1 AND lease_until = ?2 AND status = 'running' RETURNING pulled, eligible`;

const STATE_SQL = `UPDATE lg_la_runs SET cursor_json = ?3, heartbeat_at = ?4
  WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`;

const NOTICE_SQL = `UPDATE lg_la_rules SET notices_json = json_insert(
  CASE WHEN json_valid(notices_json) AND json_type(notices_json) = 'array' THEN notices_json ELSE '[]' END, '$[#]', json(?2))
  WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(notices_json) THEN notices_json ELSE '[]' END)
  WHERE json_extract(value, '$.code') = ?3 AND json_extract(value, '$.tech') = ?4)`;

const TECH_RUN_SQL = `INSERT INTO lg_la_tech_runs (period_start, tech, run_id) VALUES (?, ?, ?)
  ON CONFLICT (period_start, tech, run_id) DO NOTHING`;
const TECH_USAGE_SQL = `INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via)
  VALUES (?, ?, ?, 1, 'outbound-deck') ON CONFLICT (period_start, tech) DO UPDATE SET calls = calls + 1`;

/** Codes that skip one technology instead of failing the run. */
const TECH_CODES: ReadonlySet<string> = new Set(["builtwith_tech_limit", "builtwith_unknown_tech", "tech_slots_exhausted"]);
const RETRY_CODES: ReadonlySet<string> = new Set(["builtwith_rate_limited", "builtwith_unavailable"]);

/** run.cursor_json while pulling: technologies skipped for this run, and
 *  (M2) when the pull began. */
interface PullState { skipped: Record<string, string>; since?: string }
function readState(raw: string | null): PullState {
  try {
    const v = JSON.parse(raw ?? "{}");
    const s = v && typeof v.skipped === "object" && !Array.isArray(v.skipped) ? v.skipped : {};
    const st: PullState = { skipped: Object.fromEntries(Object.entries(s).filter(([, c]) => typeof c === "string")) as Record<string, string> };
    if (v && typeof v.since === "string" && Number.isFinite(Date.parse(v.since))) st.since = v.since;
    return st;
  } catch { return { skipped: {} }; }
}
const strings = (raw: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  } catch { return []; }
};

interface Cursor { next_offset: string | null; exhausted_at: string | null }
const pairKey = (tech: string, country: string) => `${tech.toLowerCase()}|${country}`;

/** The meter for this period: lower-cased tech -> stored spelling, + limit. */
async function slotMeter(env: Env, now: Date): Promise<{ period: string; used: Map<string, string>; limit: number }> {
  const set = new Map(((await env.DB.prepare(
    "SELECT key, value FROM sdr_settings WHERE key IN ('lead_automation.bw_tech_limit', 'lead_automation.bw_period_day')",
  ).all<{ key: string; value: string }>()).results ?? []).map((s) => [s.key, s.value]));
  const period = techPeriod(now, set.get("lead_automation.bw_period_day")).period_start;
  const used = new Map(((await env.DB.prepare("SELECT tech FROM lg_la_tech_usage WHERE period_start = ?")
    .bind(period).all<{ tech: string }>()).results ?? []).map((t) => [t.tech.toLowerCase(), t.tech]));
  return { period, used, limit: techSlotLimit(set.get("lead_automation.bw_tech_limit")) };
}

const noticeText = (tech: string, code: string) =>
  `BuiltWith technology “${tech}” was skipped: ${(FAILURE_TEXTS[code] ?? code).replace(/\.$/, "")}. The rule's other technologies continue.`;

export type PullingOutcome = "filtering" | "waiting" | "retry" | "failed" | "skipped" | "lost";

/** One pulling step (stage pulling). Leaves the run advanced, waiting for
 *  the next tick (lease released), retrying, settled, or lost its lease. */
export async function runPulling(env: Env, run: EngineRun, lease: Lease, now: Date): Promise<PullingOutcome> {
  const gate = await stageGate(env, run);
  if ("skip" in gate) return (await finishRun(env, lease, run, "skipped", gate.skip, null, now)) ? "skipped" : "lost";
  const rule: StageRule = gate.rule;
  const at = now.toISOString();
  const fail = async (code: string, reason: string | null): Promise<PullingOutcome> =>
    ((await finishRun(env, lease, run, "failed", code, reason, now)) ? "failed" : "lost");
  const ws = run.workspace || rule.workspace;
  const techs = [...new Map(strings(run.technologies_json).map((t) => [t.trim().toLowerCase(), t.trim()])).values()];
  const countries = [...new Set(strings(run.countries_json).map(demoCountry).filter((c): c is string => !!c))];
  const frule: FilterRule = { brand: rule.brand, countries, require_first_name: rule.require_first_name === 1 };
  const st = readState(run.cursor_json);
  const tally = await env.DB.prepare(`SELECT pulled, eligible, filter_json,
    (SELECT COUNT(*) FROM lg_la_leads WHERE run_id = ?1 AND state = 'verified') AS adopted FROM lg_la_runs WHERE id = ?1`).bind(run.id)
    .first<{ pulled: number | null; eligible: number | null; filter_json: string | null; adopted: number }>();
  let pulled = tally?.pulled ?? 0;
  let eligible = tally?.eligible ?? 0;
  const breakdown = parseBreakdown(tally?.filter_json);
  // ENG-INT-039: leads adopted in preflight (the only verified rows a
  // pulling run owns) already count toward the goal.
  const adopted = tally?.adopted ?? 0;
  const target = Math.max(1, Math.ceil((Math.max(0, (run.goal ?? 0) - adopted) * LA_PULL_TARGET_PCT) / 100));
  const cursors = new Map<string, Cursor>((((await env.DB.prepare(
    "SELECT tech, country, next_offset, exhausted_at FROM lg_la_cursors WHERE rule_id = ?",
  ).bind(rule.id).all<Cursor & { tech: string; country: string }>()).results) ?? [])
    .map((c) => [pairKey(c.tech, demoCountry(c.country) ?? c.country), c]));
  const meter = await slotMeter(env, now);
  // M2: the pull's wall clock starts at its first tick.
  if (!st.since) {
    st.since = at;
    const res = await env.DB.prepare(STATE_SQL).bind(run.id, lease.token, JSON.stringify(st), at).run();
    if (res.meta.changes !== 1) { lease.lost = true; return "lost"; }
  }
  const overtime = now.getTime() - Date.parse(st.since) >= LA_PULL_MAX_MINUTES * 60_000;

  const nextPair = (): { tech: string; country: string } | null => {
    for (const tech of techs) {
      if (st.skipped[tech]) continue;
      for (const country of countries) if (!cursors.get(pairKey(tech, country))?.exhausted_at) return { tech, country };
    }
    return null;
  };
  const skipTech = async (tech: string, code: string): Promise<boolean> => {
    st.skipped[tech] = code;
    const res = await env.DB.prepare(STATE_SQL).bind(run.id, lease.token, JSON.stringify(st), at).run();
    if (res.meta.changes !== 1) { lease.lost = true; return false; }
    const notice = { code, tech, text: noticeText(tech, code) };
    await env.DB.batch([
      eventStmt(env, run.id, "stage", "pulling", { stage: "pulling", code, tech, text: notice.text }, at),
      env.DB.prepare(NOTICE_SQL).bind(rule.id, JSON.stringify(notice), code, tech),
    ]);
    console.log(`sdr_lead_automation pull_tech_skipped ${JSON.stringify({ run_id: run.id, tech, code })}`);
    return true;
  };
  const countTech = async (tech: string): Promise<void> => {
    const lower = tech.toLowerCase();
    const spelled = meter.used.get(lower) ?? tech;
    const r = await env.DB.prepare(TECH_RUN_SQL).bind(meter.period, spelled, run.id).run();
    if (r.meta.changes === 1) await env.DB.prepare(TECH_USAGE_SQL).bind(meter.period, spelled, at).run();
    meter.used.set(lower, spelled);
  };
  const advance = async (note = ""): Promise<PullingOutcome> => ((await advanceStage(env, lease, run, "filtering", {},
    `Pulled ${numText(pulled)} records from BuiltWith: ${numText(eligible)} candidates.${note}`, now)) ? "filtering" : "lost");

  const counted = new Set<string>();
  let pages = 0;
  for (;;) {
    if (eligible >= target) return advance();
    if (overtime && run.attempts === 0) {
      // M2: the time limit. Move on with what was pulled, or fail. A run on
      // the retry ladder finishes the ladder first (its code is the precise
      // one); a good page resets attempts, so the next pass stops.
      if (eligible > 0 || adopted > 0) {
        return advance(` Pulling stopped after ${LA_PULL_MAX_MINUTES} minutes; going on with what was pulled.`);
      }
      return fail("source_exhausted", `no eligible records after ${LA_PULL_MAX_MINUTES} minutes of pulling`);
    }
    const pair = nextPair();
    if (!pair) {
      if (pulled > 0 || adopted > 0) return advance();
      const failed = techs.filter((t) => st.skipped[t]);
      if (techs.length > 0 && failed.length === techs.length) {
        // Every technology failed: the run fails with the first one's code;
        // the reason lists each technology's code.
        return fail(st.skipped[failed[0]], failed.map((t) => `${t}: ${st.skipped[t]}`).join("; "));
      }
      return fail("source_exhausted", null);
    }
    if (pages >= LA_PULL_PAGES_PER_TICK) { await lease.release(); return "waiting"; }
    const { tech, country } = pair;
    const lower = tech.toLowerCase();
    if (!meter.used.has(lower) && meter.used.size >= meter.limit) {
      if (!(await skipTech(tech, "tech_slots_exhausted"))) return "lost";
      continue;
    }
    if (!(await lease.renew(new Date()))) return "lost";
    const key = pairKey(tech, country);
    const res = await listTechnology(env, tech, country, cursors.get(key)?.next_offset ?? null);
    pages += 1;
    if (!res.ok) {
      if (TECH_CODES.has(res.code)) {
        if (!(await skipTech(tech, res.code))) return "lost";
        continue;
      }
      if (RETRY_CODES.has(res.code)) return retryRun(env, lease, run, res.code, res.detail, now);
      return fail(res.code, res.detail);
    }
    const page = res.page;
    const f = await filterPage(env, ws, frule, page.records);
    for (const [k, n] of Object.entries(f.breakdown)) breakdown[k] = (breakdown[k] ?? 0) + (n ?? 0);
    const exhaustedAt = page.exhausted ? at : null;
    const rows = f.candidates.map((c) => ({
      domain: c.domain, email: c.email, first_name: c.first_name, company: c.company, website: c.website,
      country: c.country, vertical: c.vertical, vars: c.vars,
    }));
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += LA_CANDIDATE_INSERT_CHUNK) {
      stmts.push(env.DB.prepare(INSERT_SQL).bind(run.id, lease.token, rule.id, ws, rule.brand, run.campaign_id ?? "",
        tech, at, JSON.stringify(rows.slice(i, i + LA_CANDIDATE_INSERT_CHUNK))));
    }
    stmts.push(env.DB.prepare(CURSOR_SQL).bind(run.id, lease.token, rule.id, tech, country, page.next_offset,
      exhaustedAt, page.records.length, at));
    stmts.push(env.DB.prepare(TALLY_SQL).bind(run.id, lease.token, page.records.length, JSON.stringify(breakdown),
      JSON.stringify(st), at));
    const out = await env.DB.batch<{ pulled: number; eligible: number }>(stmts);
    const row = out[out.length - 1].results?.[0];
    if (!row) { lease.lost = true; return "lost"; }
    pulled = row.pulled;
    eligible = row.eligible;
    run.attempts = 0;
    cursors.set(key, { next_offset: page.next_offset, exhausted_at: exhaustedAt });
    if (!counted.has(lower)) { counted.add(lower); await countTech(tech); }
  }
}
