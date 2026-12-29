// Lead Automation E2E helpers (plan task 9). Runs are seeded
// through the REAL ingest route (POST /api/ingest/lead-load-run, bearer
// LEADGEN_INGEST_TOKEN = run.sh's e2e-token); time moves only by back-dating
// D1 rows (d1.mjs, decisions S5/C1). Slack: run.sh points
// SLACK_WEBHOOK_LEAD_AUTOMATION at the stub's /slack/lead-automation, so run
// alerts are counted apart from the mailbox-health / reply-SLA posts.
//
//   import { report, cleanLa, laSlack } from "./la.mjs";

import { createHash } from "node:crypto";
import { d1 } from "./d1.mjs";
import { posted } from "./stub.mjs";
import { sessionSql } from "./session.mjs";

const BASE = () => process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
const TOKEN = process.env.E2E_LA_TOKEN || "e2e-token";
export const LA_SLACK_PATH = "/slack/lead-automation";
const iso = "'%Y-%m-%dT%H:%M:%fZ'";
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

let seq = 0;
/** A unique run_key per call (never "la_"). */
export const runKey = (p = "e2e") => `${p}-${process.pid}-${Date.now().toString(36)}-${++seq}`;

/** One report through the real ingest route: {status, body}. */
export async function report(body, token = TOKEN) {
  const res = await fetch(`${BASE()}/api/ingest/lead-load-run`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** report() that must answer 200; returns the JSON body. */
export async function reportOk(body) {
  const r = await report(body);
  if (r.status !== 200) throw new Error(`ingest ${body.run_key}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

/** A script run body with sensible defaults; `over` wins. */
export function runBody(over = {}) {
  return {
    run_key: runKey(), status: "running", origin: "script", reporter: "lg_refill.py",
    campaign_name: "E2E CloudPeak Refill", brand: "cloudpeak", source: "storeleads",
    countries: ["US", "CA"], ...over,
  };
}

/** Fictional LEGACY campaign ids owned by this suite (36 chars, as Instantly's). */
export const campId = (n) => `1a5eed00-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Forget every Lead Automation row and this suite's campaigns. */
export function cleanLa() {
  d1("DELETE FROM lg_la_run_events; DELETE FROM lg_la_runs; DELETE FROM lg_la_tech_usage; " +
    "DELETE FROM sdr_cold_campaigns WHERE campaign_id LIKE '1a5eed00-%'");
}

/** LEGACY campaigns: [{n, name, brand: CloudPeak|Inlume|Pelican, workspace, leads_left,
 *  capped, synced_min_ago, status}] -> sdr_cold_campaigns (what the hourly sync writes). */
export function seedCampaigns(list) {
  const rows = list.map((c) => `(${lit(campId(c.n))}, ${lit(c.workspace || "westpeak")}, ${lit(c.name)}, 'LEGACY', ` +
    `${lit(c.brand || "CloudPeak")}, 'Store Leads', ${c.status ?? 1}, 2000, 400, 8, ` +
    `${c.leads_left == null ? "NULL" : Number(c.leads_left)}, ${c.capped ? 1 : 0}, ` +
    `strftime(${iso}, 'now', '-${Math.round(c.synced_min_ago ?? 5)} minutes'))`);
  d1("INSERT OR REPLACE INTO sdr_cold_campaigns (campaign_id, workspace, name, family, brand, kind, status, " +
    `leads, contacted, bounced, leads_left, leads_left_capped, fetched_at) VALUES ${rows.join(", ")}`);
}

/** The run row id for a run_key. */
export const runId = (key) => d1(`SELECT id FROM lg_la_runs WHERE run_key = ${lit(key)}`)[0]?.id ?? null;

/** Last report `min` minutes earlier (heartbeat only, or started_at too). */
export function backdateHeartbeat(key, min, { started = false } = {}) {
  const m = Math.round(Number(min));
  d1(`UPDATE lg_la_runs SET heartbeat_at = strftime(${iso}, 'now', '-${m} minutes')` +
    (started ? `, started_at = strftime(${iso}, 'now', '-${m} minutes')` : "") + ` WHERE run_key = ${lit(key)}`);
}

/** A finished run started `days` days earlier (started_at / heartbeat_at /
 *  finished_at). Ingest clamps a reported started_at to >= now - 24h
 *  (TASK-004-024 clampStartedAt), so older runs are back-dated in D1. */
export function backdateRun(key, days) {
  const m = Math.round(Number(days) * 1440);
  d1(`UPDATE lg_la_runs SET started_at = strftime(${iso}, 'now', '-${m} minutes'),
    heartbeat_at = strftime(${iso}, 'now', '-${Math.max(0, m - 14)} minutes'),
    finished_at = strftime(${iso}, 'now', '-${Math.max(0, m - 14)} minutes') WHERE run_key = ${lit(key)}`);
}

/** A pending alert due now (its back-off lease is over). */
export function makeAlertDue(key) {
  d1(`UPDATE lg_la_runs SET alert_claimed_until = strftime(${iso}, 'now', '-1 minutes') WHERE run_key = ${lit(key)}`);
}

/** Slack posts the Worker made to the Lead Automation webhook (stub record).
 *  Delivered ones (stub answered 200) unless `all` (the 5xx attempts too). */
export const laSlack = async ({ all = false } = {}) =>
  (await posted()).slack.filter((p) => p.path === LA_SLACK_PATH && (all || p.status === 200));

// Viewer + Manager sessions (MON-E2E-009), same mechanism as session.mjs. Internal
// staff rows: legacy role 'admin' + client_id NULL, the real role in app_role (0060).
export const ROLE_SESSIONS = Object.freeze({
  viewer: { token: "e2e-local-la-viewer", email: "e2e-la-viewer@example.test", role: "viewer" },
  manager: { token: "e2e-local-la-manager", email: "e2e-la-manager@example.test", role: "manager" },
});
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** Create the role's user + session row (idempotent) and put its cookie on `context`. */
export async function signInAs(context, role) {
  const s = ROLE_SESSIONS[role];
  const exp = new Date(Date.now() + 86_400_000).toISOString();
  d1(`INSERT OR IGNORE INTO sdr_users (email, name, role, client_id, status, app_role) VALUES (${lit(s.email)}, ${lit(role + " user")}, 'admin', NULL, 'active', ${lit(s.role)}); ` +
    `UPDATE sdr_users SET app_role = ${lit(s.role)}, status = 'active' WHERE email = ${lit(s.email)}; ` +
    `INSERT OR REPLACE INTO sdr_sessions (token_hash, user_id, expires_at) SELECT '${sha(s.token)}', id, '${exp}' FROM sdr_users WHERE email = ${lit(s.email)}`);
  await context.addCookies([{ name: "sdr_session", value: s.token, url: BASE(), httpOnly: true, sameSite: "Lax" }]);
}

/** Drop the admin session row (MON-E2E-018) / put it back. */
export const dropAdminSession = () => d1(`DELETE FROM sdr_sessions WHERE token_hash = '${sha("e2e-local-admin-session")}'`);
export const restoreSessions = () => d1(sessionSql().replace(/\n/g, " ").trim());
