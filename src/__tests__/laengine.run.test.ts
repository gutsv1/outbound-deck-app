// ENG-INT-021..025, ENG-INT-049: engine run claim / lease (src/lastate.ts),
// the minute-cron dispatcher (src/laengine.ts) and preflight
// (src/lapreflight.ts). Forward-only engine writes (code-review nit 9).
// The engine is made available via env LA_ENGINE_AVAILABLE = "1" (KEYS); upstreams are the
// recording stub of helpers/laengfx.ts ("others" = BuiltWith / ELV / any
// non-Instantly, non-Slack origin: must stay empty through preflight).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, at, cid, engineOn, events, HOUR, KEYS, MIN, others, recountCalls, ruleRow, rows, runRow, seedRule, seedRun, setEnv,
  setting, SLOW, stubUpstream, T0, type Upstream,
} from "./helpers/laengfx";
import { eventText } from "../lacore";
import { runLeadAutomation, STAGE_HANDLERS } from "../laengine";
import { claimRun, finishRun, fromStatusesSql } from "../lastate";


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

/** A rule on campaign n (stock 300 synced, live recount `live`) + its queued run. */
async function queued(n = 1, o: { rule?: Record<string, unknown>; camp?: Record<string, unknown> | null; run?: Record<string, unknown>; live?: number } = {}) {
  await engineOn(h);
  const ruleId = await seedRule(h, n, o.rule ?? {}, o.camp === undefined ? {} : o.camp);
  up.unsent[cid(n)] = o.live ?? 300;
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), ...o.run });
  return { ruleId, runId };
}
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));

describe("forward-only + created wording (code review nit 9, task 17 note)", () => {
  it("LA-ENG-FWD-001 CR-9 fromStatusesSql: running from queued/running, terminal only from open, queued only from queued", () => {
    expect(fromStatusesSql("running")).toBe("('queued', 'running')");
    expect(fromStatusesSql("failed")).toBe("('queued', 'running')");
    expect(fromStatusesSql("queued")).toBe("('queued')");
    expect(eventText("created", { origin: "engine", trigger: "manual", by: "a@b.c" })).toBe("Run queued by a@b.c (Run now).");
    expect(eventText("created", { origin: "engine", trigger: "stock_low" })).toBe("Run queued: unsent stock below the rule's minimum.");
    expect(eventText("created", { reporter: "refill" })).toBe("Run reported by refill.");
  });
});

describe("ENG-INT-021 claim / lease", () => {
  it("ENG-INT-021 LA-ENG-019 two overlapping ticks: one claims, the stage's upstream calls happen once", async () => {
    const { runId } = await queued(1, { run: { trigger: "manual" } });
    const [a, b] = await Promise.all([runLeadAutomation(h.env, T0), runLeadAutomation(h.env, T0)]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(recountCalls(up)).toHaveLength(3);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", lease_until: null, attempts: 0,
      goal: 2000, stock_before: 300, started_at: ago(MIN), heartbeat_at: T0.toISOString() });
    expect(await texts(runId)).toEqual(["Preflight started.", "Preflight passed: goal 2,000 leads."]);
  }, SLOW);

  it("ENG-INT-021 LA-ENG-019 a live lease is never taken; an expired one is reclaimed, counted, and the stage resumes", async () => {
    const { runId } = await queued(1, { run: { trigger: "manual", status: "running", stage: "preflight", lease_until: at(MIN).toISOString() } });
    expect((await runLeadAutomation(h.env, T0)).claimed).toBe(0);
    await h.env.DB.prepare("UPDATE lg_la_runs SET lease_until = ? WHERE id = ?").bind(ago(1000), runId).run();
    expect((await runLeadAutomation(h.env, T0)).claimed).toBe(1);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", lease_until: null, attempts: 0 });
    expect(await texts(runId)).toEqual(["Preflight passed: goal 2,000 leads."]);
  }, SLOW);

  it("ENG-INT-021 EC-030 a lease that expired LA_STAGE_MAX_ATTEMPTS times fails the run internal_error, once, with one alert", async () => {
    const { runId, ruleId } = await queued(1, { run: { status: "running", stage: "preflight", attempts: 4, lease_until: ago(1000) } });
    await runLeadAutomation(h.env, T0);
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "failed", failure_code: "internal_error", lease_until: null, finished_at: T0.toISOString(), alert_state: "sent" });
    expect(r.failure_reason).toContain("lease expired 5 times");
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toContain(":x: *Lead load failed*");
    expect(up.slack[0]).toContain("Outbound Deck rule “Rule 1”");
    expect(recountCalls(up)).toEqual([]);
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(1);
    expect((await runLeadAutomation(h.env, at(MIN))).claimed).toBe(0);
  }, SLOW);

  it("ENG-INT-021 a lost lease cannot write: renew fails and finishRun leaves the new owner's run untouched", async () => {
    const { runId } = await queued(1);
    const c1 = await claimRun(h.env, { id: runId, status: "queued", lease_until: null }, T0);
    expect(c1).not.toBeNull();
    expect(await claimRun(h.env, { id: runId, status: "queued", lease_until: null }, T0)).toBeNull();
    const later = at(3 * MIN); // c1's lease (2 min) has expired
    const c2 = await claimRun(h.env, { id: runId, status: "running", lease_until: c1!.lease.token }, later);
    expect(c2).toMatchObject({ crashed: true, run: { attempts: 1 } });
    expect(await c1!.lease.renew(later)).toBe(false);
    expect(await finishRun(h.env, c1!.lease, c1!.run, "failed", "internal_error", null, later)).toBe(false);
    expect(await c2!.lease.renew(later)).toBe(true);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", lease_until: c2!.lease.token });
    expect(await finishRun(h.env, c2!.lease, c2!.run, "skipped", "stock_ok", null, later)).toBe(true);
    // Terminal is final: a stale claim or finish never moves it again.
    expect(await claimRun(h.env, { id: runId, status: "skipped", lease_until: null }, later)).toBeNull();
    expect((await runRow(h, runId)).status).toBe("skipped");
  }, SLOW);
});

