// Lead Automation rule evaluation (2026-12-04, run a629f256, Phase 2 task 18).
//
// WHY this file exists: each enabled rule is checked on the minute cron
// against its campaign's synced stock, the campaign's health and the
// rule's limits, and either queues ONE automatic run, switches the rule
// off (Instantly auto-pause, 24h bounce >= 8% with >= 300 sends), or
// records why it did nothing (lg_la_rules.last_check_result, spec 7.3).
//
// Rules:
//  - Dark unless the LA_ENGINE_AVAILABLE secret is "1" (no D1, no fetch). With the
//    switch off (only the literal "on" runs it) nothing is queued and
//    nothing is called upstream (ENG-INT-014).
//  - The 24h bounce figure (AD-2/AD-3): ONE campaignAnalytics call per
//    workspace (start_date yesterday UTC, end_date today UTC), only for
//    campaigns with a live rule whose stored figure is older than
//    LA_BOUNCE_REFRESH_MIN, budget claimed first (labounce). Upserted
//    into lg_la_bounce_24h. Campaigns of rules auto-disabled for bounce
//    are re-read on the same cadence (HELD_SQL). A failed
//    read = bounce unknown for that campaign this tick: no auto-disable,
//    no trigger (R-6, fail closed).
//  - The queue INSERT carries every race guard in its WHERE: rule live and
//    enabled, no open run, no engine run started within
//    LA_RULE_COOLDOWN_MIN. Two overlapping evaluations make one run.
//    started_at is set at INSERT (the run log keyset needs it).
//  - The daily cap counts engine loads on the Pacific day (loadedToday).
//  - Stock: sdr_cold_campaigns.leads_left (runColdSync). Null or older than
//    LA_STOCK_STALE_MINUTES = stock_unknown, never a guess. A capped count
//    (>= 1,500) is never below a rule minimum (<= 1,500).
//  - Bounded: <= LA_EVAL_RULES_PER_TICK rules (least recently checked
//    first), one analytics GET per workspace. Never throws.

import { readBounce24h } from "./labounce";
import { bounceJudgement, type LaBounceJudgement } from "./lacore";
import { elvCeilingHit } from "./laelvcap";
import { autoPausedText } from "./lapreflight";
import { engineRunKey, LA_ENGINE_KEY, loadedToday } from "./larules";
import { autoDisableRule, errText, eventStmt, OPEN_STATUSES_SQL } from "./lastate";
import {
  LA_AUTO_PAUSED_STATUSES, LA_BOUNCE_REFRESH_MIN, LA_BOUNCE_STALE_MIN, laEngineAvailable, LA_EVAL_RULES_PER_TICK,
  LA_RULE_COOLDOWN_MIN, LA_STOCK_STALE_MINUTES, type Env,
} from "./types";

const LOG = "sdr_lead_automation";
const MIN = 60_000;

export type CheckResult =
  | "triggered" | "stock_ok" | "stock_unknown" | "campaign_not_active" | "cap_reached" | "run_active"
  | "cooldown" | "engine_off" | "bounce_unknown" | "auto_disabled" | "elv_ceiling";

export interface EvalResult {
  ran: boolean;
  skipped?: string;
  /** rule id -> result of this evaluation. */
  results: Record<number, CheckResult>;
  /** Run ids queued by this evaluation. */
  queued: number[];
  /** Workspaces whose 24h bounce read was attempted / failed. */
  bounce: { read: string[]; failed: string[] };
}

interface EvalRow {
  id: number; name: string; campaign_id: string; campaign_name: string | null; min_unsent: number; daily_cap: number;
  camp_name: string | null; camp_status: number | null; camp_ws: string | null; leads_left: number | null;
  leads_left_capped: number | null; fetched_at: string | null; sent_24h: number | null; bounced_24h: number | null;
  bounce_at: string | null; open_runs: number; last_started: string | null;
}

const RULES_SQL = `SELECT r.id, r.name, r.campaign_id, r.campaign_name, r.min_unsent, r.daily_cap,
  c.name AS camp_name, c.status AS camp_status, c.workspace AS camp_ws, c.leads_left, c.leads_left_capped, c.fetched_at,
  b.sent_24h, b.bounced_24h, b.checked_at AS bounce_at,
  (SELECT COUNT(*) FROM lg_la_runs x WHERE x.rule_id = r.id AND x.status IN ${OPEN_STATUSES_SQL}) AS open_runs,
  (SELECT MAX(x.started_at) FROM lg_la_runs x WHERE x.rule_id = r.id AND x.origin = 'engine') AS last_started
  FROM lg_la_rules r LEFT JOIN sdr_cold_campaigns c ON c.campaign_id = r.campaign_id
  LEFT JOIN lg_la_bounce_24h b ON b.campaign_id = r.campaign_id
  WHERE r.state = 'enabled' AND r.deleted_at IS NULL ORDER BY COALESCE(r.last_check_at, ''), r.id LIMIT ?`;

