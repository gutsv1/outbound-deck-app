// TASK-004-026: the P2 engine code-review fixes (code-review-p2.md).
//  M1  per-rule daily ELV ceiling (lg_la_elv_sends, migration 0071) +
//      a run that loads nothing is partial no_new_leads and counts toward
//      the 3-failure auto-disable.
//  M2  pull wall clock (LA_PULL_MAX_MINUTES) + long pulls shown stalled.
//  M3  block list / workspace dedupe re-checked before each load chunk.
//  m1  ELV upload 500/502/504 never retried (only 429/503/408).
//  m3  leads/add with LA_LOAD_TIMEOUT_MS.  m4 Run now / preflight refuse on
//      a stored 24h bounce >= 8% of >= 300.  m5 auto-disable card retried by
//      the sweep.  m7 campaign_not_active is a skip.
// Stubs: laengfx (Instantly + Slack), laloadfx (leads/add), laverfx (ELV).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, at, cid, DAY, engineOn, events, HOOK, KEYS, MIN, one, ruleRow, rows, runRow, seedBounce, seedRule, seedRun,
  setEnv, SLOW, stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import { addEmails, loadingRun, stubAddLeads, type AddCall } from "./helpers/laloadfx";
import { stubVerify, VER_ENV, type VerifyStub } from "./helpers/laverfx";
import { displayStatus, eventText, laDayKey, stalledNote } from "../lacore";
import { elvCeiling } from "../laelvcap";
import { evaluateRules } from "../laeval";
import { runLeadAutomation } from "../laengine";
import { handleLeadAutomationRuns } from "../laapi";
import { runLeadAutomationSweep } from "../laruns";
import { LA_ELV_CEILING_X, LA_LOAD_TIMEOUT_MS, LA_PULL_MAX_MINUTES, LA_STALL_MINUTES } from "../types";

let h: Harness; let up: Upstream; let adds: AddCall[]; let v: VerifyStub;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness(false);
  setEnv(h.env, { ...KEYS, ...VER_ENV });
  up = stubUpstream();
  adds = stubAddLeads(up);
  v = stubVerify(up);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
});

const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));
const today = laDayKey(T0);
const spent = async (ruleId: number) =>
  (await one(h, "SELECT sent FROM lg_la_elv_sends WHERE rule_id = ? AND day = ?", ruleId, today))?.sent ?? 0;
const setSpent = (ruleId: number, n: number) => h.env.DB.prepare(
  "INSERT OR REPLACE INTO lg_la_elv_sends (rule_id, day, sent, updated_at) VALUES (?, ?, ?, ?)").bind(ruleId, today, n, ago(MIN)).run();

/** Inlume rule (no MX), US leads (no language probe): the first verifying
 *  tick uploads to ELV. */