describe("ENG-INT-022 preflight live recount", () => {
  it("ENG-INT-022 LA-ENG-005 EC-003 stock_low run with live stock >= minimum: skipped stock_ok, no spend, no alert", async () => {
    const { runId, ruleId } = await queued(1, { run: { trigger: "stock_low" }, live: 600 });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "stock_ok", stock_before: 600,
      started_at: ago(MIN), finished_at: T0.toISOString(), alert_state: null, lease_until: null });
    expect(recountCalls(up)).toHaveLength(6);
    expect(up.calls.filter((c) => c.path.startsWith("/api/v2/campaigns/"))).toEqual([]);
    expect(others(up)).toEqual([]);
    expect(up.slack).toEqual([]);
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(0);
    expect((await texts(runId)).at(-1)).toBe("Skipped: The campaign already has enough unsent leads.");
  }, SLOW);

  it("ENG-INT-022 LA-ENG-005 Run now ignores the threshold: live 600 >= 500 still passes to pulling", async () => {
    const { runId } = await queued(1, { run: { trigger: "manual" }, live: 600 });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", stock_before: 600, goal: 2000 });
    expect(others(up)).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-023 daily cap", () => {
  it("ENG-INT-023 LA-ENG-006 cap 2,000 with 1,500 loaded today -> goal 500; cap used -> skipped daily_cap_reached", async () => {
    const { runId, ruleId } = await queued(1, { run: { trigger: "manual" } });
    await seedRun(h, { rule_id: ruleId, status: "done", loaded: 1500, started_at: ago(2 * HOUR) });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ stage: "pulling", goal: 500 });
    const b = await queued(2, { run: { trigger: "manual" } });
    await seedRun(h, { rule_id: b.ruleId, status: "partial", loaded: 2000, started_at: "2026-12-03T08:30:00.000Z" });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, b.runId)).toMatchObject({ status: "skipped", failure_code: "daily_cap_reached" });
    expect(recountCalls(up).filter((c) => c.body?.campaign === cid(2))).toEqual([]);
  }, SLOW);

  it("ENG-INT-023 EC-037 loads of the previous Pacific day do not count (07:59Z is still yesterday in PT)", async () => {
    const { runId, ruleId } = await queued(1, { run: { trigger: "manual" } });
    await seedRun(h, { rule_id: ruleId, status: "done", loaded: 2000, started_at: "2026-12-03T07:59:00.000Z" });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", goal: 2000 });
  }, SLOW);
});

