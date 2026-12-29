// ENG-UNIT-035, ENG-INT-013 (tick half), ENG-INT-014..020: evaluateRules
// (src/laeval.ts) on the minute cron -- the 24h bounce read, auto-disable,
// the stock-low trigger, cooldown, one open run, the Pacific-day cap.
// The engine is made available through env LA_ENGINE_AVAILABLE = "1"
// (helpers/laengfx KEYS), which h.tick() sees too. Upstreams are the
// recording stub of helpers/laengfx.ts; the real network is never reached.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, analyticsCalls, at, cid, DAY, engineOn, events, HOUR, instantly, KEYS, MIN, one, others, ruleLog, ruleRow,
  rows, seedBounce, seedCamp, seedRule, seedRun, setEnv, setting, SLOW, stubUpstream, T0, type Upstream,
} from "./helpers/laengfx";
import { campaignAnalytics } from "../instantly";
import { eventText } from "../lacore";
import { evaluateRules } from "../laengine";
import { handleRuleRun } from "../larules";
import type { SdrUser } from "../types";


let h: Harness; let up: Upstream;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness(false);
  setEnv(h.env, KEYS);
  up = stubUpstream();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
});

const openRuns = (ruleId: number) => rows(h, "SELECT * FROM lg_la_runs WHERE rule_id = ? AND status IN ('queued', 'running')", ruleId);
const fresh = (n: number, sent = 1000, bounced = 10) => { up.analytics[cid(n)] = { sent, bounced }; };

describe("ENG-UNIT-035 campaignAnalytics from/to", () => {
  it("ENG-UNIT-035 LA-U-035 a range adds start_date/end_date; no range sends exactly the old query; a bad range sends nothing", async () => {
    fresh(1, 400, 4);
    const r = await campaignAnalytics(h.env, "k-westpeak", [cid(1)], undefined, { from: "2026-12-02", to: "2026-12-03" });
    expect(r).toMatchObject({ ok: true, data: [{ id: cid(1), sent: 400, bounced: 4 }] });
    expect(Object.fromEntries(instantly(up)[0].query)).toEqual({ ids: cid(1), start_date: "2026-12-02", end_date: "2026-12-03" });
    await campaignAnalytics(h.env, "k-westpeak", [cid(1)]);
    expect([...instantly(up)[1].query.keys()]).toEqual(["ids"]);
    const bad = await campaignAnalytics(h.env, "k-westpeak", [cid(1)], undefined, { from: "yesterday", to: "2026-12-03" });
    expect(bad).toMatchObject({ ok: false, error: "bad_range" });
    expect(instantly(up)).toHaveLength(2);
  }, SLOW);
});

describe("ENG-INT-014 engine off", () => {
  it("ENG-INT-014 LA-ENG-001 switch absent / not the literal on: no run, no upstream call, last check engine_off", async () => {
    const id = await seedRule(h, 1, {}, { leads_left: 10 });
    for (const v of [null, "off", "ON", "true"]) {
      if (v) await setting(h, "lead_automation.engine", v);
      const r = await evaluateRules(h.env, T0);
      expect(r).toMatchObject({ skipped: "engine_off", queued: [] });
    }
    expect(await openRuns(id)).toEqual([]);
    expect(up.calls).toEqual([]);
    expect(await ruleRow(h, id)).toMatchObject({ last_check_result: "engine_off", state: "enabled" });
  }, SLOW);
});