async function verifying(n: number, k: number, rule: Json = {}) {
  await engineOn(h);
  const ruleId = await seedRule(h, n, { brand: "inlume", daily_cap: 10, ...rule }, { workspace: "westpeak", brand: "Inlume" });
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "verifying", goal: 10,
    stock_before: 300, pulled: k, filtered_out: 0, eligible: k, workspace: "westpeak", brand: "inlume", cursor_json: '{"skipped":{}}' });
  for (let i = 1; i <= k; i++) {
    await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, country,
      state, created_at) VALUES (?, ?, 'westpeak', 'inlume', ?, ?, ?, 'US', 'candidate', ?)`)
      .bind(runId, ruleId, cid(n), `e${i}-${n}.example`, `jane@e${i}-${n}.example`, T0.toISOString()).run();
  }
  return { ruleId, runId };
}

describe("TASK-004-026 M1 ELV daily ceiling", () => {
  it("P2FIX-M1-001 ceiling = daily_cap x LA_ELV_CEILING_X, the setting overrides the multiplier", () => {
    expect(LA_ELV_CEILING_X).toBe(3);
    expect(elvCeiling(200, null)).toBe(600);
    expect(elvCeiling(200, "2")).toBe(400);
    expect(elvCeiling(200, "1.5")).toBe(300);
    for (const bad of ["", "0", "-1", "abc"]) expect(elvCeiling(200, bad)).toBe(600);
  });

  it("P2FIX-M1-002 the upload counts the addresses sent per rule per Pacific day", async () => {
    const { ruleId, runId } = await verifying(1, 3);
    await tick();
    expect(v.uploads).toHaveLength(1);
    expect(await spent(ruleId)).toBe(3);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying" });
  }, SLOW);

  it("P2FIX-M1-003 less room than the list: only the room is sent, the rest are never sent", async () => {
    const { ruleId, runId } = await verifying(1, 5, { daily_cap: 2 }); // ceiling 6
    await setSpent(ruleId, 4);
    await tick();
    expect(v.uploads).toEqual([["jane@e1-1.example", "jane@e2-1.example"]]);
    expect(await spent(ruleId)).toBe(6);
    expect((await texts(runId)).join(" ")).toContain("3 more were not sent: today's EmailListVerify limit for this rule (6) is reached.");
    await tick(at(MIN));
    await tick(at(2 * MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ stage: "loading", verified: 2 });
    expect(JSON.parse(r.verify_json)).toMatchObject({ not_sent: 3 });
  }, SLOW);

  it("P2FIX-M1-004 no room left at upload: skipped elv_ceiling_reached, no ELV call, candidates freed", async () => {
    const { ruleId, runId } = await verifying(1, 3, { daily_cap: 2 });
    await setSpent(ruleId, 6);
    await tick();
    expect(v.n.upload).toBe(0);
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "elv_ceiling_reached" });
    const st = await rows(h, "SELECT state, exclude_reason FROM lg_la_leads WHERE run_id = ?", runId);
    expect(st.every((l) => l.state === "excluded" && l.exclude_reason === "elv_ceiling")).toBe(true);
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(0);
  }, SLOW);

  it("P2FIX-M1-005 the day count is per Pacific day: yesterday's sends do not block today", async () => {
    const { ruleId } = await verifying(1, 2, { daily_cap: 1 });
    await h.env.DB.prepare("INSERT INTO lg_la_elv_sends (rule_id, day, sent, updated_at) VALUES (?, ?, 99, ?)")
      .bind(ruleId, laDayKey(new Date(T0.getTime() - DAY)), ago(DAY)).run();
    await tick();
    expect(v.uploads).toHaveLength(1);
    expect(await spent(ruleId)).toBe(2);
  }, SLOW);

  it("P2FIX-M1-006 a 503 / 429 / 408 upload gives the count back and retries", async () => {
    for (const status of [503, 429, 408]) {
      v.n.upload = 0;
      v.elvFault = (k, n) => (k === "upload" && n === 1 ? new Response("busy", { status }) : undefined);
      const { ruleId, runId } = await verifying(status, 2);
      await tick();
      expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", attempts: 1 });
      expect(await spent(ruleId)).toBe(0);
    }
  }, SLOW);
});

describe("TASK-004-026 m1 ELV upload 5xx", () => {
  it("P2FIX-m1-001 a 500 / 502 / 504 upload fails the run at once (never sent again), the count stays", async () => {
    for (const status of [500, 502, 504]) {
      v.elvFault = (k) => (k === "upload" ? new Response("bad gateway", { status }) : undefined);
      const before = v.n.upload;
      const { ruleId, runId } = await verifying(status, 2);
      await tick();
      expect(v.n.upload - before).toBe(1);
      const r = await runRow(h, runId);
      expect(r).toMatchObject({ status: "failed", failure_code: "elv_unavailable", attempts: 0 });
      expect(r.failure_reason).toContain("not sent again");
      expect(await spent(ruleId)).toBe(2);
      await tick(at(10 * MIN));
      expect(v.n.upload - before).toBe(1);
    }
  }, SLOW);
});

/** Re-install leads/add with the ledger knobs (and the ELV stub over it). */
function ledger(o: Parameters<typeof stubAddLeads>[1]) {
  vi.unstubAllGlobals();
  up = stubUpstream({ slack: up.slack });
  adds = stubAddLeads(up, o);
  v = stubVerify(up);
}

describe("TASK-004-026 M1 a run that loads nothing", () => {
  it("P2FIX-M1-020 every lead already in the workspace: partial no_new_leads (alerted), the failure streak goes up", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 3);
    ledger({ inWorkspace: { westpeak: ["jane@v1.example", "jane@v2.example", "jane@v3.example"] } });
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "partial", failure_code: "no_new_leads", loaded: 0, skipped_existing: 3, load_failed: 0 });
    expect(r.failure_reason).toContain("3 skipped by Instantly");
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(1);
    expect(up.slack.some((t) => t.includes("partly failed"))).toBe(true);
  }, SLOW);

  it("P2FIX-M1-021 the third zero-load run in a row auto-disables the rule; a run that loads resets the streak", async () => {
    const a = await loadingRun(h, 1, 2);
    await h.env.DB.prepare("UPDATE lg_la_rules SET consecutive_failures = 2 WHERE id = ?").bind(a.ruleId).run();
    ledger({ inWorkspace: { westpeak: ["jane@v1.example", "jane@v2.example"] } });
    await tick();
    expect(await ruleRow(h, a.ruleId)).toMatchObject({ state: "auto_disabled", disabled_reason: "consecutive_failures",
      consecutive_failures: 3, alert_state: "sent" });
    expect(up.slack.some((t) => /3 failed runs in a row/.test(t) && t.includes("no_new_leads"))).toBe(true);

    const b = await loadingRun(h, 2, 2);
    await h.env.DB.prepare("UPDATE lg_la_rules SET consecutive_failures = 2 WHERE id = ?").bind(b.ruleId).run();
    ledger({});
    await tick();
    expect(await runRow(h, b.runId)).toMatchObject({ status: "done", loaded: 2 });
    expect(await ruleRow(h, b.ruleId)).toMatchObject({ state: "enabled", consecutive_failures: 0 });
  }, SLOW);
});

describe("TASK-004-026 M3 block list / dedupe right before each chunk", () => {
  it("P2FIX-M3-001 newly blocked addresses / domains and domains loaded since are excluded, never sent", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 5);
    const at0 = T0.toISOString();
    await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, state,
      elv_result, created_at) VALUES (?, ?, 'westpeak', 'cloudpeak', ?, 'shop.acme.example', 'jane@shop.acme.example', 'verified', 'ok', ?)`)
      .bind(runId, ruleId, cid(1), at0).run();
    const other = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "done", started_at: ago(DAY) });
    await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, state,
      created_at) VALUES (?, ?, 'westpeak', 'cloudpeak', ?, 'acme.example', 'bob@acme.example', 'uploaded', ?)`)
      .bind(other, ruleId, cid(1), at0).run();
    for (const [kind, value] of [["dnc", "jane@v1.example"], ["client", "v2.example"]]) {
      await h.env.DB.prepare("INSERT INTO lg_blocklist (kind, value, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .bind(kind, value, at0, at0).run();
    }
    await h.env.DB.prepare("INSERT INTO lg_cz_rows (id, job_id, seq, idx, domain, load_status) VALUES (1, 'j1', 0, 1, 'v3.example', 'uploaded')").run();
    await tick();
    expect(adds).toHaveLength(1);
    expect(addEmails(adds[0]).sort()).toEqual(["jane@v4.example", "jane@v5.example"]);
    const ex = await rows(h, "SELECT domain, exclude_reason FROM lg_la_leads WHERE run_id = ? AND state = 'excluded' ORDER BY domain", runId);
    expect(ex).toEqual([
      { domain: "shop.acme.example", exclude_reason: "duplicate_domain" },
      { domain: "v1.example", exclude_reason: "blocklisted" },
      { domain: "v2.example", exclude_reason: "blocklisted" },
      { domain: "v3.example", exclude_reason: "duplicate_domain" },
    ]);
    expect(await runRow(h, runId)).toMatchObject({ status: "done", loaded: 2, skipped_existing: 0 });
    expect((await texts(runId)).join(" ")).toContain("4 leads were left out just before loading");
  }, SLOW);

  it("P2FIX-M3-002 a chunk left with nothing after the check sends nothing; the run is partial no_new_leads", async () => {
    const { runId } = await loadingRun(h, 1, 1);
    await h.env.DB.prepare("INSERT INTO lg_blocklist (kind, value, created_at, updated_at) VALUES ('dnc', 'v1.example', ?, ?)")
      .bind(T0.toISOString(), T0.toISOString()).run();
    await tick();
    expect(adds).toHaveLength(0);
    expect(await runRow(h, runId)).toMatchObject({ status: "partial", failure_code: "no_new_leads", loaded: 0 });
  }, SLOW);
});

describe("TASK-004-026 m3 leads/add deadline", () => {
  it("P2FIX-m3-001 leads/add gets LA_LOAD_TIMEOUT_MS (60 s), not the 10 s read default", () => {
    expect(LA_LOAD_TIMEOUT_MS).toBe(60_000);
    const src = readFileSync(new URL("../laload.ts", import.meta.url), "utf8");
    expect(src).toMatch(/addLeads\(env, key, run\.campaign_id as string, body, idem, LA_LOAD_TIMEOUT_MS\)/);
  });
});

/** An enabled rule on campaign n + a queued manual run (preflight next). */
async function queuedRun(n: number, rule: Json = {}, camp: Json = {}) {
  await engineOn(h);
  const ruleId = await seedRule(h, n, { daily_cap: 100, ...rule }, camp);
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), trigger: "manual" });
  return { ruleId, runId };
}
/** Slack fails (HTTP 500) for the next `n` posts, then the laengfx stub answers. */
function slackFails(n: number) {
  const prev = globalThis.fetch;
  let left = n;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(HOOK) && left > 0) { left -= 1; return new Response("boom", { status: 500 }); }
    return prev(input as RequestInfo, init);
  });
}

describe("TASK-004-026 preflight refusals (M1, m4, m7) + evaluation", () => {
  it("P2FIX-M1-030 preflight skips elv_ceiling_reached before any upstream call", async () => {
    const { ruleId, runId } = await queuedRun(1);
    await setSpent(ruleId, 300);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "elv_ceiling_reached" });
    expect(up.calls.filter((c) => !c.origin.startsWith("https://hooks.slack."))).toHaveLength(0);
  }, SLOW);

  it("P2FIX-M1-031 the evaluation does not queue a rule whose ELV ceiling is used (check result elv_ceiling)", async () => {
    await engineOn(h);
    const ruleId = await seedRule(h, 1, { daily_cap: 100 });
    await seedBounce(h, 1, 100, 1);
    await setSpent(ruleId, 300);
    let out = await evaluateRules(h.env, T0);
    expect(out.results[ruleId]).toBe("elv_ceiling");
    expect(out.queued).toEqual([]);
    expect((await ruleRow(h, ruleId)).last_check_result).toBe("elv_ceiling");
    await setSpent(ruleId, 299);
    out = await evaluateRules(h.env, T0);
    expect(out.results[ruleId]).toBe("triggered");
  }, SLOW);

  it("P2FIX-m4-010 preflight: stored 24h bounce >= 8% of >= 300 -> rule auto-disabled (bounce_rate), run skipped", async () => {
    const { ruleId, runId } = await queuedRun(1);
    await seedBounce(h, 1, 400, 32, ago(3 * 3_600_000)); // stale figures still refuse
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "rule_disabled" });
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "auto_disabled", disabled_reason: "bounce_rate" });
    expect(up.calls.filter((c) => !c.origin.startsWith("https://hooks.slack."))).toHaveLength(0);
  }, SLOW);

  it("P2FIX-m7-001 preflight: an inactive campaign is a skip and leaves the failure streak alone", async () => {
    const { ruleId, runId } = await queuedRun(1, {}, { status: 2 });
    await h.env.DB.prepare("UPDATE lg_la_rules SET consecutive_failures = 2 WHERE id = ?").bind(ruleId).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "campaign_not_active", alert_state: null });
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "enabled", consecutive_failures: 2 });
  }, SLOW);
});

describe("TASK-004-026 m5 auto-disable Slack card retry", () => {
  it("P2FIX-m5-001 a failed card stays pending and the sweep posts it on the back-off ladder", async () => {
    slackFails(1);
    const { ruleId } = await queuedRun(1);
    await seedBounce(h, 1, 400, 40);
    await tick();
    let r = await ruleRow(h, ruleId);
    expect(r).toMatchObject({ state: "auto_disabled", alert_state: "pending", alert_attempts: 1 });
    expect(r.alert_text).toContain("bounce rate");
    expect(up.slack).toHaveLength(0);
    await runLeadAutomationSweep(h.env, at(10 * MIN));
    r = await ruleRow(h, ruleId);
    expect(r).toMatchObject({ alert_state: "sent", alert_attempts: 2 });
    expect(up.slack).toHaveLength(1);
    await runLeadAutomationSweep(h.env, at(30 * MIN));
    expect(up.slack).toHaveLength(1);
  }, SLOW);

  it("P2FIX-m5-002 no webhook: the card is unconfigured, never retried", async () => {
    setEnv(h.env, { SLACK_WEBHOOK_LEAD_AUTOMATION: undefined, SLACK_WEBHOOK_LEAD_GATE: undefined, SLACK_WEBHOOK_URL: undefined });
    const { ruleId } = await queuedRun(1);
    await seedBounce(h, 1, 400, 40);
    await tick();
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "auto_disabled", alert_state: "unconfigured", alert_attempts: 0 });
  }, SLOW);
});

/** A run in running/pulling with `k` candidates already pulled. */
async function pulling(n: number, k: number, cursor: Json) {
  await engineOn(h);
  const ruleId = await seedRule(h, n, { daily_cap: 100 });
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "pulling", goal: 100,
    pulled: k + 2, filtered_out: 2, eligible: k, cursor_json: JSON.stringify(cursor) });
  for (let i = 1; i <= k; i++) {
    await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, country,
      state, created_at) VALUES (?, ?, 'westpeak', 'cloudpeak', ?, ?, ?, 'US', 'candidate', ?)`)
      .bind(runId, ruleId, cid(n), `p${i}.example`, `jane@p${i}.example`, T0.toISOString()).run();
  }
  return { ruleId, runId };
}
const bwCalls = () => up.calls.filter((c) => c.origin === "https://api.builtwith.com");