describe("ENG-INT-024 copy coverage", () => {
  it("ENG-INT-024 LA-ENG-007 EC-006 an unfilled {{shoe_size}} fails copy_variable_uncovered naming it; one alert; no spend", async () => {
    const { runId, ruleId } = await queued(1, { run: { trigger: "manual" } });
    up.copy[cid(1)] = [{ subject: "Hi {{firstName|there}}", body: "{{services}} for size {{shoe_size}} and {{ explanation }}" }];
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", stage: "preflight", failure_code: "copy_variable_uncovered",
      failure_reason: "shoe_size", stock_before: 300, alert_state: "sent" });
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toContain("copy uses a variable the category table does not fill: shoe_size");
    expect(others(up)).toEqual([]);
    expect(await ruleRow(h, ruleId)).toMatchObject({ consecutive_failures: 1, state: "enabled", notices_json: "[]" });
  }, SLOW);

  it("ENG-INT-024 EC-007 a bare {{firstName}} is a notice on the rule, not a failure; the notice clears when the copy is fixed", async () => {
    const { runId, ruleId } = await queued(1, { run: { trigger: "manual" } });
    up.copy[cid(1)] = [{ subject: "{{Hi|Hey}} {{firstName}}", body: "{{services}}" }];
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling" });
    expect(JSON.parse((await ruleRow(h, ruleId)).notices_json)).toEqual([
      { code: "first_name_fallback_missing", text: expect.stringContaining("{{firstName}} without a fallback") }]);
    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'done' WHERE id = ?").bind(runId).run();
    delete up.copy[cid(1)];
    const again = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1) });
    await runLeadAutomation(h.env, T0);
    expect((await runRow(h, again)).stage).toBe("pulling");
    expect((await ruleRow(h, ruleId)).notices_json).toBe("[]");
  }, SLOW);
});

describe("ENG-INT-025 preflight stops", () => {
  it("ENG-INT-025 LA-ENG-025 engine off / rule disabled skip; missing or paused campaign, keys and slots fail; none spends", async () => {
    const cases: [string, () => Promise<number>, string, string][] = [
      ["engine off", async () => { const r = await queued(1); await setting(h, "lead_automation.engine", "off"); return r.runId; }, "skipped", "engine_off"],
      ["rule disabled", async () => (await queued(2, { rule: { state: "disabled" } })).runId, "skipped", "rule_disabled"],
      ["campaign gone", async () => (await queued(3, { camp: null })).runId, "failed", "campaign_not_found"],
      // TASK-004-026 m7: an inactive campaign is a skip (spec 7.3), not a failure.
      ["manual pause", async () => (await queued(4, { camp: { status: 2 } })).runId, "skipped", "campaign_not_active"],
      ["no Instantly key", async () => (await queued(5, { rule: { workspace: "pelicaniq" }, camp: { workspace: "pelicaniq" } })).runId,
        "failed", "instantly_unconfigured"],
    ];
    setEnv(h.env, { INSTANTLY_KEY_PELICANIQ: undefined });
    for (const [label, make, status, code] of cases) {
      const runId = await make();
      await runLeadAutomation(h.env, T0);
      expect(await runRow(h, runId), label).toMatchObject({ status, failure_code: code, lease_until: null });
      await engineOn(h);
    }
    setEnv(h.env, { BUILTWITH_API_KEY: "" });
    const bw = (await queued(6)).runId;
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, bw)).toMatchObject({ status: "failed", failure_code: "builtwith_unconfigured" });
    setEnv(h.env, { BUILTWITH_API_KEY: "k", ELV_API_KEY: undefined });
    const elv = (await queued(7)).runId;
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, elv)).toMatchObject({ status: "failed", failure_code: "elv_unconfigured" });
    setEnv(h.env, { ELV_API_KEY: "k" });
    await setting(h, "lead_automation.bw_tech_limit", "2");
    for (const t of ["Wix", "Squarespace"]) {
      await h.env.DB.prepare("INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via) VALUES ('2026-12-01', ?, ?, 1, 'outbound-deck')")
        .bind(t, ago(HOUR)).run();
    }
    const slots = (await queued(8)).runId;
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, slots)).toMatchObject({ status: "failed", failure_code: "tech_slots_exhausted" });
    expect(recountCalls(up)).toEqual([]);
    expect(others(up)).toEqual([]);
  }, SLOW);

  it("ENG-INT-025 LA-ENG-021 an Instantly auto-paused campaign at preflight auto-disables the rule and skips the run", async () => {
    const { runId, ruleId } = await queued(1, { camp: { status: -2 } });
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "rule_disabled", alert_state: null });
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "auto_disabled", disabled_reason: "campaign_auto_paused",
      disabled_detail: "Bounce protect" });
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toContain("Lead rule auto-disabled");
  }, SLOW);

  it("ENG-INT-025 a failed recount retries on the 1/5/15/60-min ladder (stock_unavailable); the 5th failure fails; 401 fails at once", async () => {
    const { runId } = await queued(1, { run: { trigger: "stock_low" } });
    let fail = true;
    up.fault = (c) => (fail && c.path === "/api/v2/leads/list" ? new Response("x", { status: 503 }) : undefined);
    await runLeadAutomation(h.env, T0);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "preflight", attempts: 1,
      next_attempt_at: at(MIN).toISOString(), lease_until: null });
    expect((await texts(runId)).at(-1)).toBe("Retrying: The live unsent-lead count could not be read from Instantly.");
    expect((await runLeadAutomation(h.env, at(30_000))).claimed).toBe(0);
    for (const [i, m] of [[2, 1], [3, 6], [4, 21]] as const) {
      await runLeadAutomation(h.env, at(m * MIN));
      expect((await runRow(h, runId)).attempts).toBe(i);
    }
    await runLeadAutomation(h.env, at(81 * MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "stock_unavailable", failure_reason: "upstream_error" });
    const b = await queued(2, { run: { trigger: "manual" } });
    fail = false;
    up.fault = (c) => (c.path === "/api/v2/leads/list" ? new Response("x", { status: 401 }) : undefined);
    await runLeadAutomation(h.env, at(82 * MIN));
    expect(await runRow(h, b.runId)).toMatchObject({ status: "failed", failure_code: "stock_unavailable", failure_reason: "scope_missing" });
  }, SLOW);
});

