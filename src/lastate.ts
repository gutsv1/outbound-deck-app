// Lead Automation engine run state (2026-12-04, run a629f256, Phase 2 task 18).
//
// WHY this file exists: an engine run is worked across many minute ticks
// and Worker invocations. Exactly one tick may work a run at a time, a run
// only ever moves forward, and a crashed tick must leave the run either
// resumable or cleanly failed -- never stuck, never worked twice. Every
// write that changes a run goes through the primitives below so those
// properties live in one place.
//
// Rules:
//  - Forward-only in SQL: every status write carries
//    `status IN fromStatusesSql(to)`, derived from lacore.canMove (code
//    review nit 9). A terminal run is never rewritten; running never goes
//    back to queued.
//  - The lease is the claim primitive: claimRun is one compare-and-swap
//    UPDATE (meta via RETURNING). Every later write of that tick also
//    requires `lease_until = <our token>`, so a tick whose lease expired
//    (and was reclaimed) cannot write over the new owner.
//  - A lease that expired without a release = the tick crashed: the
//    reclaim counts it as an attempt; LA_STAGE_MAX_ATTEMPTS of them fail
//    the run internal_error instead of looping forever.
//  - Retryable errors climb FETCH_BACKOFF_MINUTES up to
//    LA_STAGE_MAX_ATTEMPTS, then fail with the same code.
//  - A failed run claims its Slack alert in the same UPDATE and posts it
//    at once (the minute sweep retries it). A failed run, or a done /
//    partial run that loaded nothing (TASK-004-026 M1), counts toward the
//    rule's consecutive failures; one that loaded something resets them;
//    skipped is neutral. Settled in the terminal write's batch. The third
//    failure auto-disables the rule.
//  - Auto-disable: one guarded UPDATE (state = 'enabled') + its rule-log
//    row (actor system) in one batch; the Slack card is posted only when
//    this call made the change, so many evaluations alert once.
//  - Never logs a secret. failure_reason is redacted and <= 500 chars.

import {
  alertWanted, autoDisableSlackText, canMove, LA_FAILURE_REASON_MAX, LA_STATUSES, redactSecrets,
  type LaDisableCause, type LaStage, type LaStatus,
} from "./lacore";
import { deliverRuleAlert, deliverRunAlert, leadAutomationWebhook } from "./laruns";
import type { DnsBudget } from "./mhdns";
import type { SiteBudget } from "./sitelang";
import {
  FETCH_BACKOFF_MINUTES, LA_ADOPT_MAX_AGE_DAYS, LA_ENGINE_LEASE_MS, LA_MAX_CONSECUTIVE_FAILURES, LA_STAGE_MAX_ATTEMPTS, type Env,
} from "./types";

const LOG = "sdr_lead_automation";
const EVENT_SQL = "INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) VALUES (?, ?, ?, ?, ?)";
/** Alert lease while this tick posts it (the sweep must not race). */
const ALERT_LEASE_MS = 60_000;

/** SQL list of every status that may move to `to` (lacore.canMove). */
export function fromStatusesSql(to: LaStatus): string {
  return `(${LA_STATUSES.filter((s) => canMove(s, to)).map((s) => `'${s}'`).join(", ")})`;
}
export const OPEN_STATUSES_SQL = "('queued', 'running')";

export const errText = (err: unknown): string =>
  redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200);

/** Upstream budgets of ONE minute tick, shared by every run it works
 *  (R-9): MX lookups (LA_DNS_LOOKUPS_PER_TICK), homepage probes
 *  (LA_SITE_PROBES_PER_TICK). */
export interface TickCtx { dns: DnsBudget; site: SiteBudget }

/** The engine's view of one lg_la_runs row. */
export interface EngineRun {
  id: number; run_key: string; trigger: string; rule_id: number | null; campaign_id: string | null;
  campaign_name: string | null; workspace: string | null; brand: string | null; technologies_json: string;
  countries_json: string; status: LaStatus; stage: LaStage | null; goal: number | null; attempts: number;
  cursor_json: string | null; stock_before: number | null; started_at: string | null; lease_until: string | null;
}
export const RUN_COLS = `id, run_key, "trigger", rule_id, campaign_id, campaign_name, workspace, brand,
  technologies_json, countries_json, status, stage, goal, attempts, cursor_json, stock_before, started_at, lease_until`;

