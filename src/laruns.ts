// Lead Automation run ledger: the ingest route and the run alert (2026-12-04,
// run a629f256, Phase 1 task 3) and the minute sweep (task 4).
//
// WHY this file exists: every lead-load run, whoever ran it, must land in ONE
// ledger (lg_la_runs) exactly once and only move forward, and a failed run
// must reach Slack exactly once. POST /api/ingest/lead-load-run is how the
// leadgen-host loaders report (spec 4.1, contract frozen by plan 3).
//
// Rules:
//  - Bearer LEADGEN_INGEST_TOKEN, timing-safe, decided BEFORE the body is
//    read. Unset secret -> 403 for everything (R-4). The token is never
//    stored or logged (LA-ING-018).
//  - Validation is lacore.validateIngest (values = the 0068 CHECK sets, so a
//    CHECK failure can't happen). A malformed timestamp is never a 4xx.
//  - Forward-only lives in SQL: every UPDATE carries
//    `status NOT IN (terminal)`. A terminal run is never rewritten and a
//    later report answers 200 ignored_terminal (never 4xx, loaders retry).
//  - Snapshot fields (campaign, workspace, brand, source, technologies,
//    countries, reporter, origin, started_at) are written by the first
//    report only. A known campaign_id takes name/workspace/brand from
//    sdr_cold_campaigns, never from the body.
//  - The alert is claimed by `alert_state IS NULL -> 'pending'`
//    (meta.changes === 1), so two racing reports post once. Webhook:
//    SLACK_WEBHOOK_LEAD_AUTOMATION, else _LEAD_GATE, else _URL.
//  - Any D1 error -> 503 lead_automation_unavailable (the loader re-sends
//    the same body; the upsert makes that safe).
//  - Column `trigger` is a keyword: always quoted.

import { postSlackCard } from "./bookingcards";
import { timingSafeEqual } from "./crypto";
import {
  alertWanted,
  clampStartedAt,
  failSlackText,
  laBrandOf,
  LA_COUNTERS,
  LA_TERMINAL_STATUSES,
  partialSlackText,
  techPeriod,
  validateIngest,
  type LaIngest,
} from "./lacore";
import {
  FETCH_BACKOFF_MINUTES, LA_ALERT_MAX_ATTEMPTS, LA_INGEST_MAX_BYTES, LA_RUN_RETENTION_DAYS, LA_SILENT_FAIL_HOURS,
  type Env,
} from "./types";

const LOG = "sdr_lead_automation";
/** Timeline cap per run (spec 5.1); the oldest `reported` events go first. */
export const LA_RUN_EVENTS_MAX = 60;
/** Lease on an alert while one request is posting it (sweep must not race). */
const ALERT_LEASE_MS = 60_000;
const TERMINAL_SQL = `(${LA_TERMINAL_STATUSES.map((s) => `'${s}'`).join(", ")})`;

export type IngestState = "created" | "updated" | "unchanged" | "ignored_terminal";
export type AlertOutcome = "none" | "sent" | "unconfigured" | "retry" | "dead";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function authorized(request: Request, env: Env): boolean {
  const secret = env.LEADGEN_INGEST_TOKEN;
  const header = request.headers.get("Authorization") ?? "";
  if (!secret || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice("Bearer ".length), secret);
}

/** The run-alert webhook by precedence; blank = unset. Never logged. */
export function leadAutomationWebhook(env: Env): string | null {
  for (const v of [env.SLACK_WEBHOOK_LEAD_AUTOMATION, env.SLACK_WEBHOOK_LEAD_GATE, env.SLACK_WEBHOOK_URL]) {
    const url = typeof v === "string" ? v.trim() : "";
    if (url) return url;
  }
  return null;
}

// -- SQL ---------------------------------------------------------------------
// Every run statement binds the same 27 numbered params (runParams):
//  ?1 run_key  ?2 origin  ?3 reporter  ?4 campaign_id  ?5 campaign_name
//  ?6 workspace  ?7 brand  ?8 source  ?9 technologies_json  ?10 countries_json
//  ?11 status  ?12 stage  ?13..?19 counters (LA_COUNTERS order)
//  ?20 filter_json  ?21 failure_code  ?22 failure_reason
//  ?23 started_at  ?24 finished_at  ?25 now  ?26 verify_json  ?27 load_json