describe("TASK-004-026 M2 pull wall clock", () => {
  it("P2FIX-M2-001 the first pulling tick stamps cursor_json.since", async () => {
    const { runId } = await pulling(1, 0, { skipped: {} });
    await tick();
    expect(JSON.parse((await runRow(h, runId)).cursor_json)).toMatchObject({ since: T0.toISOString() });
  }, SLOW);

  it("P2FIX-M2-002 past LA_PULL_MAX_MINUTES with candidates: on to filtering with what it has, no BuiltWith call", async () => {
    expect(LA_PULL_MAX_MINUTES).toBe(45);
    const { runId } = await pulling(1, 3, { skipped: {}, since: ago(46 * MIN) });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "filtering" });
    expect(bwCalls()).toHaveLength(0);
    expect((await texts(runId)).join(" ")).toContain("Pulling stopped after 45 minutes");
  }, SLOW);

  it("P2FIX-M2-003 past the limit with nothing eligible: failed source_exhausted", async () => {
    const { runId } = await pulling(1, 0, { skipped: {}, since: ago(45 * MIN) });
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "failed", failure_code: "source_exhausted" });
    expect(r.failure_reason).toContain("45 minutes");
    expect(bwCalls()).toHaveLength(0);
  }, SLOW);

  it("P2FIX-M2-004 under the limit the pull goes on", async () => {
    const { runId } = await pulling(1, 3, { skipped: {}, since: ago(44 * MIN) });
    await tick();
    expect(bwCalls().length).toBeGreaterThan(0);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling" });
  }, SLOW);

  it("P2FIX-M2-005 a run on the retry ladder past the limit finishes its ladder (precise code), then stops", async () => {
    const { runId } = await pulling(1, 0, { skipped: {}, since: ago(50 * MIN) });
    await h.env.DB.prepare("UPDATE lg_la_runs SET attempts = 1 WHERE id = ?").bind(runId).run();
    await tick();
    expect(bwCalls()).toHaveLength(1);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", attempts: 2 });
  }, SLOW);

  it("P2FIX-M2-010 a pull older than LA_STALL_MINUTES shows stalled even with a fresh heartbeat", async () => {
    const fresh = { status: "running", heartbeat_at: ago(MIN), started_at: ago(60 * MIN) };
    expect(displayStatus({ ...fresh, pull_since: ago((LA_STALL_MINUTES - 1) * MIN) }, T0)).toBe("running");
    expect(displayStatus({ ...fresh, pull_since: ago(LA_STALL_MINUTES * MIN) }, T0)).toBe("stalled");
    expect(displayStatus({ ...fresh, pull_since: null }, T0)).toBe("running");
    expect(stalledNote("engine", ago(MIN), T0, ago(40 * MIN))).toMatch(/^Pulling from BuiltWith for .+ moves on with what it has after 45 minutes\.$/);
  });

  it("P2FIX-M2-011 the runs list: a long pull is in the stalled filter (with its note), not in running", async () => {
    const long = await pulling(1, 0, { skipped: {}, since: ago(40 * MIN) });
    const short = await pulling(2, 0, { skipped: {}, since: ago(5 * MIN) });
    for (const id of [long.runId, short.runId]) {
      await h.env.DB.prepare("UPDATE lg_la_runs SET heartbeat_at = ? WHERE id = ?").bind(ago(MIN), id).run();
    }
    const list = async (status: string) => {
      const res = await handleLeadAutomationRuns(h.env, new URL(`https://x.test/api/lead-automation/runs?status=${status}`), T0);
      return ((await res.json()) as Json).runs as Json[];
    };
    const stalled = await list("stalled");
    expect(stalled.map((r) => r.id)).toEqual([long.runId]);
    expect(stalled[0]).toMatchObject({ display_status: "stalled" });
    expect(stalled[0].status_note).toContain("Pulling from BuiltWith");
    expect((await list("running")).map((r) => r.id)).toEqual([short.runId]);
    expect((await list("problems")).map((r) => r.id)).toEqual([long.runId]);
  }, SLOW);
});