/** The tick's hold on one run. `token` is the lease_until value this tick
 *  wrote; every write of the tick is conditioned on it. */
export class Lease {
  lost = false;
  constructor(private env: Env, readonly runId: number, public token: string) {}

  /** Push the lease (and the heartbeat) forward. false = the lease is gone
   *  (expired and reclaimed, or the run was settled): stop working. */
  async renew(now: Date = new Date()): Promise<boolean> {
    if (this.lost) return false;
    const next = new Date(Math.max(now.getTime() + LA_ENGINE_LEASE_MS, Date.parse(this.token) + 1)).toISOString();
    const res = await this.env.DB.prepare(`UPDATE lg_la_runs SET lease_until = ?3, heartbeat_at = ?4
      WHERE id = ?1 AND lease_until = ?2 AND status = 'running'`).bind(this.runId, this.token, next, now.toISOString()).run();
    if (res.meta.changes === 1) this.token = next;
    else this.lost = true;
    return !this.lost;
  }

  /** Give the run back without changing it (next tick may take it). */
  async release(): Promise<void> {
    if (this.lost) return;
    await this.env.DB.prepare("UPDATE lg_la_runs SET lease_until = NULL WHERE id = ? AND lease_until = ?")
      .bind(this.runId, this.token).run();
    this.lost = true;
  }
}

export interface Claimed { run: EngineRun; lease: Lease; wasQueued: boolean; crashed: boolean }

/** Compare-and-swap claim of a due run (queued, or running with no live
 *  lease). `seen` = status + lease_until as read by the due query, so the
 *  previous values are known exactly. queued -> running/preflight. An
 *  expired (never released) lease counts as one attempt. null = lost. */
export async function claimRun(
  env: Env, seen: { id: number; status: string; lease_until: string | null }, now: Date,
): Promise<Claimed | null> {
  const at = now.toISOString();
  const token = new Date(now.getTime() + LA_ENGINE_LEASE_MS).toISOString();
  const run = await env.DB.prepare(`UPDATE lg_la_runs SET status = 'running', stage = COALESCE(stage, 'preflight'),
    lease_until = ?2, heartbeat_at = ?3, attempts = attempts + CASE WHEN lease_until IS NOT NULL THEN 1 ELSE 0 END
    WHERE id = ?1 AND origin = 'engine' AND status IN ${fromStatusesSql("running")} AND status = ?4
    AND COALESCE(lease_until, '') = ?5 AND (lease_until IS NULL OR lease_until < ?3)
    AND (next_attempt_at IS NULL OR next_attempt_at <= ?3)
    RETURNING ${RUN_COLS}`).bind(seen.id, token, at, seen.status, seen.lease_until ?? "").first<EngineRun>();
  if (!run) return null;
  return { run, lease: new Lease(env, run.id, token), wasQueued: seen.status === "queued", crashed: seen.lease_until != null };
}

export function eventStmt(env: Env, runId: number, kind: string, stage: string | null, detail: unknown, at: string) {
  return env.DB.prepare(EVENT_SQL).bind(runId, kind, stage, JSON.stringify(detail ?? {}), at);
}

type Sets = Record<string, string | number | null>;
/** `col = ?` pairs for caller-named run columns (never user input). */
/** `first` = the number of the first bind (callers using ?N params name
 *  theirs first, so the extra columns never collide with them). */
function setSql(sets: Sets, first?: number): { sql: string; binds: (string | number | null)[] } {
  const cols = Object.keys(sets);
  for (const c of cols) if (!/^[a-z_0-9]+$/.test(c)) throw new Error(`bad column ${c}`);
  const p = (i: number) => (first == null ? "?" : `?${first + i}`);
  return { sql: cols.map((c, i) => `, ${c} = ${p(i)}`).join(""), binds: cols.map((c) => sets[c]) };
}

/** running/<stage> -> running/<to>: attempts reset, due now, lease given
 *  back, one `stage` event. false = the lease was lost (nothing written). */