describe("ENG-INT-049 crashes never break the cron", () => {
  it("ENG-INT-049 LA-ENG-028 EC-031 a throwing step is recorded as an internal_error retry; the tick and the other jobs carry on", async () => {
    const { runId } = await queued(1, { run: { trigger: "manual" } });
    const real = STAGE_HANDLERS.preflight;
    STAGE_HANDLERS.preflight = async () => { throw new Error("boom Bearer sekrit-token"); };
    try {
      await expect(runLeadAutomation(h.env, T0)).resolves.toMatchObject({ claimed: 1, steps: { error: 1 } });
      const r = await runRow(h, runId);
      expect(r).toMatchObject({ status: "running", stage: "preflight", attempts: 1, lease_until: null });
      const ev = await events(h, runId);
      expect(ev.at(-1)!.kind).toBe("retry");
      expect(ev.at(-1)!.detail_json).not.toContain("sekrit-token");
      // Through the real scheduled(): resolves, and the LA sweep (another minute job) still runs.
      const silent = await seedRun(h, { origin: "script", trigger: "external", status: "running", started_at: ago(7 * HOUR) });
      vi.setSystemTime(at(2 * MIN));
      await expect(h.tick()).resolves.toBeUndefined();
      expect((await runRow(h, silent)).failure_code).toBe("reporter_silent");
      expect((await runRow(h, runId)).attempts).toBe(2);
    } finally {
      STAGE_HANDLERS.preflight = real;
    }
  }, SLOW);

  it("ENG-INT-049 the engine is dark-safe: a run in a stage without a handler is released untouched", async () => {
    // Every stage has a handler since task 21: drop one to prove the fallback.
    const real = STAGE_HANDLERS.loading;
    delete STAGE_HANDLERS.loading;
    try {
      const { runId } = await queued(1, { run: { status: "running", stage: "loading" } });
      expect(await runLeadAutomation(h.env, T0)).toMatchObject({ claimed: 1, steps: { waiting_loading: 1 } });
      expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "loading", lease_until: null, attempts: 0 });
    } finally {
      STAGE_HANDLERS.loading = real;
    }
  }, SLOW);
});

describe("consecutive failures", () => {
  it("ENG-INT-040 LA-ENG-023 (preflight half) three failed runs in a row auto-disable the rule (one card); a skipped run does not count", async () => {
    await engineOn(h);
    const ruleId = await seedRule(h, 1, {}, {});
    up.unsent[cid(1)] = 300;
    up.copy[cid(1)] = [{ subject: "x", body: "{{shoe_size}}" }];
    for (const [i, trigger] of [[0, "manual"], [1, "stock_low"], [2, "manual"], [3, "manual"]] as const) {
      if (i === 1) up.unsent[cid(1)] = 900; // stock_ok skip: neutral
      if (i === 2) up.unsent[cid(1)] = 300;
      await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), trigger });
      await runLeadAutomation(h.env, at(i * MIN));
    }
    expect((await rows(h, "SELECT status, failure_code FROM lg_la_runs ORDER BY id")).map((r) => r.failure_code))
      .toEqual(["copy_variable_uncovered", "stock_ok", "copy_variable_uncovered", "copy_variable_uncovered"]);
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "auto_disabled", disabled_reason: "consecutive_failures",
      consecutive_failures: 3, disabled_detail: "copy_variable_uncovered" });
    const cards = up.slack.filter((t) => t.includes("Lead rule auto-disabled"));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("3 failed runs in a row (last: copy_variable_uncovered)");
  }, SLOW);
});