/** TASK-004-027: campaigns of rules auto-disabled for bounce. Their figure
 *  is re-read on the same LA_BOUNCE_REFRESH_MIN cadence (only the due ones,
 *  <= LA_EVAL_RULES_PER_TICK), so enable can see the bounce fall. ?1 due cut. */
const HELD_SQL = `SELECT r.campaign_id, MAX(c.workspace) AS camp_ws, MAX(b.checked_at) AS bounce_at
  FROM lg_la_rules r LEFT JOIN sdr_cold_campaigns c ON c.campaign_id = r.campaign_id
  LEFT JOIN lg_la_bounce_24h b ON b.campaign_id = r.campaign_id
  WHERE r.state = 'auto_disabled' AND r.disabled_reason = 'bounce_rate' AND r.deleted_at IS NULL
  AND (b.checked_at IS NULL OR b.checked_at <= ?1)
  GROUP BY r.campaign_id ORDER BY COALESCE(MAX(b.checked_at), ''), r.campaign_id LIMIT ?2`;

/** A campaign whose 24h figure may be re-read (an EvalRow, or a held one). */
interface BounceTarget {
  campaign_id: string; camp_ws: string | null; bounce_at: string | null;
  sent_24h?: number | null; bounced_24h?: number | null;
}

/** Stock-low run, snapshotting the rule (same shape as larules Run now). */
const QUEUE_SQL = `INSERT INTO lg_la_runs (run_key, origin, "trigger", rule_id, campaign_id, campaign_name, workspace,
  brand, source, technologies_json, countries_json, status, next_attempt_at, started_at, created_at)
  SELECT ?1, 'engine', 'stock_low', r.id, r.campaign_id, ?2, r.workspace, r.brand, 'builtwith', r.technologies_json,
  r.countries_json, 'queued', ?3, ?3, ?3 FROM lg_la_rules r
  WHERE r.id = ?4 AND r.deleted_at IS NULL AND r.state = 'enabled'
  AND NOT EXISTS (SELECT 1 FROM lg_la_runs WHERE rule_id = ?4 AND status IN ${OPEN_STATUSES_SQL})
  AND NOT EXISTS (SELECT 1 FROM lg_la_runs WHERE rule_id = ?4 AND origin = 'engine' AND started_at > ?5)
  RETURNING id`;

const ageMs = (iso: string | null, now: Date) => (iso ? now.getTime() - Date.parse(iso) : Infinity);

/** Re-reads the 24h figure of every due campaign, one GET per workspace.
 *  Mutates `rows` with what was stored; returns the campaign ids whose
 *  read failed this tick (their bounce is unknown). */
async function refreshBounce(env: Env, rows: BounceTarget[], now: Date, out: EvalResult): Promise<Set<string>> {
  const failed = new Set<string>();
  const byWs = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.camp_ws || ageMs(r.bounce_at, now) < LA_BOUNCE_REFRESH_MIN * MIN) continue;
    const ids = byWs.get(r.camp_ws) ?? [];
    if (!ids.includes(r.campaign_id)) ids.push(r.campaign_id);
    byWs.set(r.camp_ws, ids);
  }
  const at = now.toISOString();
  for (const [ws, ids] of byWs) {
    out.bounce.read.push(ws);
    const res = await readBounce24h(env, ws, ids, now);
    if (!res.ok) {
      out.bounce.failed.push(ws);
      for (const id of ids) failed.add(id);
      console.warn(`${LOG} bounce_24h_failed ${JSON.stringify({ workspace: ws, error: res.why })}`);
      continue;
    }
    for (const id of res.missing) failed.add(id);
    for (const r of rows) {
      const g = res.got.find((x) => x.id === r.campaign_id);
      if (g) Object.assign(r, { sent_24h: g.sent, bounced_24h: g.bounced, bounce_at: at });
    }
  }
  return failed;
}

/** One rule's verdict before any write: a result, an auto-disable, or "queue". */
function decide(
  r: EvalRow, now: Date, loaded: number, bounce: LaBounceJudgement, elvFull = false,
): CheckResult | "queue" | { disable: "campaign_auto_paused" | "bounce_rate" } {
  if (r.camp_status == null && r.camp_name == null) return "campaign_not_active";
  if (r.camp_status != null && LA_AUTO_PAUSED_STATUSES.includes(r.camp_status)) return { disable: "campaign_auto_paused" };
  if (bounce === "disable") return { disable: "bounce_rate" };
  if (r.camp_status !== 1) return "campaign_not_active";
  if (r.open_runs > 0) return "run_active";
  if (loaded >= r.daily_cap) return "cap_reached";
  if (r.leads_left == null || ageMs(r.fetched_at, now) > LA_STOCK_STALE_MINUTES * MIN) return "stock_unknown";
  if (r.leads_left_capped || r.leads_left >= r.min_unsent) return "stock_ok";
  if (bounce === "unknown") return "bounce_unknown";
  // M1: today's EmailListVerify ceiling for the rule is used.
  if (elvFull) return "elv_ceiling";
  if (ageMs(r.last_started, now) < LA_RULE_COOLDOWN_MIN * MIN) return "cooldown";
  return "queue";
}