const COUNTER_COLS = LA_COUNTERS.join(", ");
const FINISHED_EXPR = `CASE WHEN ?11 IN ${TERMINAL_SQL} THEN ?24 ELSE NULL END`;
/** The stored run already holds exactly what this report says. */
const SAME_EXPR = [
  "status IS ?11", "stage IS ?12",
  ...LA_COUNTERS.map((c, i) => `${c} IS ?${13 + i}`),
  "filter_json IS ?20", "failure_code IS ?21", "failure_reason IS ?22",
  "verify_json IS ?26", "load_json IS ?27",
].join(" AND ");

const INSERT_SQL = `INSERT INTO lg_la_runs (run_key, origin, reporter, "trigger", campaign_id, campaign_name,
  workspace, brand, source, technologies_json, countries_json, status, stage, ${COUNTER_COLS},
  filter_json, failure_code, failure_reason, started_at, heartbeat_at, finished_at, created_at,
  verify_json, load_json)
  VALUES (?1, ?2, ?3, 'external', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
  ?18, ?19, ?20, ?21, ?22, ?23, ?25, ${FINISHED_EXPR}, ?25, ?26, ?27)
  ON CONFLICT (run_key) DO NOTHING RETURNING id`;

const UPDATE_SQL = `UPDATE lg_la_runs SET status = ?11, stage = ?12,
  ${LA_COUNTERS.map((c, i) => `${c} = ?${13 + i}`).join(", ")},
  filter_json = ?20, failure_code = ?21, failure_reason = ?22,
  verify_json = ?26, load_json = ?27, heartbeat_at = ?25, finished_at = ${FINISHED_EXPR}
  WHERE run_key = ?1 AND status NOT IN ${TERMINAL_SQL} AND NOT (${SAME_EXPR}) RETURNING id`;

const TOUCH_SQL = `UPDATE lg_la_runs SET heartbeat_at = ?25
  WHERE run_key = ?1 AND status NOT IN ${TERMINAL_SQL} AND ${SAME_EXPR} RETURNING id`;

/** Highest placeholder is ?27, so it binds every param (D1 refuses extras). */
const READ_SQL = `SELECT id, status, (${SAME_EXPR}) AS same FROM lg_la_runs WHERE run_key = ?1`;

const EVENT_SQL = "INSERT INTO lg_la_run_events (run_id, kind, stage, detail_json, at) VALUES (?, ?, ?, ?, ?)";

/** Keep at most LA_RUN_EVENTS_MAX events: drop the oldest `reported` ones
 *  (created / finished / alert are always kept). MON-UNIT-012. */
const EVENT_CAP_SQL = `DELETE FROM lg_la_run_events WHERE id IN (
  SELECT id FROM lg_la_run_events WHERE run_id = ?1 AND kind = 'reported' ORDER BY id DESC
  LIMIT -1 OFFSET (SELECT MAX(0, ?2 - COUNT(*)) FROM lg_la_run_events WHERE run_id = ?1 AND kind != 'reported'))`;

const CAMPAIGN_SQL = "SELECT name, workspace, brand FROM sdr_cold_campaigns WHERE campaign_id = ?";
const PERIOD_DAY_SQL = "SELECT value FROM sdr_settings WHERE key = 'lead_automation.bw_period_day'";
/** Claims (period, tech, run) once; RETURNING lists only the new claims.
 *  A run is metered when this report or its stored row says builtwith
 *  (a later progress report may omit source, which defaults to other). */
const TECH_CLAIM_SQL = `INSERT INTO lg_la_tech_runs (period_start, tech, run_id)
  SELECT ?1, value, ?2 FROM json_each(?3)
  WHERE ?4 = 'builtwith' OR EXISTS (SELECT 1 FROM lg_la_runs WHERE id = ?2 AND source = 'builtwith')
  ON CONFLICT (period_start, tech, run_id) DO NOTHING RETURNING tech`;
const TECH_SQL = `INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via)
  SELECT ?1, value, ?2, 1, 'reported' FROM json_each(?3) WHERE true
  ON CONFLICT (period_start, tech) DO UPDATE SET calls = calls + 1`;

// -- Ingest ------------------------------------------------------------------

export interface IngestResult { run_id: number; state: IngestState; status: string; alert: AlertOutcome }

/** POST /api/ingest/lead-load-run (spec 4.1). Router block 1, above the
 *  session gate. Never throws. */
