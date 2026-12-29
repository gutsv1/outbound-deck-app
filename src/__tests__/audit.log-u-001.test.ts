// AUD-LOG-U-001 (QA sweep against 12f7a30) -- the cross-cutting
// hygiene invariant: no log line, no D1 last_error column and no API body ever
// carries the Pipedrive token, `api_token=` or a Pipedrive REQUEST URL
// (the deep link https://example-co.pipedrive.com/deal/<id> is the one allowed
// Pipedrive URL, AUDIT-U-015 / plan decision 12).
//
// Two tiers:
//   A. REALISTIC failure shapes (the id's acceptance criterion): /notes 429
//      with Pipedrive's envelope and 500 with an nginx HTML page, transport
//      TypeErrors as undici / workerd phrase them, /deals/{id} 404 and 500,
//      /deals/{id}/activities 500, POST /activities 400 with an echo body and
//      503, D1 throws (row-level, batch-level, boundary, the three routes'
//      503s), the quota probe failing. Every console line, every column of
//      sdr_ac_note_cursor (both rows), sdr_intent_audit and
//      sdr_ac_deal_rollup, and every API body is scanned and MUST be clean.
//   B. ADVERSARIAL reflection (finding F18): a transport error whose message
//      embeds the request URL (node-fetch v2 shape) and an upstream body that
//      reflects the request URL. Written as observations against 12f7a30;
//      F18 was fixed in hotfix 3 (scrub()), so since fix round 4 these assert
//      clean like tier A.
//
// The token is a fake, distinctive value set on the auth harness's Env so a
// grep over the evidence is unambiguous. Everything is written to the
// evidence directory in afterAll.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID } from "./helpers/harness";
import { AUDIT_CRON } from "../types";
import { BACKFILL_CURSOR, LIVE_CURSOR, utcDay } from "../acnotes";
import { runIntentAudit } from "../audit";
import {
  envelope,
  paging,
  QUOTA_HEADERS,
  rawActivity,
  rawDeal,
  rawNote,
  stubPipedrive,
  type AcCall,
  type AcStubOpts,
} from "./helpers/acstub";

const QA_TOKEN = "QATOKEN-7f3a9c1e5b2d4f60-SECRET";
const TOKEN_MARK = "QATOKEN"; // any fragment of the token counts as a (partial) leak
// Evidence is written only when QA_EVIDENCE_DIR is set (the QA copy wrote into the
// run dir unconditionally and overwrote its own evidence when re-run).
const EVIDENCE_DIR = process.env.QA_EVIDENCE_DIR ?? "";
const SLOW = 90_000;

const TODAY = utcDay(new Date());
const NOON = `${TODAY}T12:00:00.000Z`;
/** The inbound's add_time (Pipedrive shape), 8 h before the fake clock: due. */
const T0 = `${TODAY} 04:00:00`;
const INBOUND = (campaign: string, body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
const flagged = (id: number, deal: number, addTime = T0) =>
  rawNote(id, { deal_id: deal, person_id: 583940, add_time: addTime, content: INBOUND("PLQ Outbound NV", "Call me at 555-0134 & mornings are best") });

// ── The scanner ──────────────────────────────────────────────────────────────

const DEEP_LINK = /^https:\/\/example-co\.pipedrive\.com\/deal\/\d+$/;

/** Every way the secret or a request URL could show up in `text`. */
function leaksIn(text: string): string[] {
  const hits: string[] = [];
  if (text.includes(QA_TOKEN)) hits.push("token_full");
  else if (text.includes(TOKEN_MARK)) hits.push("token_partial");
  if (/api_token/i.test(text)) hits.push("api_token");
  if (text.includes("/api/v1")) hits.push("request_url_path(/api/v1)");
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\]+/g)) {
    const u = m[0].replace(/[),.;]+$/, "");
    if (/pipedrive\.com/i.test(u) && !DEEP_LINK.test(u)) hits.push(`pipedrive_url:${u.slice(0, 80)}`);
  }
  return hits;
}

// ── Evidence collectors (whole run) ──────────────────────────────────────────

interface ApiRecord { test: string; method: string; path: string; status: number; hits: string[]; body: string }
interface D1Record { test: string; stage: string; table: string; key: unknown; col: string; value: string; hits: string[] }
interface Observation { test: string; op: string; surface: string; hits: string[]; token_full: boolean; token_partial: boolean; excerpt: string | null }

const transcript: string[] = [];
const apiLog: ApiRecord[] = [];
const d1Log: D1Record[] = [];
const d1Errors: { test: string; stage: string; table: string; error: string }[] = [];
const observations: Observation[] = [];
const tierAViolations: string[] = [];
let consoleLinesScanned = 0;
let d1CellsScanned = 0;