/** The minute-cron rule check (task 18). NEVER THROWS. */
export async function evaluateRules(env: Env, now: Date = new Date()): Promise<EvalResult> {
  const out: EvalResult = { ran: false, results: {}, queued: [], bounce: { read: [], failed: [] } };
  if (!laEngineAvailable(env)) return { ...out, skipped: "unavailable" };
  const at = now.toISOString();
  try {
    const sw = await env.DB.prepare("SELECT value FROM sdr_settings WHERE key = ?").bind(LA_ENGINE_KEY).first<{ value: string }>();
    if (sw?.value !== "on") {
      // One statement, only rules not already marked: nothing else runs.
      await env.DB.prepare(`UPDATE lg_la_rules SET last_check_at = ?, last_check_result = 'engine_off'
        WHERE state = 'enabled' AND deleted_at IS NULL AND COALESCE(last_check_result, '') != 'engine_off'`).bind(at).run();
      return { ...out, skipped: "engine_off" };
    }
    const rows = (await env.DB.prepare(RULES_SQL).bind(LA_EVAL_RULES_PER_TICK).all<EvalRow>()).results ?? [];
    const due = new Date(now.getTime() - LA_BOUNCE_REFRESH_MIN * MIN).toISOString();
    const held = (await env.DB.prepare(HELD_SQL).bind(due, LA_EVAL_RULES_PER_TICK).all<BounceTarget>()).results ?? [];
    out.ran = true;
    const failed = await refreshBounce(env, [...rows, ...held], now, out);
    if (!rows.length) {
      if (out.bounce.read.length) console.log(`${LOG} evaluate ${JSON.stringify({ queued: [], bounce: out.bounce })}`);
      return out;
    }
    const loaded = await loadedToday(env, now);
    const elvFull = await elvCeilingHit(env, rows, now);
    const cooldownCut = new Date(now.getTime() - LA_RULE_COOLDOWN_MIN * MIN).toISOString();
    for (const r of rows) {
      let result: CheckResult;
      try {
        const known = !failed.has(r.campaign_id) && ageMs(r.bounce_at, now) <= LA_BOUNCE_STALE_MIN * MIN;
        const bounce = known ? bounceJudgement(r.bounced_24h, r.sent_24h) : "unknown";
        const d = decide(r, now, loaded.get(r.id) ?? 0, bounce, elvFull.has(r.id));
        if (typeof d === "object") {
          const name = r.camp_name ?? r.campaign_name;
          if (d.disable === "bounce_rate") {
            const pct = ((r.bounced_24h ?? 0) / Math.max(1, r.sent_24h ?? 0)) * 100;
            await autoDisableRule(env, { id: r.id, name: r.name, campaign_name: name }, "bounce_rate",
              `${pct.toFixed(1)}% of ${r.sent_24h} sends`, { kind: "bounce", pct }, now);
          } else {
            const text = autoPausedText(r.camp_status as number);
            await autoDisableRule(env, { id: r.id, name: r.name, campaign_name: name }, "campaign_auto_paused", text,
              { kind: "auto_paused", status_text: text }, now);
          }
          result = "auto_disabled";
        } else if (d === "queue") {
          const row = await env.DB.prepare(QUEUE_SQL)
            .bind(engineRunKey(now), r.camp_name ?? r.campaign_name, at, r.id, cooldownCut).first<{ id: number }>();
          if (row) {
            await env.DB.batch([
              env.DB.prepare("UPDATE lg_la_rules SET last_run_id = ? WHERE id = ?").bind(row.id, r.id),
              eventStmt(env, row.id, "created", null,
                { origin: "engine", trigger: "stock_low", stock: r.leads_left, min_unsent: r.min_unsent }, at),
            ]);
            out.queued.push(row.id);
            result = "triggered";
          } else {
            result = "run_active";
          }
        } else {
          result = d;
        }
      } catch (err) {
        console.warn(`${LOG} evaluate_rule_failed ${JSON.stringify({ rule_id: r.id, error: errText(err) })}`);
        continue;
      }
      out.results[r.id] = result;
    }
    const checks = Object.entries(out.results);
    if (checks.length) {
      await env.DB.batch(checks.map(([id, res]) => env.DB.prepare(
        "UPDATE lg_la_rules SET last_check_at = ?, last_check_result = ? WHERE id = ?").bind(at, res, Number(id))));
    }
    if (out.queued.length || out.bounce.read.length) {
      console.log(`${LOG} evaluate ${JSON.stringify({ queued: out.queued, bounce: out.bounce })}`);
    }
  } catch (err) {
    console.warn(`${LOG} evaluate_failed ${JSON.stringify({ error: errText(err) })}`);
  }
  return out;
}