export async function advanceStage(
  env: Env, lease: Lease, run: EngineRun, to: LaStage, sets: Sets, text: string, now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const s = setSql(sets);
  const res = await env.DB.prepare(`UPDATE lg_la_runs SET stage = ?, attempts = 0, next_attempt_at = ?, lease_until = NULL,
    heartbeat_at = ?${s.sql} WHERE id = ? AND lease_until = ? AND status IN ${fromStatusesSql("running")}`)
    .bind(to, at, at, ...s.binds, run.id, lease.token).run();
  if (res.meta.changes !== 1) { lease.lost = true; return false; }
  lease.lost = true;
  await eventStmt(env, run.id, "stage", to, { stage: to, text }, at).run();
  return true;
}

/** A retryable error: same stage again after the FETCH_BACKOFF_MINUTES
 *  step; the LA_STAGE_MAX_ATTEMPTS-th failure fails the run with `code`. */
export async function retryRun(
  env: Env, lease: Lease, run: EngineRun, code: string, reason: string | null, now: Date,
): Promise<"retry" | "failed" | "lost"> {
  const attempts = run.attempts + 1;
  if (attempts >= LA_STAGE_MAX_ATTEMPTS) {
    return (await finishRun(env, lease, run, "failed", code, reason, now)) ? "failed" : "lost";
  }
  const at = now.toISOString();
  const mins = FETCH_BACKOFF_MINUTES[Math.min(attempts - 1, FETCH_BACKOFF_MINUTES.length - 1)];
  const due = new Date(now.getTime() + mins * 60_000).toISOString();
  const res = await env.DB.prepare(`UPDATE lg_la_runs SET attempts = ?, next_attempt_at = ?, lease_until = NULL,
    heartbeat_at = ? WHERE id = ? AND lease_until = ? AND status IN ${fromStatusesSql("running")}`)
    .bind(attempts, due, at, run.id, lease.token).run();
  lease.lost = true;
  if (res.meta.changes !== 1) return "lost";
  await eventStmt(env, run.id, "retry", run.stage, { code, attempt: attempts, ...(reason ? { reason: clip(reason) } : {}) }, at).run();
  return "retry";
}

const clip = (s: string | null | undefined): string | null =>
  s == null || s.trim() === "" ? null : redactSecrets(s).slice(0, LA_FAILURE_REASON_MAX);

/** M1 + m6: the rule's failure streak, settled in the SAME
 *  batch as the terminal write (a D1 error can no longer lose a count).
 *  failed, or done / partial that loaded nothing (every lead skipped or
 *  excluded) -> + 1; done / partial that loaded something -> 0; skipped is
 *  neutral. Runs only when the terminal write landed (finished_at = ?4).
 *  ?1 rule, ?2 run, ?3 status, ?4 finished_at. */
const STREAK_SQL = `UPDATE lg_la_rules SET consecutive_failures = CASE
    WHEN ?3 = 'failed' OR COALESCE((SELECT loaded FROM lg_la_runs WHERE id = ?2), 0) = 0 THEN consecutive_failures + 1
    ELSE 0 END
  WHERE id = ?1 AND ?3 IN ('done', 'partial', 'failed')
  AND EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?2 AND status = ?3 AND finished_at = ?4 AND lease_until IS NULL)
  RETURNING id, name, campaign_name, state, consecutive_failures`;
/** TASK-004-027: a run that ends failed / skipped lets go of what it did
 *  not use, in the SAME batch as the terminal write (runs only when it
 *  landed: ?2 status, ?4 finished_at). Its candidates, and verified leads
 *  the next run cannot adopt (laadopt: no rule, no verified_at, or older
 *  than LA_ADOPT_MAX_AGE_DAYS, cut ?3), become excluded run_ended, so the
 *  live-domain index no longer holds those domains. Verified leads that
 *  can still be adopted stay verified (ENG-INT-039). queued rows are left
 *  alone (a chunk may have reached Instantly). ?1 run. */