let h: AuthHarness;
let admin: string;
let member: string;
let current = "";
let printed: string[] = [];
let apiHits: string[] = [];
/** True in tier-B cases: record, do not assert. */
let observing = false;

function observe(op: string, surface: string, text: string | null | undefined): string[] {
  const t = text ?? null;
  const hits = t === null ? [] : leaksIn(t);
  observations.push({
    test: current, op, surface, hits,
    token_full: t?.includes(QA_TOKEN) ?? false,
    token_partial: (t?.includes(TOKEN_MARK) ?? false) && !(t?.includes(QA_TOKEN) ?? false),
    excerpt: t === null ? null : t.slice(0, 300),
  });
  return hits;
}

async function api(method: string, path: string, opts: { cookie?: string | null; body?: unknown } = {}) {
  const res = await h.api(method, path, opts);
  const text = await res.text();
  const hits = leaksIn(text);
  apiLog.push({ test: current, method, path, status: res.status, hits, body: text.length > 6000 ? `${text.slice(0, 6000)}…` : text });
  for (const x of hits) apiHits.push(`${method} ${path} -> ${res.status}: ${x}`);
  let json: Record<string, any> = {};
  try { json = JSON.parse(text) as Record<string, any>; } catch { /* non-JSON body is recorded as text */ }
  return { status: res.status, text, json };
}

const TABLES = ["sdr_ac_note_cursor", "sdr_intent_audit", "sdr_ac_deal_rollup"] as const;