export async function handleLeadLoadRunIngest(request: Request, env: Env, now: Date = new Date()): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);
  if (!authorized(request, env)) return json({ ok: false, error: "unauthorized" }, 403);
  const declared = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > LA_INGEST_MAX_BYTES) return json({ ok: false, error: "too_large" }, 413);
  let raw: Uint8Array | null;
  try { raw = await readCapped(request, LA_INGEST_MAX_BYTES); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  if (raw == null) return json({ ok: false, error: "too_large" }, 413);
  let body: unknown;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return json({ ok: false, error: "invalid_json" }, 400); }
  const v = validateIngest(body);
  if (!v.ok) {
    console.warn(`${LOG} ingest_invalid ${JSON.stringify({ field: v.field })}`);
    return json({ ok: false, error: "invalid_run", field: v.field }, 400);
  }
  let r: IngestResult;
  try {
    r = await recordRun(env, v.run, now);
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 160) : "error";
    console.warn(`${LOG} ingest_unavailable ${JSON.stringify({ error: msg })}`);
    return json({ ok: false, error: "lead_automation_unavailable" }, 503);
  }
  console.log(`${LOG} ingest ${JSON.stringify(r)}`);
  return json({ ok: true, ...r });
}

/** The body, or null once more than `max` bytes arrived. Streamed, so a
 *  chunked body with no Content-Length is never buffered past the cap. */
async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

interface Snapshot { campaign_name: string | null; workspace: string | null; brand: string | null }

/** A known campaign wins over the body (LA-ING-011). */
async function campaignSnapshot(env: Env, run: LaIngest): Promise<Snapshot> {
  const body = { campaign_name: run.campaign_name, workspace: run.workspace, brand: run.brand };
  if (!run.campaign_id) return body;
  const row = await env.DB.prepare(CAMPAIGN_SQL).bind(run.campaign_id)
    .first<{ name: string; workspace: string; brand: string }>();
  return row ? { campaign_name: row.name, workspace: row.workspace, brand: laBrandOf(row.brand) } : body;
}