const RELEASE_STATUSES: readonly string[] = ["failed", "skipped"];
const ENDED_SQL = `EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?1 AND status = ?2 AND finished_at = ?4 AND lease_until IS NULL)`;
const RELEASE_LEADS_SQL = `UPDATE lg_la_leads SET state = 'excluded', exclude_reason = 'run_ended'
  WHERE run_id = ?1 AND (state = 'candidate'
    OR (state = 'verified' AND (rule_id IS NULL OR verified_at IS NULL OR verified_at < ?3)))
  AND ${ENDED_SQL}`;
/** ...and, when that released anything, the BuiltWith pages it pulled go
 *  back to the rule (0072 held_run_id / held_from_offset, written by
 *  lapull), so the next run of the rule pulls those domains again instead
 *  of skipping past them. A run that stored nothing (source_exhausted,
 *  no_eligible_leads) leaves its cursors exhausted. Runs after
 *  RELEASE_LEADS_SQL in the same batch. */
const RELEASE_CURSORS_SQL = `UPDATE lg_la_cursors SET next_offset = held_from_offset, exhausted_at = NULL,
  held_run_id = NULL, held_from_offset = NULL, updated_at = ?4
  WHERE held_run_id = ?1 AND rule_id = (SELECT rule_id FROM lg_la_runs WHERE id = ?1)
  AND EXISTS (SELECT 1 FROM lg_la_leads WHERE run_id = ?1 AND state = 'excluded' AND exclude_reason = 'run_ended')
  AND ${ENDED_SQL}`;

type StreakRow = { id: number; name: string; campaign_name: string | null; state: string; consecutive_failures: number };

/** running -> terminal, guarded by the lease and the forward-only list.
 *  A failed run (or partial with a code) claims its alert in the same
 *  UPDATE and posts it now. The rule's failure streak moves in the same
 *  batch; the LA_MAX_CONSECUTIVE_FAILURES-th failure auto-disables it.
 *  `detail` is merged into the `finished` event (e.g. loading's counts).
 *  false = the lease was lost and nothing was written. */
export async function finishRun(
  env: Env, lease: Lease, run: EngineRun, status: LaStatus, code: string | null, reason: string | null, now: Date,
  sets: Sets = {}, detail: Record<string, unknown> = {},
): Promise<boolean> {
  const at = now.toISOString();
  const alert = alertWanted(status, code) ? 1 : 0;
  const alertLease = new Date(now.getTime() + ALERT_LEASE_MS).toISOString();
  const s = setSql(sets, 9);
  const stmts = [env.DB.prepare(`UPDATE lg_la_runs SET status = ?2, failure_code = ?3, failure_reason = ?4,
    finished_at = ?5, heartbeat_at = ?5, lease_until = NULL, next_attempt_at = NULL,
    alert_state = CASE WHEN ?6 = 1 AND alert_state IS NULL THEN 'pending' ELSE alert_state END,
    alert_claimed_until = CASE WHEN ?6 = 1 AND alert_state IS NULL THEN ?7 ELSE alert_claimed_until END${s.sql}
    WHERE id = ?1 AND lease_until = ?8 AND status IN ${fromStatusesSql(status)} RETURNING alert_state`)
    .bind(run.id, status, code, clip(reason), at, alert, alertLease, lease.token, ...s.binds)];
  if (run.rule_id != null) stmts.push(env.DB.prepare(STREAK_SQL).bind(run.rule_id, run.id, status, at));
  const streakAt = stmts.length - 1;
  if (RELEASE_STATUSES.includes(status)) {
    const cut = new Date(now.getTime() - LA_ADOPT_MAX_AGE_DAYS * 86_400_000).toISOString();
    stmts.push(env.DB.prepare(RELEASE_LEADS_SQL).bind(run.id, status, cut, at),
      env.DB.prepare(RELEASE_CURSORS_SQL).bind(run.id, status, cut, at));
  }
  const res = await env.DB.batch<Record<string, unknown>>(stmts);
  const upd = res[0];
  const streak = run.rule_id != null ? res[streakAt] : undefined;
  lease.lost = true;
  const row = upd.results?.[0] as { alert_state: string | null } | undefined;
  if (!row) return false;
  await eventStmt(env, run.id, "finished", run.stage, { ...detail, status, ...(code ? { failure_code: code } : {}) }, at).run();
  console.log(`${LOG} engine_finished ${JSON.stringify({ run_id: run.id, status, code })}`);
  const r = streak?.results?.[0] as StreakRow | undefined;
  if (r && r.state === "enabled" && r.consecutive_failures >= LA_MAX_CONSECUTIVE_FAILURES) {
    try {
      await autoDisableRule(env, r, "consecutive_failures", code,
        { kind: "failures", count: r.consecutive_failures, code }, now);
    } catch (err) {
      console.warn(`${LOG} rule_settle_failed ${JSON.stringify({ run_id: run.id, error: errText(err) })}`);
    }
  }
  if (alert && row.alert_state === "pending") {
    try {
      await deliverRunAlert(env, run.id, now);
    } catch (err) {
      console.warn(`${LOG} alert_failed ${JSON.stringify({ run_id: run.id, error: errText(err) })}`);
    }
  }
  return true;
}