describe("ENG-INT-015 stock trigger", () => {
  it("ENG-INT-015 LA-ENG-002 stock 499 < 500 queues ONE stock_low run with started_at and the engine's created text", async () => {
    await engineOn(h);
    const id = await seedRule(h, 1, {}, { leads_left: 499 });
    fresh(1);
    const r = await evaluateRules(h.env, T0);
    expect(r.results[id]).toBe("triggered");
    const runs = await openRuns(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ origin: "engine", trigger: "stock_low", status: "queued", source: "builtwith",
      started_at: T0.toISOString(), created_at: T0.toISOString(), next_attempt_at: T0.toISOString(),
      campaign_id: cid(1), workspace: "westpeak", brand: "cloudpeak", technologies_json: '["Shopify"]' });
    expect(runs[0].run_key).toMatch(/^la_[0-9a-z]+$/);
    expect(await ruleRow(h, id)).toMatchObject({ last_run_id: runs[0].id, last_check_result: "triggered", last_check_at: T0.toISOString() });
    const ev = await events(h, runs[0].id);
    expect(ev.map((e) => e.kind)).toEqual(["created"]);
    expect(eventText("created", JSON.parse(ev[0].detail_json))).toBe("Run queued: 499 unsent leads, below the rule's minimum of 500.");
    expect(others(up)).toEqual([]);
  }, SLOW);

  it("ENG-INT-015 LA-ENG-002 at threshold, capped, null and stale stock queue nothing", async () => {
    await engineOn(h);
    const ids = [
      await seedRule(h, 1, {}, { leads_left: 500 }),
      await seedRule(h, 2, {}, { leads_left: 1500, capped: 1 }),
      await seedRule(h, 3, {}, { leads_left: null }),
      await seedRule(h, 4, {}, { leads_left: 10, fetched_at: ago(121 * MIN) }),
    ];
    for (const n of [1, 2, 3, 4]) fresh(n);
    const r = await evaluateRules(h.env, T0);
    expect(ids.map((i) => r.results[i])).toEqual(["stock_ok", "stock_ok", "stock_unknown", "stock_unknown"]);
    expect(await rows(h, "SELECT id FROM lg_la_runs")).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-016 one open run", () => {
  it("ENG-INT-016 LA-ENG-003 an open run answers run_active; two overlapping evaluations make one run", async () => {
    await engineOn(h);
    const a = await seedRule(h, 1, {}, { leads_left: 10 });
    await seedRun(h, { rule_id: a, campaign_id: cid(1), status: "running", stage: "pulling", started_at: ago(3 * HOUR) });
    const b = await seedRule(h, 2, {}, { leads_left: 10 });
    fresh(1); fresh(2);
    const [r1, r2] = await Promise.all([evaluateRules(h.env, T0), evaluateRules(h.env, T0)]);
    expect(r1.results[a]).toBe("run_active");
    expect([r1.results[b], r2.results[b]].sort()).toEqual(["run_active", "triggered"]);
    expect(await openRuns(a)).toHaveLength(1);
    expect(await openRuns(b)).toHaveLength(1);
  }, SLOW);
});

describe("ENG-INT-017 cooldown", () => {
  it("ENG-INT-017 LA-ENG-004 no automatic run within 60 min of the last engine run; at 61 min it queues; Run now ignores it", async () => {
    await engineOn(h);
    const id = await seedRule(h, 1, {}, { leads_left: 10 });
    fresh(1);
    await seedRun(h, { rule_id: id, campaign_id: cid(1), status: "done", loaded: 5, started_at: ago(59 * MIN), finished_at: ago(50 * MIN) });
    expect((await evaluateRules(h.env, T0)).results[id]).toBe("cooldown");
    expect(await openRuns(id)).toEqual([]);
    // Run now: no cooldown check (larules QUEUE_RUN_SQL), so it queues at once.
    const admin = { id: 1, email: "adam@westpeak.example", role: "admin", app_role: "super_admin", client_id: null } as unknown as SdrUser;
    const res = await handleRuleRun(h.env, admin, new Request("https://x/", { method: "POST", body: '{"confirm":true}' }), id, T0);
    expect(res.status).toBe(202);
    const run = (await openRuns(id))[0];
    expect(run).toMatchObject({ trigger: "manual", started_at: T0.toISOString() });
    const ev = await events(h, run.id);
    expect(eventText("created", JSON.parse(ev[0].detail_json))).toBe("Run queued by adam@westpeak.example (Run now).");
    // 61 minutes after the last automatic one, with no open run: queues.
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'skipped', started_at = ? WHERE id = ?").bind(ago(61 * MIN), run.id).run();
    expect((await evaluateRules(h.env, at(2 * MIN))).results[id]).toBe("triggered");
  }, SLOW);
});

describe("ENG-INT-018 24h bounce read", () => {
  it("ENG-INT-018 LA-ENG-018 one analytics GET per workspace (yesterday..today UTC, live-rule campaigns only), stored, re-read after 30 min", async () => {
    await engineOn(h);
    await seedRule(h, 1, {}, { leads_left: 900 });
    await seedRule(h, 2, {}, { leads_left: 900 });
    await seedRule(h, 3, { workspace: "pelicaniq", brand: "pelicaniq" }, { leads_left: 900, workspace: "pelicaniq", brand: "Pelican" });
    await seedCamp(h, 9, {}); // no rule: never asked for
    for (const n of [1, 2, 3, 9]) fresh(n, 400 + n, n);
    await evaluateRules(h.env, T0);
    const calls = analyticsCalls(up);
    expect(calls.map((c) => c.ws).sort()).toEqual(["pelicaniq", "westpeak"]);
    const wp = calls.find((c) => c.ws === "westpeak")!;
    expect(wp.query.getAll("ids").sort()).toEqual([cid(1), cid(2)]);
    expect([wp.query.get("start_date"), wp.query.get("end_date")]).toEqual(["2026-12-02", "2026-12-03"]);
    expect(await rows(h, "SELECT campaign_id, sent_24h, bounced_24h, checked_at FROM lg_la_bounce_24h ORDER BY campaign_id")).toEqual(
      [1, 2, 3].map((n) => ({ campaign_id: cid(n), sent_24h: 400 + n, bounced_24h: n, checked_at: T0.toISOString() })));
    expect(await one(h, "SELECT calls FROM sdr_mh_calls WHERE workspace = 'westpeak'")).toEqual({ calls: 1 });
    await evaluateRules(h.env, at(29 * MIN));
    expect(analyticsCalls(up)).toHaveLength(2);
    await evaluateRules(h.env, at(30 * MIN));
    expect(analyticsCalls(up)).toHaveLength(4);
  }, SLOW);

  it("ENG-INT-018 LA-ENG-018 EC-028 a failed or unbudgeted read: bounce unknown, no auto-disable, no trigger", async () => {
    await engineOn(h);
    const a = await seedRule(h, 1, {}, { leads_left: 10 });
    await seedBounce(h, 1, 1000, 500, ago(40 * MIN)); // stored "disable" figure, due for a re-read
    up.fault = (c) => (c.path === "/api/v2/campaigns/analytics" ? new Response("x", { status: 503 }) : undefined);
    const r = await evaluateRules(h.env, T0);
    expect(r.results[a]).toBe("bounce_unknown");
    expect(r.bounce.failed).toEqual(["westpeak"]);
    expect(await ruleRow(h, a)).toMatchObject({ state: "enabled", last_check_result: "bounce_unknown" });
    expect(await openRuns(a)).toEqual([]);
    expect(up.slack).toEqual([]);
    // Budget exhausted: nothing is sent at all.
    up.fault = undefined;
    await h.env.DB.prepare("INSERT OR REPLACE INTO sdr_mh_calls (workspace, day, calls) VALUES ('westpeak', '2026-12-03', 100000)").run();
    const before = analyticsCalls(up).length;
    expect((await evaluateRules(h.env, at(MIN))).results[a]).toBe("bounce_unknown");
    expect(analyticsCalls(up)).toHaveLength(before);
  }, SLOW);
});

describe("ENG-INT-019 / ENG-INT-020 auto-disable", () => {
  it("ENG-INT-019 LA-ENG-022 8.00%/300 disables once (log actor system, one card); 7.99% and 50%/299 do not", async () => {
    await engineOn(h);
    const hit = await seedRule(h, 1, {}, { leads_left: 900 });
    const under = await seedRule(h, 2, {}, { leads_left: 900 });
    const thin = await seedRule(h, 3, {}, { leads_left: 10 });
    fresh(1, 300, 24); fresh(2, 10_000, 799); fresh(3, 299, 150);
    const r = await evaluateRules(h.env, T0);
    expect([r.results[hit], r.results[under], r.results[thin]]).toEqual(["auto_disabled", "stock_ok", "triggered"]);
    expect(await ruleRow(h, hit)).toMatchObject({ state: "auto_disabled", disabled_reason: "bounce_rate",
      disabled_detail: "8.0% of 300 sends", updated_by: "system", last_check_result: "auto_disabled" });
    expect(await ruleRow(h, under)).toMatchObject({ state: "enabled" });
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toContain(":octagonal_sign: *Lead rule auto-disabled* — Rule 1");
    expect(up.slack[0]).toContain("bounce rate 8.0% (limit 8%)");
    for (const m of [1, 2, 31]) await evaluateRules(h.env, at(m * MIN));
    expect(up.slack).toHaveLength(1);
    const log = await ruleLog(h);
    expect(log.map((l) => [l.rule_id, l.actor, l.action])).toEqual([[hit, "system", "auto_disable"]]);
    expect(JSON.parse(log[0].detail_json)).toEqual({ before: { state: "enabled" },
      after: { state: "auto_disabled", disabled_reason: "bounce_rate", disabled_detail: "8.0% of 300 sends" } });
  }, SLOW);

  it("ENG-INT-020 LA-ENG-021 status -1 / -2 / -99 auto-disable with one card each; manual pause (2) is campaign_not_active", async () => {
    await engineOn(h);
    const ids = [];
    for (const [n, status] of [[1, -1], [2, -2], [3, -99], [4, 2]]) {
      ids.push(await seedRule(h, n, {}, { leads_left: 10, status }));
      fresh(n);
    }
    const r = await evaluateRules(h.env, T0);
    expect(ids.map((i) => r.results[i])).toEqual(["auto_disabled", "auto_disabled", "auto_disabled", "campaign_not_active"]);
    expect((await rows(h, "SELECT state, disabled_reason, disabled_detail FROM lg_la_rules ORDER BY id"))).toEqual([
      { state: "auto_disabled", disabled_reason: "campaign_auto_paused", disabled_detail: "Unhealthy" },
      { state: "auto_disabled", disabled_reason: "campaign_auto_paused", disabled_detail: "Bounce protect" },
      { state: "auto_disabled", disabled_reason: "campaign_auto_paused", disabled_detail: "Suspended" },
      { state: "enabled", disabled_reason: null, disabled_detail: null },
    ]);
    expect(up.slack).toHaveLength(3);
    expect(up.slack[0]).toContain("Instantly auto-paused the campaign (Unhealthy)");
    await evaluateRules(h.env, at(MIN));
    expect(up.slack).toHaveLength(3);
    expect(await rows(h, "SELECT id FROM lg_la_runs")).toEqual([]);
  }, SLOW);
});

describe("daily cap on the Pacific day", () => {
  it("ENG-INT-015 LA-ENG-006 EC-037 loads before 08:00Z count for the previous PT day; today's count reaching the cap is cap_reached", async () => {
    await engineOn(h);
    const a = await seedRule(h, 1, { daily_cap: 1000 }, { leads_left: 10 });
    const b = await seedRule(h, 2, { daily_cap: 1000 }, { leads_left: 10 });
    fresh(1); fresh(2);
    // T0 = 21:00Z = 13:00 PT. 07:00Z is 23:00 PT yesterday; 09:00Z is 01:00 PT today.
    await seedRun(h, { rule_id: a, status: "done", loaded: 1000, started_at: "2026-12-03T07:00:00.000Z" });
    await seedRun(h, { rule_id: b, status: "done", loaded: 1000, started_at: "2026-12-03T09:00:00.000Z" });
    const r = await evaluateRules(h.env, T0);
    expect([r.results[a], r.results[b]]).toEqual(["triggered", "cap_reached"]);
  }, SLOW);
});

describe("ENG-INT-013 auto-disable through the real cron", () => {
  it("ENG-INT-013 LA-RL-011 a tick auto-disables a rule: one log row, actor system, before/after; scheduled() resolves", async () => {
    await engineOn(h);
    const id = await seedRule(h, 1, {}, { leads_left: 10 });
    fresh(1, 1000, 90);
    await expect(h.tick()).resolves.toBeUndefined();
    expect(await ruleRow(h, id)).toMatchObject({ state: "auto_disabled", disabled_reason: "bounce_rate" });
    const log = await ruleLog(h);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ rule_id: id, actor: "system", action: "auto_disable" });
    expect(JSON.parse(log[0].detail_json).before).toEqual({ state: "enabled" });
    await h.tick();
    expect(await ruleLog(h)).toHaveLength(1);
    expect(up.slack.filter((t) => t.includes("auto-disabled"))).toHaveLength(1);
  }, SLOW);

  it("ENG-INT-050 LA-ENG-002 the minute cron queues a stock-low run and claims it on the same tick", async () => {
    await engineOn(h);
    const id = await seedRule(h, 1, {}, { leads_left: 10 });
    fresh(1);
    up.unsent[cid(1)] = 10;
    await h.tick();
    const run = (await rows(h, "SELECT * FROM lg_la_runs WHERE rule_id = ?", id))[0];
    expect(run).toMatchObject({ trigger: "stock_low", status: "running", stage: "pulling", goal: 2000, stock_before: 10 });
  }, SLOW);
});