/** Every string cell of the three tables, scanned. Returns the hits. */
async function scanD1(stage: string): Promise<string[]> {
  const hits: string[] = [];
  for (const table of TABLES) {
    let rows: Record<string, unknown>[];
    try {
      rows = (await h.env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results ?? [];
    } catch (err) {
      d1Errors.push({ test: current, stage, table, error: String(err) });
      continue;
    }
    for (const r of rows) {
      for (const [col, v] of Object.entries(r)) {
        if (typeof v !== "string") continue;
        d1CellsScanned += 1;
        const cell = leaksIn(v);
        d1Log.push({ test: current, stage, table, key: r.name ?? r.deal_id, col, value: v, hits: cell });
        for (const x of cell) hits.push(`${table}.${col}[${String(r.name ?? r.deal_id)}]: ${x}`);
      }
    }
  }
  return hits;
}

const cursorRow = (name: string) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_note_cursor WHERE name = ?").bind(name).first<Record<string, any>>();
const auditRow = (deal: number) =>
  h.env.DB.prepare("SELECT * FROM sdr_intent_audit WHERE deal_id = ?").bind(deal).first<Record<string, any>>();
const rollupRow = (deal: number) =>
  h.env.DB.prepare("SELECT * FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(deal).first<Record<string, any>>();
const lines = (prefix: string) => printed.filter((l) => l.startsWith(prefix));
const lastLine = (prefix: string) => lines(prefix).at(-1) ?? null;
const now = () => new Date();
const advanceMinutes = (m: number) => vi.setSystemTime(new Date(Date.now() + m * 60_000));

// ── Response shapes ──────────────────────────────────────────────────────────

/** A Pipedrive-shaped answer: JSON with the rate-limit headers every real
 *  response carries. */
const status = (code: number, body: string) =>
  new Response(body, { status: code, headers: QUOTA_HEADERS });
/** A proxy / edge answer (nginx, Cloudflare, captive portal): HTML, and NO
 *  Pipedrive headers, which is also what leaves the quota cache unknown. */
const bare = (code: number, body: string) =>
  new Response(body, { status: code, headers: { "Content-Type": "text/html" } });
/** Pipedrive's real 429 envelope (seen live). */
const PD_429 = '{"success":false,"error":"You have exceeded the rate limit","error_info":"Please check developers.pipedrive.com for more information about Pipedrive API.","errorCode":429}';
const PD_404_DEAL = '{"success":false,"error":"Deal not found","error_info":"Please check developers.pipedrive.com for more information about Pipedrive API.","data":null,"additional_data":null}';
const PD_500_HTML = "<html>\r\n<head><title>500 Internal Server Error</title></head>\r\n<body>\r\n<center><h1>500 Internal Server Error</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n";
const CF_502_HTML = '<!DOCTYPE html><html><head><title>example-co.pipedrive.com | 502: Bad gateway</title></head><body><h1>Bad gateway <span>Error code 502</span></h1><p>Ray ID: 8d1f0a2b3c4d5e6f</p><p>cloudflare</p></body></html>';
const PD_503 = '{"success":false,"error":"Service temporarily unavailable","errorCode":503}';
/** A 400 that echoes the request body back (some validators do). */
const echo400 = (body: Record<string, unknown>) =>
  status(400, JSON.stringify({ success: false, error: "Bad request: unknown field", error_info: "echo of request", data: body }));

/** F18's shape: node-fetch v2 phrases a transport error WITH the URL. */
const f18Throw = (call: AcCall): never => {
  const e = new Error(`request to ${call.href} failed, reason: connect ECONNREFUSED 104.18.1.1:443`);
  e.name = "FetchError";
  throw e;
};
/** An upstream that reflects the request URL into its error body. */
const reflect = (code: number, call: AcCall, extra: Record<string, unknown> = {}) =>
  status(code, JSON.stringify({ success: false, error: code === 429 ? "Too many requests" : "Upstream error", request: call.href, ...extra }));

// ── Lifecycle ────────────────────────────────────────────────────────────────

beforeEach(async () => {
  current = expect.getState().currentTestName ?? "?";
  printed = [];
  apiHits = [];
  observing = false;
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      const line = args.map(String).join(" ");
      printed.push(line);
      transcript.push(`[${current}] ${level}: ${line}`);
    });
  }
  h = await createAuthHarness();
  h.env.PIPEDRIVE_API_TOKEN = QA_TOKEN;
  admin = await h.sessionFor(await h.seedUser({ email: "qa@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  await h.seedQuota(3_000_000, 4_130_000); // 72 %: ok
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(NOON));
});

afterEach(async () => {
  const d1Hits = await scanD1("afterEach");
  const consoleHits: string[] = [];
  for (const line of printed) {
    consoleLinesScanned += 1;
    for (const x of leaksIn(line)) consoleHits.push(`console: ${x} :: ${line.slice(0, 200)}`);
  }
  if (observing) {
    for (const x of consoleHits) observe("afterEach", "console", x);
  } else {
    const all = [...consoleHits, ...apiHits, ...d1Hits];
    tierAViolations.push(...all.map((x) => `[${current}] ${x}`));
    expect(all, "tier A: nothing printed, stored or returned may carry the token or a request URL").toEqual([]);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  await h.dispose();
});

afterAll(() => {
  if (!EVIDENCE_DIR) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(join(EVIDENCE_DIR, "console-transcript.txt"), transcript.join("\n") + "\n");
  writeFileSync(join(EVIDENCE_DIR, "api-bodies.jsonl"), apiLog.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(EVIDENCE_DIR, "d1-scan.jsonl"), d1Log.map((r) => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(EVIDENCE_DIR, "observations-f18.json"), JSON.stringify(observations, null, 2) + "\n");
  const tierA = apiLog.filter((r) => !r.test.includes("OBSERVATION"));
  const tierB = apiLog.filter((r) => r.test.includes("OBSERVATION"));
  writeFileSync(join(EVIDENCE_DIR, "summary.json"), JSON.stringify({
    test_id: "AUD-LOG-U-001", task_id: "TASK-005-084", commit: "12f7a30", token_used: QA_TOKEN,
    console_lines_scanned: consoleLinesScanned,
    d1_cells_scanned: d1CellsScanned,
    d1_scan_errors: d1Errors,
    api_bodies_scanned: apiLog.length,
    api_bodies_tier_a: tierA.length,
    api_bodies_tier_b: tierB.length,
    api_status_codes_tier_a: [...new Set(tierA.map((r) => `${r.method} ${r.path.split("?")[0]} ${r.status}`))].sort(),
    tier_a_violations: tierAViolations,
    tier_b_observations: observations.filter((o) => o.hits.length > 0).length,
    tier_b_token_full: observations.filter((o) => o.token_full).map((o) => `${o.op} -> ${o.surface}`),
    tier_b_token_partial: observations.filter((o) => o.token_partial).map((o) => `${o.op} -> ${o.surface}`),
    tier_b_url_only: observations.filter((o) => o.hits.length > 0 && !o.token_full && !o.token_partial).map((o) => `${o.op} -> ${o.surface}`),
  }, null, 2) + "\n");
});

// ── Tier A: realistic failure shapes (the acceptance criterion) ─────────────

describe("AUD-LOG-U-001 tier A: realistic failure shapes never leak", () => {
  it("indexer: /notes 429 (Pipedrive envelope), 500 (nginx HTML), 502 (Cloudflare page), transport TypeErrors; cursor rows, sdr_ac_notes line, GET /api/audit, POST backfill", async () => {
    // 429 on the first page of the first tick: the live cursor is seeded, last_error set.
    stubPipedrive({ notes: () => status(429, PD_429) });
    await h.tick(AUDIT_CRON);
    let live = await cursorRow(LIVE_CURSOR);
    expect(live?.last_error).toMatch(/^pipedrive_429: /);
    expect(lastLine("sdr_ac_notes {")).toContain('"last_error":"pipedrive_429: ');
    let list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.status).toBe(200);
    expect(list.json.indexer.last_error).toBe(live?.last_error);

    stubPipedrive({ notes: () => bare(500, PD_500_HTML) });
    await h.tick(AUDIT_CRON);
    live = await cursorRow(LIVE_CURSOR);
    expect(live?.last_error).toMatch(/^pipedrive_500: <html>/);

    stubPipedrive({ notes: () => bare(502, CF_502_HTML) });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toMatch(/^pipedrive_502: /);

    // Transport errors as undici and workerd phrase them.
    stubPipedrive({ notes: () => { throw new TypeError("fetch failed"); } });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toBe("pipedrive_unreachable: TypeError: fetch failed");
    stubPipedrive({ notes: () => { throw new TypeError("Network connection lost."); } });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toBe("pipedrive_unreachable: TypeError: Network connection lost.");
    stubPipedrive({ notes: () => { throw new Error("internal error"); } });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toBe("pipedrive_unreachable: Error: internal error");
    // A 200 that is not JSON (captive portal).
    stubPipedrive({ notes: () => bare(200, "<html><body>Sign in to the network</body></html>") });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toMatch(/^pipedrive_bad_json: /);
    // success:false dressed as 200.
    stubPipedrive({ notes: () => status(200, '{"success":false,"error":"Invalid parameter start_date","error_info":"see developers.pipedrive.com"}') });
    await h.tick(AUDIT_CRON);
    expect((await cursorRow(LIVE_CURSOR))?.last_error).toMatch(/^pipedrive_rejected: Invalid parameter/);

    list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.json.indexer.last_error).toMatch(/^pipedrive_rejected: /);

    // The backfill route on a 429: 200 body carries last_error; the backfill row too.
    stubPipedrive({ notes: () => status(429, PD_429) });
    const bf = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf.status).toBe(200);
    expect(bf.json.last_error).toMatch(/^pipedrive_429: /);
    expect((await cursorRow(BACKFILL_CURSOR))?.last_error).toMatch(/^pipedrive_429: /);
    expect(lastLine("sdr_intent_audit backfill {")).toContain('"last_error":"pipedrive_429: ');
    list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.json.indexer.backfill.last_error).toMatch(/^pipedrive_429: /);
    // Backfill on a transport error.
    stubPipedrive({ notes: () => { throw new TypeError("fetch failed"); } });
    const bf2 = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf2.status).toBe(200);
    expect(bf2.json.last_error).toBe("pipedrive_unreachable: TypeError: fetch failed");
    // Member bodies.
    expect((await api("GET", "/api/audit", { cookie: member })).status).toBe(403);
    expect((await api("POST", "/api/admin/audit/backfill", { cookie: member })).status).toBe(403);
    expect((await api("GET", "/api/audit", { cookie: null })).status).toBe(401);
    expect(printed.length).toBeGreaterThan(5);
  }, SLOW);

  it("lookups: GET /deals/{id} 404 (terminal, Pipedrive body) and 500 / 502 (retryable, HTML pages); rollup columns and lookups.last_error in the sdr_ac_notes line", async () => {
    const A = 801362; // newest inbound -> tried first -> 404 ends its retries
    const B = 801375; // then 500 -> burns one attempt and ends the run's lookups
    const calls = stubPipedrive({
      notes: () => envelope([flagged(70101, A, `${TODAY} 05:00:00`), flagged(70102, B, `${TODAY} 04:30:00`)], paging(false)),
      deal: (id) => (id === A ? status(404, PD_404_DEAL) : bare(500, PD_500_HTML)),
    });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.error).toBeNull();
    expect(r1.lookups).toMatchObject({ attempted: 2, landed: 0, failed: 2 });
    expect(r1.lookups?.last_error).toMatch(/^pipedrive_404: /);
    expect(await rollupRow(A)).toMatchObject({ pd_lookup_attempts: 3, pd_pipeline_id: null });
    expect(await rollupRow(B)).toMatchObject({ pd_lookup_attempts: 1 });
    expect(lastLine("sdr_ac_notes {")).toContain('"last_error":"pipedrive_404: ');
    // Two lookups, then the verifier's F78 re-read of B before it would act
    // (A's 404 is this tick's lookup answer, reused: missing => skipped_closed).
    expect(calls.filter((c) => /\/deals\/\d+$/.test(c.path))).toHaveLength(3);
    expect(await auditRow(A)).toMatchObject({ action: "skipped_closed" });

    stubPipedrive({ notes: () => envelope([], paging(false)), deal: () => bare(502, CF_502_HTML) });
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.lookups?.last_error).toMatch(/^pipedrive_502: /);
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: () => { throw new TypeError("fetch failed"); } });
    const r3 = await runIntentAudit(h.env, now());
    expect(r3.lookups?.last_error).toBe("pipedrive_unreachable: TypeError: fetch failed");
    expect(await rollupRow(B)).toMatchObject({ pd_lookup_attempts: 3 });
    // A landed lookup afterwards is clean too.
    stubPipedrive({ notes: () => envelope([flagged(70103, 801376, `${TODAY} 05:10:00`)], paging(false)), deal: (id) => rawDeal(id, 59) });
    const r4 = await runIntentAudit(h.env, now());
    expect(r4.lookups).toMatchObject({ landed: 1, last_error: null });
    const list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.json.rows).toHaveLength(3);
  }, SLOW);

  it("verifier: /deals/{id}/activities 500, POST /activities 400 echo body (terminal) and 503 (retried to the ceiling); sdr_intent_audit.last_error, summary line, GET /api/audit rows, PUT /api/audit/mode bodies", async () => {
    const A = 801401;
    const B = 801414;
    stubPipedrive({
      notes: () => envelope([flagged(70201, A), flagged(70202, B)], paging(false)),
      deal: (id) => rawDeal(id, 59),
      activities: () => bare(500, PD_500_HTML),
    });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.verify).toMatchObject({ checked: 2, retried: 2 });
    expect(r1.verify?.last_error).toMatch(/^pipedrive_500: <html>/);
    expect(await auditRow(A)).toMatchObject({ action: "pending", attempts: 1 });
    expect((await auditRow(A))?.last_error).toMatch(/^pipedrive_500: /);
    expect(lastLine("sdr_intent_audit {")).toContain('"last_error":"pipedrive_500: ');

    // Switch to active through the route (body scanned), then retry after 10 min.
    const sw = await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "active" } });
    expect(sw.status).toBe(200);
    expect(sw.json).toMatchObject({ ok: true, mode: { value: "active", updated_by: "qa@westpeak.example" }, backfill: { rows_reopened: 0 } });
    expect(lastLine("sdr_intent_audit mode_changed")).toContain('"mode":"active"');
    advanceMinutes(11);
    stubPipedrive({
      deal: (id) => rawDeal(id, 59),
      notes: () => envelope([], paging(false)),
      activities: () => envelope([rawActivity(1, "Unrelated task", `${TODAY} 06:00:00`)]),
      createActivity: (body) => (body.deal_id === A ? echo400(body) : status(503, PD_503)),
    });
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.verify).toMatchObject({ mode: "active", checked: 2, failed: 1, retried: 1 });
    const rowA = await auditRow(A);
    expect(rowA).toMatchObject({ action: "failed", attempts: 2 });
    expect(rowA?.last_error).toMatch(/^pipedrive_400: \{"success":false,"error":"Bad request: unknown field","error_info":"echo of request","data":\{"subject":"/);
    expect(await auditRow(B)).toMatchObject({ action: "pending", attempts: 2 });
    advanceMinutes(11);
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: (id) => rawDeal(id, 59), activities: () => envelope([]), createActivity: () => { throw new TypeError("fetch failed"); } });
    const r3 = await runIntentAudit(h.env, now());
    expect(r3.verify).toMatchObject({ checked: 1, failed: 1 });
    expect(await auditRow(B)).toMatchObject({ action: "failed", attempts: 3, last_error: "pipedrive_unreachable: TypeError: fetch failed" });

    const list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.json.rows.map((r: Record<string, unknown>) => r.action)).toEqual(["failed", "failed"]);
    expect(list.json.rows.every((r: Record<string, unknown>) => String(r.last_error).startsWith("pipedrive_"))).toBe(true);
    expect(list.json.rows.every((r: Record<string, unknown>) => DEEP_LINK.test(String(r.pipedrive_url)))).toBe(true);
    // Mode route bodies: same value no-op, back to shadow, bad json, bad mode, member.
    expect((await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "active" } })).json).toMatchObject({ backfill: { rows_reopened: 0 } });
    expect((await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "shadow" } })).json.mode.value).toBe("shadow");
    expect((await api("PUT", "/api/audit/mode", { cookie: admin, body: "{not json" })).status).toBe(400);
    expect((await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "banana" } })).status).toBe(400);
    expect((await api("PUT", "/api/audit/mode", { cookie: member, body: { mode: "shadow" } })).status).toBe(403);
    expect((await api("GET", "/api/audit?limit=0", { cookie: admin })).status).toBe(400);
  }, SLOW);

  it("D1 throws: a row-level failure, an unreadable mode, a failing verify batch and prune at the boundary, and the three routes' 503 audit_unavailable bodies", async () => {
    const A = 801427;
    const real = h.env.DB;
    // Row-level: the settle UPDATE throws; the attempt is burned and the detail stored.
    h.env.DB = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            // Both settles: SETTLE_SQL and the shadow one (F123).
            if (/^UPDATE sdr_intent_audit SET action = (\?1|CASE)/.test(sql)) throw new Error("D1_ERROR: database is locked: SQLITE_BUSY");
            return target.prepare(sql);
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    stubPipedrive({ notes: () => envelope([flagged(70301, A)], paging(false)), deal: (id) => rawDeal(id, 59) });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.error).toBeNull();
    expect(r1.verify).toMatchObject({ checked: 1, retried: 1 });
    expect(r1.verify?.last_error).toMatch(/^audit_row_failed: Error: D1_ERROR: database is locked/);
    expect(await auditRow(A)).toMatchObject({ action: "pending", attempts: 1, last_error: "audit_row_failed: Error: D1_ERROR: database is locked: SQLITE_BUSY" });
    expect(lastLine("sdr_intent_audit_row_failed")).toContain('"detail":"audit_row_failed: ');
    h.env.DB = real;

    // Unreadable mode: shadow, a warning, the row settles; PUT mode is a 503 body.
    await real.prepare("DROP TABLE sdr_settings").run();
    advanceMinutes(11);
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: (id) => rawDeal(id, 59) });
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.mode).toBe("shadow");
    expect(lastLine("sdr_intent_audit_mode_unreadable")).toMatch(/no such table: sdr_settings/);
    expect(await auditRow(A)).toMatchObject({ action: "would_create" });
    const sw = await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "active" } });
    expect(sw.status).toBe(503);
    expect(sw.json).toMatchObject({ ok: false, error: "audit_unavailable" });
    expect(sw.json.last_error).toMatch(/no such table: sdr_settings/);

    // The verify batch and the prune throw: verify_failed, then the boundary catch.
    await real.prepare("DROP TABLE sdr_ac_notes").run();
    const r3 = await runIntentAudit(h.env, now());
    expect(r3.verify?.last_error).toMatch(/no such table: sdr_ac_notes/);
    expect(r3.error).toMatch(/no such table: sdr_ac_notes/);
    expect(lastLine("sdr_intent_audit_verify_failed")).toMatch(/no such table/);
    expect(lastLine("sdr_intent_audit_failed")).toMatch(/no such table/);

    // GET /api/audit and POST backfill degrade to 503 with the D1 text.
    await real.prepare("DROP TABLE sdr_intent_audit").run();
    const list = await api("GET", "/api/audit", { cookie: admin });
    expect(list.status).toBe(503);
    expect(list.json.last_error).toMatch(/no such table: sdr_intent_audit/);
    await real.prepare("DROP TABLE sdr_ac_note_cursor").run();
    const bf = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf.status).toBe(503);
    expect(bf.json.last_error).toMatch(/no such table: sdr_ac_note_cursor/);
  }, SLOW);

  it("quota probe: GET /users/me 500 and transport TypeError; skipped:quota_unknown line with probe_error, backfill 409 bodies, 503 unconfigured, 409 live_cursor_unseeded, 409 backfill_running, 403 member", async () => {
    // No live cursor yet: the gate answers before any Pipedrive call.
    const calls = stubPipedrive({ me: () => bare(500, PD_500_HTML) });
    expect((await api("POST", "/api/admin/audit/backfill", { cookie: admin })).json).toEqual({ ok: false, error: "live_cursor_unseeded" });
    expect(calls).toHaveLength(0);
    // Seed the live cursor on an ok budget, then forget the budget.
    stubPipedrive({ notes: () => envelope([], paging(false)) });
    await h.tick(AUDIT_CRON);
    expect(await cursorRow(LIVE_CURSOR)).toMatchObject({ status: "caught_up" });
    await h.env.DB.prepare("DELETE FROM sdr_pipedrive_quota").run();
    stubPipedrive({ me: () => bare(500, PD_500_HTML) });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.skipped).toBe("quota_unknown");
    expect(lastLine("sdr_intent_audit {")).toMatch(/^sdr_intent_audit \{"skipped":"quota_unknown","probe_error":"pipedrive_500: <html>/);
    const bf1 = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf1.status).toBe(409);
    expect(bf1.json).toMatchObject({ error: "backfill_quota_unknown", quota_level: "unknown" });
    expect(bf1.json.probe_error).toMatch(/^pipedrive_500: <html>/);
    stubPipedrive({ me: () => { throw new TypeError("fetch failed"); } });
    const bf2 = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf2.json.probe_error).toBe("pipedrive_unreachable: TypeError: fetch failed");
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.skipped).toBe("quota_unknown");
    // Red budget: skipped with no probe.
    await h.seedQuota(100_000, 4_130_000);
    const r3 = await runIntentAudit(h.env, now());
    expect(r3.skipped).toBe("quota_red");
    expect((await api("POST", "/api/admin/audit/backfill", { cookie: admin })).json.error).toBe("backfill_quota_red");
    // Unset token: 503 from the route, skipped:unconfigured from the tick.
    const saved = h.env.PIPEDRIVE_API_TOKEN;
    delete h.env.PIPEDRIVE_API_TOKEN;
    expect((await api("POST", "/api/admin/audit/backfill", { cookie: admin })).json).toEqual({ ok: false, error: "pipedrive_unconfigured" });
    expect((await runIntentAudit(h.env, now())).skipped).toBe("unconfigured");
    h.env.PIPEDRIVE_API_TOKEN = saved;
    // Two overlapping backfill calls: exactly one 409 backfill_running.
    await h.seedQuota(3_000_000, 4_130_000);
    const slow = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return envelope([], paging(false));
    }) as unknown as AcStubOpts["notes"];
    stubPipedrive({ notes: slow });
    const [x, y] = await Promise.all([
      api("POST", "/api/admin/audit/backfill", { cookie: admin }),
      api("POST", "/api/admin/audit/backfill", { cookie: admin }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect([x.json.error, y.json.error]).toContain("backfill_running");
    expect((await api("POST", "/api/admin/audit/backfill", { cookie: member })).status).toBe(403);
  }, SLOW);
});