/** Keys sorted so an identical breakdown compares equal in SQL. */
function filterJson(fb: Record<string, number> | null): string | null {
  if (!fb) return null;
  return JSON.stringify(Object.fromEntries(Object.entries(fb).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

function runParams(run: LaIngest, snap: Snapshot, at: string): unknown[] {
  return [
    run.run_key, run.origin, run.reporter, run.campaign_id, snap.campaign_name, snap.workspace, snap.brand,
    run.source, JSON.stringify(run.technologies), JSON.stringify(run.countries), run.status, run.stage,
    ...LA_COUNTERS.map((c) => run.counts[c]),
    filterJson(run.filter_breakdown), run.failure_code, run.failure_reason,
    clampStartedAt(run.started_at, new Date(at)), run.finished_at ?? at, at,
    filterJson(run.verify_breakdown), filterJson(run.load_breakdown),
  ];
}

async function one<T>(env: Env, sql: string, params: unknown[]): Promise<T | null> {
  const res = await env.DB.prepare(sql).bind(...params).all<T>();
  return res.results?.[0] ?? null;
}

const isTerminalStatus = (s: string) => (LA_TERMINAL_STATUSES as readonly string[]).includes(s);

function eventStmt(env: Env, runId: number, kind: string, stage: string | null, detail: unknown, at: string) {
  return env.DB.prepare(EVENT_SQL).bind(runId, kind, stage, JSON.stringify(detail), at);
}

function reportDetail(run: LaIngest): Record<string, unknown> {
  const counts = Object.fromEntries(LA_COUNTERS.filter((c) => run.counts[c] != null).map((c) => [c, run.counts[c]]));
  return { status: run.status, stage: run.stage, counts, ...(run.failure_code ? { failure_code: run.failure_code } : {}) };
}

/** The forward-only upsert, its timeline events, the technology meter and
 *  the alert. Throws only on a D1 error (the route answers 503). */
export async function recordRun(env: Env, run: LaIngest, now: Date): Promise<IngestResult> {
  const at = now.toISOString();
  const params = runParams(run, await campaignSnapshot(env, run), at);
  const terminal = isTerminalStatus(run.status);
  let state: IngestState;
  let runId: number;
  let status: string = run.status;

  const ins = await one<{ id: number }>(env, INSERT_SQL, params);
  if (ins) {
    state = "created";
    runId = ins.id;
    const evs = [eventStmt(env, runId, "created", run.stage, { reporter: run.reporter, ...reportDetail(run) }, at)];
    if (terminal) evs.push(eventStmt(env, runId, "finished", run.stage, reportDetail(run), at));
    await env.DB.batch(evs);
  } else {
    const upd = await one<{ id: number }>(env, UPDATE_SQL, params);
    if (upd) {
      state = "updated";
      runId = upd.id;
      await env.DB.batch([
        eventStmt(env, runId, terminal ? "finished" : "reported", run.stage, reportDetail(run), at),
        env.DB.prepare(EVENT_CAP_SQL).bind(runId, LA_RUN_EVENTS_MAX),
      ]);
    } else {
      const touched = await one<{ id: number }>(env, TOUCH_SQL, params);
      if (touched) {
        state = "unchanged";
        runId = touched.id;
      } else {
        const row = await one<{ id: number; status: string; same: number }>(env, READ_SQL, params);
        // Not terminal here = a concurrent report changed the row between
        // our statements: 503 and the loader's re-send settles it.
        if (!row || !isTerminalStatus(row.status)) throw new Error("run_changed_concurrently");
        runId = row.id;
        status = row.status;
        // A terminal run is never touched. An exact re-send of it is
        // "unchanged"; anything else is ignored_terminal (LA-ING-009).
        state = row.same ? "unchanged" : "ignored_terminal";
      }
    }
  }
  if (state !== "ignored_terminal") await meterTechnologies(env, run, runId, now);
  const wantAlert = (state === "created" || state === "updated") && alertWanted(run.status, run.failure_code);
  const alert = wantAlert ? await claimAndSendAlert(env, runId, now) : "none";
  return { run_id: runId, state, status, alert };
}

/** BuiltWith reports feed the technology-slot meter (LA-ING-017, P1-7): one
 *  row per technology per period, `calls` + 1 for each run that uses it.
 *  Any report of a run can carry technologies (not only its first); each
 *  (run, tech, period) is counted once. A meter error never fails the ingest. */
async function meterTechnologies(env: Env, run: LaIngest, runId: number, now: Date): Promise<void> {
  if (run.technologies.length === 0) return;
  try {
    const day = await env.DB.prepare(PERIOD_DAY_SQL).first<{ value: string }>();
    const { period_start } = techPeriod(now, day?.value);
    const fresh = (await env.DB.prepare(TECH_CLAIM_SQL)
      .bind(period_start, runId, JSON.stringify(run.technologies), run.source).all<{ tech: string }>()).results ?? [];
    if (fresh.length === 0) return;
    await env.DB.prepare(TECH_SQL).bind(period_start, now.toISOString(), JSON.stringify(fresh.map((r) => r.tech))).run();
  } catch (err) {
    console.warn(`${LOG} tech_meter_failed ${err instanceof Error ? err.message.slice(0, 160) : "error"}`);
  }
}

// -- Alert (spec 6.4) ----------------------------------------------------------

const CLAIM_SQL = `UPDATE lg_la_runs SET alert_state = 'pending', alert_claimed_until = ?2
  WHERE id = ?1 AND alert_state IS NULL
    AND (status = 'failed' OR (status = 'partial' AND failure_code IS NOT NULL))`;

const ALERT_ROW_SQL = `SELECT id, origin, reporter, campaign_name, status, stage, failure_code, failure_reason,
  ${COUNTER_COLS}, alert_attempts, (SELECT name FROM lg_la_rules WHERE lg_la_rules.id = lg_la_runs.rule_id) AS rule_name
  FROM lg_la_runs WHERE id = ? AND alert_state = 'pending'`;

const SETTLE_SQL = `UPDATE lg_la_runs SET alert_state = ?2, alert_attempts = ?3, alert_claimed_until = ?4
  WHERE id = ?1 AND alert_state = 'pending'`;

type AlertRow = Record<string, unknown> & {
  id: number; origin: string; reporter: string | null; campaign_name: string | null; status: string;
  stage: string | null; failure_code: string | null; failure_reason: string | null; alert_attempts: number;
  rule_name: string | null;
};

/** Claim the run's one alert (changes === 1) and post it. A lost claim
 *  (another report or the sweep has it) answers "none". Never throws. */
async function claimAndSendAlert(env: Env, runId: number, now: Date): Promise<AlertOutcome> {
  try {
    const lease = new Date(now.getTime() + ALERT_LEASE_MS).toISOString();
    const claim = await env.DB.prepare(CLAIM_SQL).bind(runId, lease).run();
    if (claim.meta.changes !== 1) return "none";
    return await deliverRunAlert(env, runId, now);
  } catch (err) {
    console.warn(`${LOG} alert_failed ${JSON.stringify({ run_id: runId, error: err instanceof Error ? err.message.slice(0, 160) : "error" })}`);
    return "retry";
  }
}

/** Post the Slack text of a run whose alert_state is 'pending' and settle it:
 *  sent | dead (403/404/410, or the LA_ALERT_MAX_ATTEMPTS-th failure) |
 *  unconfigured (no webhook, never retried) | pending + back-off (retry).
 *  Used by the ingest and by the minute sweep. Throws only on D1 errors. */
export async function deliverRunAlert(env: Env, runId: number, now: Date): Promise<AlertOutcome> {
  const row = await env.DB.prepare(ALERT_ROW_SQL).bind(runId).first<AlertRow>();
  if (!row) return "none";
  const at = now.toISOString();
  const url = leadAutomationWebhook(env);
  let outcome: AlertOutcome;
  let attempts = row.alert_attempts;
  let next: string | null = null;
  let http = 0;
  if (!url) {
    outcome = "unconfigured";
    console.warn(`${LOG} alert_unconfigured ${JSON.stringify({ run_id: runId })}`);
  } else {
    const slackRun = {
      id: row.id, origin: row.origin, reporter: row.reporter, rule_name: row.rule_name, campaign_name: row.campaign_name,
      stage: row.stage, failure_code: row.failure_code, failure_reason: row.failure_reason,
      counts: Object.fromEntries(LA_COUNTERS.map((c) => [c, (row[c] as number | null) ?? null])),
    };
    const text = row.status === "partial" ? partialSlackText(slackRun, env.APP_BASE_URL) : failSlackText(slackRun, env.APP_BASE_URL);
    const res = await postSlackCard(url, text);
    http = res.status;
    attempts += 1;
    if (res.ok) outcome = "sent";
    else if (res.dead || attempts >= LA_ALERT_MAX_ATTEMPTS) outcome = "dead";
    else {
      outcome = "retry";
      const mins = FETCH_BACKOFF_MINUTES[Math.min(attempts - 1, FETCH_BACKOFF_MINUTES.length - 1)];
      next = new Date(now.getTime() + mins * 60_000).toISOString();
    }
  }
  const stored = outcome === "retry" ? "pending" : outcome;
  await env.DB.batch([
    env.DB.prepare(SETTLE_SQL).bind(runId, stored, attempts, next),
    eventStmt(env, runId, "alert", null, { result: outcome, http, attempts }, at),
  ]);
  console.log(`${LOG} alert ${JSON.stringify({ run_id: runId, result: outcome, http, attempts })}`);
  return outcome;
}

// -- Rule auto-disable card (TASK-004-026 m5) ----------------------------------
// lastate.autoDisableRule stores the card on the rule (alert_text) with
// alert_state 'pending' in the disabling UPDATE. Delivery and retries follow
// the run-alert rules above: sent | dead (403/404/410 or the
// LA_ALERT_MAX_ATTEMPTS-th failure) | pending + FETCH_BACKOFF_MINUTES.

const RULE_ALERT_SQL = "SELECT alert_text, alert_attempts FROM lg_la_rules WHERE id = ? AND alert_state = 'pending'";
const RULE_SETTLE_SQL = `UPDATE lg_la_rules SET alert_state = ?2, alert_attempts = ?3, alert_claimed_until = ?4
  WHERE id = ?1 AND alert_state = 'pending'`;
const DUE_RULE_ALERTS_SQL = `SELECT id FROM lg_la_rules WHERE alert_state = 'pending'
  AND (alert_claimed_until IS NULL OR alert_claimed_until <= ?1) ORDER BY alert_claimed_until, id LIMIT ?2`;
const RULE_RELEASE_SQL = `UPDATE lg_la_rules SET alert_claimed_until = ?3 WHERE id = ?1
  AND alert_state = 'pending' AND (alert_claimed_until IS NULL OR alert_claimed_until <= ?2)`;

/** Post a rule's pending auto-disable card and settle it. Throws only on D1 errors. */
export async function deliverRuleAlert(env: Env, ruleId: number, now: Date): Promise<AlertOutcome> {
  const row = await env.DB.prepare(RULE_ALERT_SQL).bind(ruleId).first<{ alert_text: string | null; alert_attempts: number }>();
  if (!row) return "none";
  const url = leadAutomationWebhook(env);
  let outcome: AlertOutcome;
  let attempts = row.alert_attempts;
  let next: string | null = null;
  let http = 0;
  if (!url) outcome = "unconfigured";
  else {
    const res = await postSlackCard(url, row.alert_text ?? "");
    http = res.status;
    attempts += 1;
    if (res.ok) outcome = "sent";
    else if (res.dead || attempts >= LA_ALERT_MAX_ATTEMPTS) outcome = "dead";
    else {
      outcome = "retry";
      const mins = FETCH_BACKOFF_MINUTES[Math.min(attempts - 1, FETCH_BACKOFF_MINUTES.length - 1)];
      next = new Date(now.getTime() + mins * 60_000).toISOString();
    }
  }
  await env.DB.prepare(RULE_SETTLE_SQL).bind(ruleId, outcome === "retry" ? "pending" : outcome, attempts, next).run();
  console.log(`${LOG} rule_alert ${JSON.stringify({ rule_id: ruleId, result: outcome, http, attempts })}`);
  return outcome;
}

// -- Minute sweep (spec 8.4, P1-4) --------------------------------------------
// Three independent passes, each in its own try/catch so one broken pass
// does not cost the others their minute. Never throws (cron rule).
//  1. Silent: a running non-engine run with no report for
//     LA_SILENT_FAIL_HOURS -> failed / reporter_silent, alert pending and due
//     now. Guard in the UPDATE's WHERE, so a report racing it wins or loses
//     cleanly (a later report then answers ignored_terminal).
//  2. Alerts: <= LA_SWEEP_ALERTS_PER_TICK pending alerts whose lease ran out,
//     re-leased one by one (changes === 1) then deliverRunAlert (back-off,
//     dead after LA_ALERT_MAX_ATTEMPTS or on 403/404/410).
//  3. Prune: terminal runs started more than LA_RUN_RETENTION_DAYS ago and
//     their events. A non-terminal run is never pruned.

/** Slack posts per tick at most (spec 8.4: "<= 5 rows"). */
export const LA_SWEEP_ALERTS_PER_TICK = 5;
/** Runs settled reporter_silent per tick at most (bounds D1 work). */
export const LA_SWEEP_SILENT_PER_TICK = 20;
/** Runs pruned per tick at most; a backlog drains over later ticks. */
export const LA_PRUNE_PER_TICK = 200;

const SILENT_SQL = `UPDATE lg_la_runs SET status = 'failed', failure_code = 'reporter_silent',
  finished_at = ?2, alert_state = CASE WHEN alert_state IS NULL THEN 'pending' ELSE alert_state END,
  alert_claimed_until = CASE WHEN alert_state IS NULL THEN ?2 ELSE alert_claimed_until END
  WHERE id IN (SELECT id FROM lg_la_runs WHERE status = 'running' AND origin != 'engine'
    AND COALESCE(heartbeat_at, started_at) <= ?1 ORDER BY id LIMIT ?3)
  AND status = 'running' AND origin != 'engine' AND COALESCE(heartbeat_at, started_at) <= ?1
  RETURNING id, stage`;

const DUE_ALERTS_SQL = `SELECT id FROM lg_la_runs WHERE alert_state = 'pending'
  AND (alert_claimed_until IS NULL OR alert_claimed_until <= ?1)
  ORDER BY alert_claimed_until, id LIMIT ?2`;

const RELEASE_SQL = `UPDATE lg_la_runs SET alert_claimed_until = ?3 WHERE id = ?1
  AND alert_state = 'pending' AND (alert_claimed_until IS NULL OR alert_claimed_until <= ?2)`;

const PRUNE_IDS = `SELECT id FROM lg_la_runs WHERE started_at < ?1 AND status IN ${TERMINAL_SQL}
  ORDER BY started_at, id LIMIT ?2`;
const PRUNE_EVENTS_SQL = `DELETE FROM lg_la_run_events WHERE run_id IN (${PRUNE_IDS})`;
const PRUNE_TECH_RUNS_SQL = `DELETE FROM lg_la_tech_runs WHERE run_id IN (${PRUNE_IDS})`;
const PRUNE_RUNS_SQL = `DELETE FROM lg_la_runs WHERE id IN (${PRUNE_IDS})`;

export interface SweepResult { silenced: number; alerts: Record<string, number>; pruned: number }

const errText = (err: unknown) => (err instanceof Error ? err.message.slice(0, 160) : "error");

/** The minute-cron sweep. Registered in scheduled() with its own waitUntil
 *  before fleet sampling. Never throws; each failing pass is logged under
 *  the feature tag (LA-SW-005). */
export async function runLeadAutomationSweep(env: Env, now: Date = new Date()): Promise<SweepResult> {
  const out: SweepResult = { silenced: 0, alerts: {}, pruned: 0 };
  const at = now.toISOString();
  try {
    const cutoff = new Date(now.getTime() - LA_SILENT_FAIL_HOURS * 3_600_000).toISOString();
    const res = await env.DB.prepare(SILENT_SQL).bind(cutoff, at, LA_SWEEP_SILENT_PER_TICK)
      .all<{ id: number; stage: string | null }>();
    const settled = res.results ?? [];
    out.silenced = settled.length;
    if (settled.length) {
      await env.DB.batch(settled.map((r) =>
        eventStmt(env, r.id, "finished", r.stage, { status: "failed", failure_code: "reporter_silent" }, at)));
    }
  } catch (err) {
    console.warn(`${LOG} sweep_silent_failed ${JSON.stringify({ error: errText(err) })}`);
  }
  try {
    const due = await env.DB.prepare(DUE_ALERTS_SQL).bind(at, LA_SWEEP_ALERTS_PER_TICK).all<{ id: number }>();
    const lease = new Date(now.getTime() + ALERT_LEASE_MS).toISOString();
    for (const { id } of due.results ?? []) {
      const claim = await env.DB.prepare(RELEASE_SQL).bind(id, at, lease).run();
      if (claim.meta.changes !== 1) continue;
      const r = await deliverRunAlert(env, id, now);
      out.alerts[r] = (out.alerts[r] ?? 0) + 1;
    }
  } catch (err) {
    console.warn(`${LOG} sweep_alerts_failed ${JSON.stringify({ error: errText(err) })}`);
  }
  try {
    // m5: auto-disable cards whose post failed (same ladder as run alerts).
    const due = await env.DB.prepare(DUE_RULE_ALERTS_SQL).bind(at, LA_SWEEP_ALERTS_PER_TICK).all<{ id: number }>();
    const lease = new Date(now.getTime() + ALERT_LEASE_MS).toISOString();
    for (const { id } of due.results ?? []) {
      const claim = await env.DB.prepare(RULE_RELEASE_SQL).bind(id, at, lease).run();
      if (claim.meta.changes !== 1) continue;
      const r = await deliverRuleAlert(env, id, now);
      out.alerts[`rule_${r}`] = (out.alerts[`rule_${r}`] ?? 0) + 1;
    }
  } catch (err) {
    console.warn(`${LOG} sweep_rule_alerts_failed ${JSON.stringify({ error: errText(err) })}`);
  }
  try {
    const cutoff = new Date(now.getTime() - LA_RUN_RETENTION_DAYS * 86_400_000).toISOString();
    const [, , runs] = await env.DB.batch([
      env.DB.prepare(PRUNE_EVENTS_SQL).bind(cutoff, LA_PRUNE_PER_TICK),
      env.DB.prepare(PRUNE_TECH_RUNS_SQL).bind(cutoff, LA_PRUNE_PER_TICK),
      env.DB.prepare(PRUNE_RUNS_SQL).bind(cutoff, LA_PRUNE_PER_TICK),
    ]);
    out.pruned = runs.meta.changes ?? 0;
  } catch (err) {
    console.warn(`${LOG} sweep_prune_failed ${JSON.stringify({ error: errText(err) })}`);
  }
  if (out.silenced || out.pruned || Object.keys(out.alerts).length) {
    console.log(`${LOG} sweep ${JSON.stringify(out)}`);
  }
  return out;
}
