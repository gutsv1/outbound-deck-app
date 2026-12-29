// Local D1 + clock helper for the E2E suite (decisions S5/C1).
//
// The Worker has NO clock hook and no test switch, by design. A test that
// needs "15 minutes later" (the next sweep, the next DNS check) moves the
// stored timestamps BACK instead, with `wrangler d1 execute --local` on the
// same persisted state wrangler dev is serving (E2E_STATE, set by run.sh).
// Then it triggers a real tick with tick() (`wrangler dev --test-scheduled`),
// which returns once the tick has settled and the server answers again.
//
//   import { backdateSweeps, makeDnsDue, tick } from "./d1.mjs";
//   backdateSweeps(16); makeDnsDue("westpeakorder.example"); await tick({ request: context.request });
//   node e2e/playwright/d1.mjs backdate 16 | dns-due [domain] | age-seen 60 [ws] | sql "<SQL>"

import { execFileSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const WRANGLER = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
const iso = "'%Y-%m-%dT%H:%M:%fZ'";
const mins = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) throw new Error(`minutes must be a non-negative number, got ${n}`);
  return Math.round(v);
};
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** Run SQL against the E2E local D1; returns the last statement's rows. */
export function d1(sql) {
  const state = process.env.E2E_STATE;
  if (!state) throw new Error("E2E_STATE is not set (run through e2e/playwright/run.sh)");
  const out = execFileSync(process.execPath, [WRANGLER, "d1", "execute", "outbound-deck", "--local",
    "--persist-to", state, "--json", "--command", sql], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const parsed = JSON.parse(out);
  return parsed[parsed.length - 1]?.results ?? [];
}

/** Seed state again: regenerate scripts/seed-mailboxes.mjs at
 *  the current time into the run's state folder (the stub re-reads its fleet
 *  file on mtime change) and apply it. The seed clears only sdr_mh_* and its
 *  own sent rows, so sessions survive. Every spec that changes D1 calls this
 *  in afterEach, so scenarios never depend on file order. */
export function reseed() {
  const state = process.env.E2E_STATE;
  if (!state) throw new Error("E2E_STATE is not set (run through e2e/playwright/run.sh)");
  const out = dirname(state);
  const extra = (process.env.E2E_SEED_ARGS || "").split(/\s+/).filter(Boolean);
  const opts = { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  execFileSync(process.execPath, [resolve(ROOT, "scripts/seed-mailboxes.mjs"), `--out=${out}`, ...extra], opts);
  execFileSync(process.execPath, [WRANGLER, "d1", "execute", "outbound-deck", "--local", "--persist-to", state,
    "--file", resolve(out, "seed-mailboxes.sql")], opts);
}

/** The newest sdr_mh_sweeps row ({id, status} or null). */
export function latestSweep() {
  return d1("SELECT id, status FROM sdr_mh_sweeps ORDER BY id DESC LIMIT 1")[0] ?? null;
}

/** Real ticks until a sweep newer than `afterId` has settled (not running).
 *  Reads + scoring take ~12 ticks on the default seed; the cap is generous.
 *  `request` (the test's APIRequestContext) goes to every tick's probe. */
export async function sweepUntilSettled(afterId, { max = 60, request = null } = {}) {
  for (let i = 0; i < max; i++) {
    const s = await tick({ request });
    if (s && s.id > afterId && s.status !== "running") return s;
  }
  throw new Error(`no settled sweep after ${max} ticks (latest ${JSON.stringify(latestSweep())})`);
}

/** Every sweep started/finished `n` minutes earlier (the 15-min gate opens at n >= 15). */
export function backdateSweeps(n) {
  const m = mins(n);
  d1(`UPDATE sdr_mh_sweeps SET started_at = strftime(${iso}, started_at, '-${m} minutes'),
      finished_at = CASE WHEN finished_at IS NULL THEN NULL ELSE strftime(${iso}, finished_at, '-${m} minutes') END`);
}

/** DNS check due now for one domain (or all), so the next tick re-checks it. */
export function makeDnsDue(domain = null) {
  d1(`UPDATE sdr_mh_domains SET dns_due_at = strftime(${iso}, 'now', '-1 minutes')${domain ? ` WHERE domain = ${lit(domain)}` : ""}`);
}

/** Mailboxes last seen `n` minutes earlier (stale after 45), optionally one workspace. */
export function ageSeen(n, workspace = null) {
  const m = mins(n);
  d1(`UPDATE sdr_mh_mailboxes SET last_seen_at = strftime(${iso}, last_seen_at, '-${m} minutes')${workspace ? ` WHERE workspace = ${lit(workspace)}` : ""}`);
}

const BASE_URL = process.env.E2E_BASE_URL || "http://127.0.0.1:8787";
/** Readiness probe attempts; only a connection reset is retried. */
const PROBE_TRIES = 4;
const PROBE_BACKOFF_MS = 250;
/** How long a tick may take to hand its sweep lease back. */
const SETTLE_MS = 30_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What a tick may change, read in one statement: the newest sweep (with its
 *  tick lease) and a fingerprint of the sweep, mailbox, domain, event and
 *  alert tables. {sweep: {id, status, lease_by} | null, fp, aiHeld}.
 *
 *  AI reply drafts (plan risk R9): the card drain runs in the
 *  same tick. Its claim IS a lease (status stays 'queued', claimed_at = now,
 *  next_attempt_at = one minute later), so a just-claimed sdr_ai_drafts row
 *  means the drain is still working on it: `aiHeld` counts those rows, and
 *  the fingerprint includes the draft table. A first-rung retry looks the
 *  same as a lease except for create_attempts, so a row that already burned
 *  a try holds the tick for 3 s only; a fresh claim holds it for at most
 *  28 s (the drain starts no row later than 25 s into its run). */
export function tickState() {
  const r = d1(`SELECT s.id, s.status, json_extract(s.cursor_json, '$.lease_by') AS lease_by,
    s.calls || '|' || length(s.cursor_json) || '|' || coalesce(s.finished_at, '') || '|' ||
    coalesce((SELECT max(updated_at) FROM sdr_mh_mailboxes), '') || '|' ||
    coalesce((SELECT max(updated_at) FROM sdr_mh_domains), '') || '|' ||
    (SELECT count(*) FROM sdr_mh_events) || '|' || (SELECT count(*) FROM sdr_mh_alerts) || '|' ||
    (SELECT count(*) || ':' || coalesce(max(updated_at), '') || ':' || coalesce(sum(create_attempts), 0) FROM sdr_ai_drafts) AS fp,
    (SELECT count(*) FROM sdr_ai_drafts WHERE status = 'queued' AND claimed_at IS NOT NULL
        AND next_attempt_at > strftime(${iso}, 'now')
        AND (julianday(next_attempt_at) - julianday(claimed_at)) * 86400 BETWEEN 59 AND 61
        AND ((create_attempts = 0 AND claimed_at > strftime(${iso}, 'now', '-28 seconds'))
             OR claimed_at > strftime(${iso}, 'now', '-3 seconds'))) AS ai_held
    FROM (SELECT 1) LEFT JOIN (SELECT * FROM sdr_mh_sweeps ORDER BY id DESC LIMIT 1) s`)[0] ?? {};
  return { sweep: r.id == null ? null : { id: r.id, status: r.status, lease_by: r.lease_by }, fp: String(r.fp ?? ""),
    aiHeld: Number(r.ai_held ?? 0) > 0 };
}

/** The Worker holds the local D1 write lock (wrangler d1 execute fails with
 *  SQLITE_BUSY): it is still writing, so the tick has not settled. */
export function isDbBusy(err) {
  return /SQLITE_BUSY|database is locked/.test(String(err?.message ?? err ?? ""));
}
const BUSY = { busy: true, sweep: null, fp: null };

/** A connection reset / socket hang up (Playwright or undici), nothing else:
 *  never an HTTP status, a refused connection or an assertion. */
export function isConnReset(err) {
  for (let e = err, i = 0; e && typeof e === "object" && i < 5; e = e.cause, i++) {
    if (e.code === "ECONNRESET" || e.code === "UND_ERR_SOCKET") return true;
    if (/socket hang up|ECONNRESET|other side closed/i.test(String(e.message ?? ""))) return true;
  }
  return false;
}
/** GET /api/me answers (any status below 500). Through `request` (the test's
 *  Playwright APIRequestContext) when given, so a pooled keep-alive socket the
 *  dev server dropped meanwhile is met HERE, not by the test's next GET. */
async function probe(baseURL, request) {
  const url = `${baseURL}/api/me`;
  for (let i = 1; ; i++) {
    try {
      const status = request ? (await request.get(url, { maxRedirects: 0 })).status()
        : (await fetch(url, { redirect: "manual" })).status;
      if (status >= 500) throw new Error(`readiness probe: HTTP ${status}`);
      return;
    } catch (e) {
      if (!isConnReset(e) || i >= PROBE_TRIES) throw e;
      await sleep(PROBE_BACKOFF_MS * i);
    }
  }
}

/** GET /__scheduled on a NEW connection (agent: false): a pooled keep-alive
 *  socket the server closed meanwhile cannot fail it, and it is never retried
 *  (a retry could run the cron twice). Resolves to the HTTP status. */
function fireScheduled(baseURL) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${baseURL}/__scheduled?cron=${encodeURIComponent("* * * * *")}`, { agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
  });
}

/** One real minute-cron tick through wrangler dev --test-scheduled, returning
 *  only once it has SETTLED (QA fix batch 2, CI run 41358392893).
 *  /__scheduled answers BEFORE the Worker's waitUntil work (the sweep) runs,
 *  so "finished" is read from D1 (no Worker hook, S5/C1): no sweep holds a
 *  tick lease, no AI draft row is leased (tickState's aiHeld) and tickState()
 *  is the same on two reads in a row (a read that
 *  finds D1 locked, SQLITE_BUSY, counts as "still writing"). Then the
 *  server must answer a readiness probe (see probe()). Only the probe
 *  retries, and only on a connection reset. Returns the newest sweep
 *  ({id, status, lease_by} or null). `state`/`pollMs`/`settleMs` exist for
 *  e2e.tick.test.ts. */
export async function tick(opts = {}) {
  const { baseURL = BASE_URL, request = null, state = tickState, pollMs = 250, settleMs = SETTLE_MS } = opts;
  const status = await fireScheduled(baseURL);
  if (status !== 200) throw new Error(`tick failed: HTTP ${status}`);
  const until = Date.now() + settleMs;
  const read = () => {
    try { return state(); } catch (e) { if (isDbBusy(e)) return BUSY; throw e; }
  };
  let prev = read();
  for (;;) {
    await sleep(pollMs);
    const cur = read();
    const held = cur.busy || (cur.sweep?.status === "running" && cur.sweep.lease_by) || cur.aiHeld;
    if (!held && cur.fp === prev.fp) {
      await probe(baseURL, request);
      return cur.sweep;
    }
    if (Date.now() > until) {
      throw new Error(`tick did not settle in ${settleMs} ms (newest sweep ${JSON.stringify(cur.sweep)})`);
    }
    prev = cur;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "backdate") backdateSweeps(a);
  else if (cmd === "dns-due") makeDnsDue(a ?? null);
  else if (cmd === "age-seen") ageSeen(a, b ?? null);
  else if (cmd === "sql") console.log(JSON.stringify(d1(a), null, 2));
  else { console.error("usage: d1.mjs backdate N | dns-due [domain] | age-seen N [ws] | sql \"<SQL>\""); process.exit(2); }
}