// ── Tier B: adversarial reflection (observations for finding F18) ───────────

describe("AUD-LOG-U-001 tier B: adversarial error shapes are scrubbed too (F18, fixed in hotfix 3)", () => {
  it("F18: a transport error whose message embeds the request URL (node-fetch v2 'request to <url> failed') on /notes, backfill, /users/me, /deals/{id}, /deals/{id}/activities and POST /activities", async () => {
    const A = 801440;

    // (a) /notes on the cron tick.
    stubPipedrive({ notes: (_s, _d, call) => f18Throw(call) });
    await h.tick(AUDIT_CRON);
    const live = await cursorRow(LIVE_CURSOR);
    expect(live?.last_error).toMatch(/^pipedrive_unreachable: FetchError: request to <pipedrive-url>/);
    observe("GET /notes transport error", "sdr_ac_note_cursor[ac_notes].last_error", live?.last_error);
    observe("GET /notes transport error", "console sdr_ac_notes line", lastLine("sdr_ac_notes {"));
    let list = await api("GET", "/api/audit", { cookie: admin });
    observe("GET /notes transport error", "GET /api/audit body indexer.last_error", list.json.indexer.last_error);

    // (b) /notes on the backfill route.
    const bf = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf.status).toBe(200);
    observe("backfill /notes transport error", "POST /api/admin/audit/backfill body last_error", bf.json.last_error);
    observe("backfill /notes transport error", "sdr_ac_note_cursor[ac_backfill].last_error", (await cursorRow(BACKFILL_CURSOR))?.last_error);
    observe("backfill /notes transport error", "console sdr_intent_audit backfill line", lastLine("sdr_intent_audit backfill {"));
    list = await api("GET", "/api/audit", { cookie: admin });
    observe("backfill /notes transport error", "GET /api/audit body indexer.backfill.last_error", list.json.indexer.backfill?.last_error);

    // (c) the quota probe.
    await h.env.DB.prepare("DELETE FROM sdr_pipedrive_quota").run();
    // The stub records the call before dispatching, so the real href is at hand.
    const probeCalls = stubPipedrive({ me: () => f18Throw(probeCalls.at(-1)!) });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.skipped).toBe("quota_unknown");
    observe("GET /users/me transport error", "console skipped:quota_unknown line (probe_error)", lastLine("sdr_intent_audit {"));
    const bf2 = await api("POST", "/api/admin/audit/backfill", { cookie: admin });
    expect(bf2.status).toBe(409);
    observe("GET /users/me transport error", "POST backfill 409 body probe_error", bf2.json.probe_error);
    await h.seedQuota(3_000_000, 4_130_000);

    // (d) the deal lookup.
    stubPipedrive({ notes: () => envelope([flagged(70401, A)], paging(false)), deal: (_id, call) => f18Throw(call) });
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.lookups?.last_error).toMatch(/^pipedrive_unreachable: FetchError: request to <pipedrive-url>/);
    observe("GET /deals/{id} transport error", "lookups.last_error (in-memory, logged)", r2.lookups?.last_error);
    observe("GET /deals/{id} transport error", "console sdr_ac_notes line (lookups.last_error)", lastLine("sdr_ac_notes {"));
    observe("GET /deals/{id} transport error", "sdr_ac_deal_rollup row (no last_error column)", JSON.stringify(await rollupRow(A)));

    // (e) the activities check (the row was verified in (d) already: activities default -> would_create; reopen it).
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'pending', check_after = ?1, attempts = 0 WHERE deal_id = ?2").bind(now().toISOString(), A).run();
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: () => envelope(null), activities: (_id, call) => f18Throw(call) });
    const r3 = await runIntentAudit(h.env, now());
    expect(r3.verify?.retried).toBe(1);
    observe("GET /deals/{id}/activities transport error", "sdr_intent_audit.last_error", (await auditRow(A))?.last_error);
    observe("GET /deals/{id}/activities transport error", "console sdr_intent_audit summary line", lastLine("sdr_intent_audit {"));
    list = await api("GET", "/api/audit", { cookie: admin });
    observe("GET /deals/{id}/activities transport error", "GET /api/audit body rows[].last_error", list.json.rows?.[0]?.last_error);

    // (f) the create, in active mode.
    await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "active" } });
    advanceMinutes(11);
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: (id) => rawDeal(id, 59), activities: () => envelope([]), createActivity: (_b, call) => f18Throw(call) });
    const r4 = await runIntentAudit(h.env, now());
    expect(r4.verify?.mode).toBe("active");
    expect((r4.verify?.retried ?? 0) + (r4.verify?.failed ?? 0)).toBe(1);
    observe("POST /activities transport error", "sdr_intent_audit.last_error", (await auditRow(A))?.last_error);
    observe("POST /activities transport error", "console sdr_intent_audit summary line", lastLine("sdr_intent_audit {"));
    list = await api("GET", "/api/audit", { cookie: admin });
    observe("POST /activities transport error", "GET /api/audit body rows[].last_error", list.json.rows?.[0]?.last_error);
  }, SLOW);

  it("F18: an upstream error BODY that reflects the request URL (429 on /notes, 500 on /deals/{id}, 400 on POST /activities)", async () => {
    const A = 801453;
    stubPipedrive({ notes: (_s, _d, call) => reflect(429, call) });
    await h.tick(AUDIT_CRON);
    const live = await cursorRow(LIVE_CURSOR);
    expect(live?.last_error).toMatch(/^pipedrive_429: \{"success":false/);
    observe("GET /notes 429 reflecting body", "sdr_ac_note_cursor[ac_notes].last_error", live?.last_error);
    observe("GET /notes 429 reflecting body", "console sdr_ac_notes line", lastLine("sdr_ac_notes {"));
    let list = await api("GET", "/api/audit", { cookie: admin });
    observe("GET /notes 429 reflecting body", "GET /api/audit body indexer.last_error", list.json.indexer.last_error);

    stubPipedrive({ notes: () => envelope([flagged(70501, A)], paging(false)), deal: (_id, call) => reflect(500, call) });
    const r1 = await runIntentAudit(h.env, now());
    expect(r1.lookups?.last_error).toMatch(/^pipedrive_500: /);
    observe("GET /deals/{id} 500 reflecting body", "console sdr_ac_notes line (lookups.last_error)", lastLine("sdr_ac_notes {"));

    await api("PUT", "/api/audit/mode", { cookie: admin, body: { mode: "active" } });
    advanceMinutes(11);
    stubPipedrive({ notes: () => envelope([], paging(false)), deal: (id) => rawDeal(id, 59), activities: () => envelope([]), createActivity: (body, call) => reflect(400, call, { data: body }) });
    const r2 = await runIntentAudit(h.env, now());
    expect(r2.verify?.failed).toBe(1);
    observe("POST /activities 400 reflecting body", "sdr_intent_audit.last_error", (await auditRow(A))?.last_error);
    observe("POST /activities 400 reflecting body", "console sdr_intent_audit summary line", lastLine("sdr_intent_audit {"));
    list = await api("GET", "/api/audit", { cookie: admin });
    observe("POST /activities 400 reflecting body", "GET /api/audit body rows[].last_error", list.json.rows?.[0]?.last_error);
  }, SLOW);
});