export type LaDisableReason = "campaign_auto_paused" | "bounce_rate" | "consecutive_failures";

/** enabled -> auto_disabled (spec 7.2). One batch: the guarded UPDATE
 *  (only an enabled, live rule moves) and its lg_la_rule_log row (actor
 *  system), which is written only when that UPDATE landed. The Slack card
 *  goes out only then, so a rule is announced once however many
 *  evaluations see the cause. m5: the card is stored on the
 *  rule with alert_state 'pending' in that same UPDATE and posted through
 *  laruns.deliverRuleAlert, so a failed post is retried by the minute sweep
 *  on the run-alert ladder. true = this call disabled it. */
export async function autoDisableRule(
  env: Env, rule: { id: number; name: string; campaign_name: string | null }, reason: LaDisableReason,
  detail: string | null, cause: LaDisableCause, now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const det = detail ? redactSecrets(detail).slice(0, 200) : null;
  const log = JSON.stringify({
    before: { state: "enabled" }, after: { state: "auto_disabled", disabled_reason: reason, disabled_detail: det },
  });
  const url = leadAutomationWebhook(env);
  const card = autoDisableSlackText({ rule_name: rule.name, campaign_name: rule.campaign_name, cause }, env.APP_BASE_URL);
  const alertLease = new Date(now.getTime() + ALERT_LEASE_MS).toISOString();
  const [upd] = await env.DB.batch([
    env.DB.prepare(`UPDATE lg_la_rules SET state = 'auto_disabled', disabled_reason = ?2, disabled_detail = ?3,
      updated_by = 'system', updated_at = ?4, alert_state = ?5, alert_attempts = 0, alert_claimed_until = ?6, alert_text = ?7
      WHERE id = ?1 AND state = 'enabled' AND deleted_at IS NULL`)
      .bind(rule.id, reason, det, at, url ? "pending" : "unconfigured", url ? alertLease : null, card),
    env.DB.prepare(`INSERT INTO lg_la_rule_log (rule_id, actor, action, detail_json, at)
      SELECT ?1, 'system', 'auto_disable', ?2, ?3
      WHERE EXISTS (SELECT 1 FROM lg_la_rules WHERE id = ?1 AND state = 'auto_disabled' AND disabled_reason = ?4
        AND updated_by = 'system' AND updated_at = ?3)
      AND NOT EXISTS (SELECT 1 FROM lg_la_rule_log WHERE rule_id = ?1 AND action = 'auto_disable' AND at = ?3)`)
      .bind(rule.id, log, at, reason),
  ]);
  if ((upd.meta.changes ?? 0) !== 1) return false;
  console.log(`${LOG} rule_auto_disabled ${JSON.stringify({ rule_id: rule.id, reason })}`);
  if (!url) {
    console.warn(`${LOG} rule_alert_unconfigured ${JSON.stringify({ rule_id: rule.id })}`);
    return true;
  }
  try {
    await deliverRuleAlert(env, rule.id, now);
  } catch (err) {
    console.warn(`${LOG} rule_alert_failed ${JSON.stringify({ rule_id: rule.id, error: errText(err) })}`);
  }
  return true;
}
