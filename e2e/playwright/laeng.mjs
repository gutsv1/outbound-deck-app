// Lead Automation ENGINE E2E helpers (leadautomation.engine.spec.ts).
//
// The engine is a multi-tick state machine on the minute cron. Time never
// passes for real here (GAP-7): a test makes the open runs due by moving
// next_attempt_at / lease_until BACK in D1 (makeDue / expireLeases), then
// fires a real tick (`wrangler dev --test-scheduled`) and waits until both
// the Mailbox-Health tick state AND the engine rows have settled (laTick).
//
// Upstreams: BuiltWith list-api + EmailListVerify = scripts/builtwith-dev-stub.py
// (E2E_BW_STUB_URL, 8796); Instantly / DoH MX / homepages / Slack =
// scripts/instantly-dev-stub.py (stub.mjs). run.sh wires both.
//
//   import { cleanEngine, engineOn, createRule, runUntil } from "./laeng.mjs";

import { spawn } from "node:child_process";
import { openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { d1, tick, tickState, isDbBusy } from "./d1.mjs";
import { campId, seedCampaigns } from "./la.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BW = () => process.env.E2E_BW_STUB_URL || "http://127.0.0.1:8796";
const iso = "'%Y-%m-%dT%H:%M:%fZ'";
/** `fn()`, retried while the Worker holds the local D1 write lock (a tick
 *  still writing): SQLITE_BUSY is "try again", never a test failure. */
function busyRetry(fn) {
  for (let i = 1; ; i++) {
    try { return fn(); } catch (e) {
      if (!isDbBusy(e) || i >= 60) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}
const db = (sql) => busyRetry(() => d1(sql));
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
export const OPEN = "('queued','running')";
export const TERMINAL = ["done", "partial", "failed", "skipped"];

async function bwGet(path, init) {
  const res = await fetch(BW() + path, init);
  if (!res.ok) throw new Error(`bw stub ${path}: HTTP ${res.status}`);
  return res.json();
}
/** BuiltWith / ELV knobs, e.g. bwKnob({ fail: "401", times: "99" }). */
export const bwKnob = (params) => bwGet("/_knobs?" + new URLSearchParams(params).toString());
/** {calls, refused, elv, elv_refused} since the last reset. */
export const bwPosted = () => bwGet("/_posted");
/** Knobs back to defaults + recordings cleared (both halves). */
export const bwReset = () => bwGet("/_reset", { method: "POST" });

/** Every engine row, the engine switch and this suite's campaigns gone. */
export function cleanEngine() {
  db("DELETE FROM lg_la_run_events; DELETE FROM lg_la_leads; DELETE FROM lg_la_cursors; " +
    "DELETE FROM lg_la_tech_runs; DELETE FROM lg_la_tech_usage; DELETE FROM lg_la_runs; " +
    "DELETE FROM lg_la_rule_log; DELETE FROM lg_la_rules; DELETE FROM lg_la_bounce_24h; " +
    "DELETE FROM sdr_settings WHERE key LIKE 'lead_automation.%'; DELETE FROM sdr_mh_calls; " +
    "DELETE FROM sdr_cold_campaigns WHERE campaign_id LIKE '1a5eed00-%'");
}

/** One LEGACY campaign the engine may top up (sdr_cold_campaigns, what the
 *  hourly sync writes). Inlume by default: no MX step, so a run needs few ticks.
 *  Stock 5000 (above any rule minimum) so no stock-low run is queued behind a
 *  test's back; Run now ignores the threshold. */
export function seedEngineCampaign(n, over = {}) {
  busyRetry(() => seedCampaigns([{ n, name: `E2E Inlume Top-up ${n}`, brand: "Inlume", workspace: "westpeak",
    leads_left: 5000, synced_min_ago: 5, status: 1, ...over }]));
  return campId(n);
}
/** Instantly status of a seeded campaign (1 active, 2 paused, -2 bounce protect). */
export const setCampaignStatus = (n, status) =>
  db(`UPDATE sdr_cold_campaigns SET status = ${Number(status)} WHERE campaign_id = ${lit(campId(n))}`);

const json = async (res) => ({ status: res.status(), body: await res.json().catch(() => null) });
/** PUT /api/lead-automation/engine through the admin's APIRequestContext. */
export const setEngine = async (request, enabled) => json(await request.put("/api/lead-automation/engine",
  { data: enabled ? { enabled: true, confirm: true } : { enabled: false } }));
/** POST /rules; `over` wins over a small Inlume rule (US + CA, cap 5). */
export async function createRule(request, campaign_id, over = {}) {
  const r = await json(await request.post("/api/lead-automation/rules", { data: {
    name: "E2E top-up", campaign_id, technologies: ["Shopify"], countries: ["US", "CA"], min_unsent: 500,
    daily_cap: 5, require_first_name: false, ...over } }));
  if (r.status !== 201) throw new Error(`create rule: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.rule;
}
export const ruleAct = async (request, id, act, data = act === "disable" ? {} : { confirm: true }) =>
  json(await request.post(`/api/lead-automation/rules/${id}/${act}`, { data }));
export const editRule = async (request, id, data) => json(await request.put(`/api/lead-automation/rules/${id}`, { data }));
/** Run now (API); returns the new run id or throws with the refusal. */
export async function runNow(request, ruleId) {
  const r = await ruleAct(request, ruleId, "run");
  if (r.status !== 202) throw new Error(`run now: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.run_id;
}
export const ruleView = async (request, id) =>
  (await (await request.get("/api/lead-automation")).json()).rules.find((r) => r.id === id) ?? null;
export const runDetail = async (request, id) => (await request.get(`/api/lead-automation/runs/${id}`)).json();

/** The engine run row (D1 truth, not the page). */
export const runRow = (id) => db(`SELECT id, status, stage, failure_code, failure_reason, goal, attempts, pulled,
  eligible, verified, loaded, load_failed, next_attempt_at, lease_until, alert_state FROM lg_la_runs WHERE id = ${Number(id)}`)[0] ?? null;
/** Lead rows of a run by state: {verified: 3, loaded: 5, ...}. */
export const leadStates = (id) => Object.fromEntries(db(`SELECT state, COUNT(*) AS n FROM lg_la_leads
  WHERE run_id = ${Number(id)} GROUP BY state`).map((r) => [r.state, r.n]));
/** Lead rows of a run: [{domain, state, exclude_reason}] by id. */
export const runLeads = (id) => db(`SELECT domain, state, exclude_reason FROM lg_la_leads
  WHERE run_id = ${Number(id)} ORDER BY id`);

/** GAP-7 time shift: every open run that waits for a later minute (ELV poll,
 *  retry back-off) is due now. No real wait. */
export const makeDue = () => db(`UPDATE lg_la_runs SET next_attempt_at = strftime(${iso}, 'now', '-1 seconds')
  WHERE status IN ${OPEN} AND next_attempt_at > strftime(${iso}, 'now', '-1 seconds')`);
/** A dead worker's lease is over (as LA_ENGINE_LEASE_MS later). */
export const expireLeases = () => db(`UPDATE lg_la_runs SET lease_until = strftime(${iso}, 'now', '-1 seconds')
  WHERE status IN ${OPEN} AND lease_until IS NOT NULL`);
/** Engine fingerprint + "a step is in flight" (a live lease), one D1 read. */
function engineState() {
  const r = db(`SELECT (SELECT COALESCE(group_concat(id || ':' || status || ':' || COALESCE(stage, '') || ':' || attempts
      || ':' || COALESCE(next_attempt_at, '') || ':' || COALESCE(lease_until, ''), ','), '') FROM lg_la_runs) || '|' ||
    (SELECT COUNT(*) FROM lg_la_run_events) || '|' || (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM lg_la_leads) || '|' ||
    (SELECT COALESCE(group_concat(id || state || COALESCE(last_check_at, ''), ','), '') FROM lg_la_rules) AS fp,
    (SELECT COUNT(*) FROM lg_la_runs WHERE lease_until > strftime(${iso}, 'now')) AS held`)[0] ?? {};
  return { fp: String(r.fp ?? ""), held: Number(r.held ?? 0) > 0 };
}

/** One real minute tick, settled for Mailbox Health AND the engine.
 *  `ignoreLease`: a dead worker's lease is expected (ENG-E2E-024).
 *  @param {{ request?: any, ignoreLease?: boolean }} [opts] */
export async function laTick({ request = null, ignoreLease = false } = {}) {
  const state = () => {
    const a = tickState();
    let b;
    try { b = engineState(); } catch (e) { if (isDbBusy(e)) return { busy: true, sweep: null, fp: null }; throw e; }
    return { sweep: a.sweep, fp: `${a.fp}#${b.fp}`, aiHeld: a.aiHeld || (!ignoreLease && b.held) };
  };
  return tick({ request, state, settleMs: 120_000, pollMs: 500 });
}

/** makeDue + tick until run `id` matches `done(row)` (default: terminal).
 *  Returns the row; throws after `max` ticks with the last row.
 *  @param {number} id
 *  @param {{ request?: any, done?: (r: any) => boolean, max?: number, onTick?: ((r: any, i: number) => unknown) | null }} [opts]
 *  @returns {Promise<any>} */
export async function runUntil(id, { request = null, done = (r) => TERMINAL.includes(r.status), max = 25, onTick = null } = {}) {
  let row = runRow(id);
  for (let i = 0; i < max; i++) {
    if (row && done(row)) return row;
    makeDue();
    await laTick({ request });
    row = runRow(id);
    if (onTick) await onTick(row, i);
  }
  if (row && done(row)) return row;
  throw new Error(`run ${id} did not settle in ${max} ticks: ${JSON.stringify(row)}`);
}

/** Engine on + one rule (enabled) on a fresh campaign `n`: {campaign_id, rule}. */
export async function readyRule(request, n, over = {}, camp = {}) {
  const campaign_id = seedEngineCampaign(n, camp);
  const on = await setEngine(request, true);
  if (on.status !== 200) throw new Error(`engine on: HTTP ${on.status} ${JSON.stringify(on.body)}`);
  const rule = await createRule(request, campaign_id, over);
  const en = await ruleAct(request, rule.id, "enable");
  if (en.status !== 200) throw new Error(`enable: HTTP ${en.status} ${JSON.stringify(en.body)}`);
  return { campaign_id, rule: en.body.rule };
}

const VARS = JSON.stringify({ business_type: "medical practices", services: "medical services", customers: "patients",
  ai_subject: "patients", explanation: "I help medical practices get more patients", examples: "A recent client grew." });
/** `n` ELV-verified leads left over by an earlier FINISHED run of the rule
 *  (verified an hour ago), so the next run adopts them (ENG-INT-039) and goes
 *  straight to loading: the >500-lead loading scenarios without pulling
 *  thousands of BuiltWith records. Returns the seed run id. */
export function seedLeftovers(rule, n, tag = "seed") {
  const key = `e2e-${tag}-${Date.now().toString(36)}`;
  const [{ id }] = db(`INSERT INTO lg_la_runs (run_key, origin, "trigger", rule_id, campaign_id, campaign_name, workspace, brand,
    source, technologies_json, countries_json, status, stage, started_at, finished_at, created_at)
    VALUES (${lit(key)}, 'engine', 'manual', ${rule.id}, ${lit(rule.campaign_id)}, ${lit(rule.campaign_name)}, 'westpeak',
    'inlume', 'builtwith', '["Shopify"]', '["US"]', 'done', 'loading', strftime(${iso}, 'now', '-2 hours'),
    strftime(${iso}, 'now', '-2 hours'), strftime(${iso}, 'now', '-2 hours')) RETURNING id`);
  db(`WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ${Number(n)})
    INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, first_name, company, website,
      country, vertical, tech, vars_json, elv_result, state, created_at, verified_at)
    SELECT ${id}, ${rule.id}, 'westpeak', 'inlume', ${lit(rule.campaign_id)}, ${lit(tag)} || '-site' || i || '.example',
      'owner@' || ${lit(tag)} || '-site' || i || '.example', 'Sam', 'Seed Co ' || i, ${lit(tag)} || '-site' || i || '.example',
      'US', 'Health And Fitness', 'Shopify', ${lit(VARS)}, 'ok', 'verified', strftime(${iso}, 'now', '-2 hours'),
      strftime(${iso}, 'now', '-1 hours') FROM s`);
  return id;
}

/** GET /__scheduled and return at once (the step runs in waitUntil after
 *  the answer), for a test that must act WHILE the tick works. */
export async function fireTickNoWait() {
  const base = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
  const res = await fetch(`${base}/__scheduled?cron=${encodeURIComponent("* * * * *")}`);
  await res.arrayBuffer();
  if (res.status !== 200) throw new Error(`tick failed: HTTP ${res.status}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const up = async (base) => { try { return (await fetch(`${base}/api/health`)).status < 500; } catch { return false; } };

/** ENG-E2E-024: kill wrangler dev (SIGKILL to its whole process group, so
 *  workerd dies mid-step like a crashed isolate) and start it again with
 *  run.sh's arguments on the same persisted D1. run.sh's cleanup stops the
 *  new one through $STATE/wrangler.pid. */
export async function restartWorker() {
  const state = process.env.E2E_STATE;
  const base = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
  const dir = dirname(state);
  const pid = Number(readFileSync(join(dir, "wrangler.pid"), "utf8").trim());
  try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  for (let i = 0; i < 60 && (await up(base)); i++) await sleep(500);
  const log = openSync(join(dir, "wrangler.log"), "a");
  const child = spawn(process.execPath, [join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "dev", "--port",
    new URL(base).port, "--ip", "127.0.0.1", "--persist-to", state, "--env-file", join(dir, "e2e.env"),
    "--test-scheduled", "--show-interactive-dev-session=false"], { cwd: ROOT, detached: true, stdio: ["ignore", log, log] });
  child.unref();
  writeFileSync(join(dir, "wrangler.pid"), String(child.pid));
  for (let i = 0; i < 240; i++) { if (await up(base)) return; await sleep(1000); }
  throw new Error("wrangler dev did not come back in 240 s");
}

/** The stored 24h bounce figure of a campaign is `min` minutes old. */
export const ageBounce = (campaignId, min) => db(`UPDATE lg_la_bounce_24h SET checked_at =
  strftime(${iso}, 'now', '-${Math.round(min)} minutes') WHERE campaign_id = ${lit(campaignId)}`);
/** The stored 24h bounce row of a campaign (D1 truth). */
export const bounceRow = (campaignId) => db(`SELECT sent_24h, bounced_24h, checked_at FROM lg_la_bounce_24h
  WHERE campaign_id = ${lit(campaignId)}`)[0] ?? null;
