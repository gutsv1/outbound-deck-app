// TASK-004-027: the two bugs the engine E2E found (TASK-004-023 findings 1, 2).
//  BNC  a rule auto-disabled for bounce can be re-enabled once the bounce
//       falls: laeval re-reads the 24h figure of its campaign on the same
//       30-min cadence, and enable re-reads a figure older than 30 min.
//  REL  a run that ends failed / skipped releases its candidates and the
//       verified leads the next run cannot adopt (excluded run_ended), so the
//       live-domain index stops holding them, and gives its BuiltWith pages
//       back (0072 held_run_id / held_from_offset), so the next run of the
//       rule pulls those domains again. Adoptable verified leads (<= 7 days)
//       stay verified (ENG-INT-039).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, analyticsCalls, at, cid, DAY, engineOn, HOUR, KEYS, MIN, one, ruleRow, rows, runRow, seedBounce, seedRule,
  seedRun, setEnv, SLOW, stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import { bwArgs, bwCalls, serveBuiltWith, sites, type BwServe } from "./helpers/labwfx";
import { stubVerify, VER_ENV, type VerifyStub } from "./helpers/laverfx";
import { evaluateRules } from "../laeval";
import { runLeadAutomation } from "../laengine";
import { handleRuleEnable } from "../larules";
import { finishRun, Lease, type EngineRun } from "../lastate";
import type { SdrUser } from "../types";

let h: Harness; let up: Upstream; let v: VerifyStub;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness(false);
  setEnv(h.env, { ...KEYS, ...VER_ENV });
  up = stubUpstream();
  v = stubVerify(up);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
});

const ADMIN = { id: 1, email: "adam@westpeak.example", role: "admin", app_role: "super_admin", client_id: null } as unknown as SdrUser;
const enable = async (id: number, when: Date = T0) => {
  const res = await handleRuleEnable(h.env, ADMIN, new Request("https://x/", { method: "POST", body: '{"confirm":true}' }), id, when);
  return { status: res.status, body: (await res.json()) as Json };
};
const bounceRow = (n: number) => one(h, "SELECT sent_24h, bounced_24h, checked_at FROM lg_la_bounce_24h WHERE campaign_id = ?", cid(n));
/** A rule switched off by the engine for an 8.6% bounce (stored figure age `age`). */
async function bounceOff(n: number, age: number, o: Json = {}) {
  const id = await seedRule(h, n, { state: "auto_disabled", ...o });
  await h.env.DB.prepare("UPDATE lg_la_rules SET disabled_reason = 'bounce_rate', disabled_detail = '8.6% of 500 sends' WHERE id = ?")
    .bind(id).run();
  await seedBounce(h, n, 500, 43, ago(age));
  return id;
}

describe("TASK-004-027 BNC bounce auto-disable can be re-enabled", () => {
  it("BNC-001 the minute check re-reads the 24h figure of an auto-disabled bounce rule's campaign every 30 min", async () => {
    await engineOn(h);
    const id = await bounceOff(1, 31 * MIN);
    up.analytics[cid(1)] = { sent: 500, bounced: 10 }; // 2 % now
    const r = await evaluateRules(h.env, T0);
    expect(analyticsCalls(up)).toHaveLength(1);
    expect(analyticsCalls(up)[0].query.getAll("ids")).toEqual([cid(1)]);
    expect(r.bounce).toEqual({ read: ["westpeak"], failed: [] });
    expect(await bounceRow(1)).toEqual({ sent_24h: 500, bounced_24h: 10, checked_at: T0.toISOString() });
    // Not judged, not queued, not switched back on by the check itself.
    expect(r.results[id]).toBeUndefined();
    expect(r.queued).toEqual([]);
    expect(await ruleRow(h, id)).toMatchObject({ state: "auto_disabled", disabled_reason: "bounce_rate" });
    // Fresh now: the next check does not call again (same cadence as live rules).
    await evaluateRules(h.env, at(5 * MIN));
    expect(analyticsCalls(up)).toHaveLength(1);
    // Enable sees the fresh 2 % without a further read.
    const en = await enable(id, at(6 * MIN));
    expect([en.status, en.body.rule?.state]).toEqual([200, "enabled"]);
    expect(analyticsCalls(up)).toHaveLength(1);
  }, SLOW);

  it("BNC-002 only auto-disabled bounce rules are re-read, at most LA_EVAL_RULES_PER_TICK campaigns, one GET per workspace", async () => {
    await engineOn(h);
    await bounceOff(1, 2 * HOUR);
    await bounceOff(2, 40 * MIN);
    await bounceOff(3, 10 * MIN); // not due yet
    const manual = await seedRule(h, 4, { state: "disabled" }); // switched off by hand, no bounce reason
    await seedBounce(h, 4, 500, 43, ago(2 * HOUR));
    const paused = await seedRule(h, 5, { state: "auto_disabled" });
    await h.env.DB.prepare("UPDATE lg_la_rules SET disabled_reason = 'campaign_auto_paused' WHERE id = ?").bind(paused).run();
    await seedBounce(h, 5, 500, 43, ago(2 * HOUR));
    const gone = await bounceOff(6, 2 * HOUR);
    await h.env.DB.prepare("UPDATE lg_la_rules SET deleted_at = ? WHERE id = ?").bind(ago(HOUR), gone).run();
    expect(manual).toBeGreaterThan(0);
    await evaluateRules(h.env, T0);
    expect(analyticsCalls(up)).toHaveLength(1);
    expect(analyticsCalls(up)[0].query.getAll("ids").sort()).toEqual([cid(1), cid(2)]);
  }, SLOW);

  it("BNC-003 the minute check skips the re-read with the engine off", async () => {
    await bounceOff(1, 2 * HOUR);
    up.analytics[cid(1)] = { sent: 500, bounced: 10 };
    await evaluateRules(h.env, T0);
    expect(analyticsCalls(up)).toEqual([]);
  }, SLOW);

  it("BNC-004 enable re-reads a figure older than 30 min before deciding cause_still_present", async () => {
    const id = await bounceOff(1, 31 * MIN);
    up.analytics[cid(1)] = { sent: 500, bounced: 43 }; // still 8.6 %
    let r = await enable(id);
    expect([r.status, r.body.error, r.body.reason]).toEqual([409, "cause_still_present", "bounce_rate"]);
    expect(analyticsCalls(up)).toHaveLength(1);
    expect(analyticsCalls(up)[0]).toMatchObject({ ws: "westpeak" });
    expect(analyticsCalls(up)[0].query.getAll("ids")).toEqual([cid(1)]);
    expect((await bounceRow(1))?.checked_at).toBe(T0.toISOString());
    // Fresh (< 30 min): judged on the stored figure, no call.
    r = await enable(id, at(10 * MIN));
    expect(r.body.error).toBe("cause_still_present");
    expect(analyticsCalls(up)).toHaveLength(1);
    // 31 min later the bounce has fallen to 2 %: one read, enabled.
    up.analytics[cid(1)] = { sent: 500, bounced: 10 };
    r = await enable(id, at(31 * MIN));
    expect([r.status, r.body.rule?.state, r.body.rule?.disabled_reason]).toEqual([200, "enabled", null]);
    expect(analyticsCalls(up)).toHaveLength(2);
    expect(await bounceRow(1)).toMatchObject({ sent_24h: 500, bounced_24h: 10 });
  }, SLOW);

  it("BNC-005 a failed or empty re-read keeps the stored figure (fail closed); no stored figure = nothing holds", async () => {
    const id = await bounceOff(1, 2 * HOUR);
    up.fault = (c) => (c.path === "/api/v2/campaigns/analytics" ? new Response("boom", { status: 500 }) : undefined);
    expect((await enable(id)).body.error).toBe("cause_still_present");
    up.fault = undefined; // answered, but the campaign is not in the answer
    expect((await enable(id)).body.error).toBe("cause_still_present");
    expect(analyticsCalls(up)).toHaveLength(2);
    expect(await bounceRow(1)).toMatchObject({ bounced_24h: 43, checked_at: ago(2 * HOUR) });
    await h.env.DB.prepare("DELETE FROM lg_la_bounce_24h").run();
    expect((await enable(id)).status).toBe(200);
  }, SLOW);

  it("BNC-006 a rule disabled by hand after the bounce auto-disable keeps the check and gets the fresh read too", async () => {
    const id = await bounceOff(1, 45 * MIN, { state: "disabled" });
    up.analytics[cid(1)] = { sent: 500, bounced: 10 };
    expect((await enable(id)).status).toBe(200);
    expect(analyticsCalls(up)).toHaveLength(1);
  }, SLOW);
});

const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const leads = (runId: number) => rows(h, "SELECT * FROM lg_la_leads WHERE run_id = ? ORDER BY id", runId);
const cursors = (ruleId: number) => rows(h, `SELECT tech, country, next_offset, exhausted_at, held_run_id, held_from_offset
  FROM lg_la_cursors WHERE rule_id = ? ORDER BY tech, country`, ruleId);
const offsets = () => bwCalls(up).map((c) => `${bwArgs(c).tech}|${bwArgs(c).country}|${bwArgs(c).offset ?? ""}`);
const TERMINAL = ["done", "partial", "failed", "skipped"];
/** Tick (a minute apart) until the run is terminal. */
async function settle(runId: number, from = 0): Promise<Json> {
  for (let i = from; i < from + 12; i++) {
    await tick(at(i * MIN));
    const r = await runRow(h, runId);
    if (TERMINAL.includes(r.status)) return r;
  }
  return runRow(h, runId);
}
async function pullingRun(ruleId: number, n = 1, goal = 2) {
  return seedRun(h, { rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "pulling", goal, stock_before: 300 });
}
const PAGES: Record<string, BwServe> = { "Shopify|US|": { rows: sites("a", 3), next: "p1" }, "Shopify|US|p1": { rows: sites("b", 3) } };

describe("TASK-004-027 REL a failed / skipped run releases what it did not use", () => {
  it("REL-001 ELV out of credits: candidates -> excluded run_ended, pages given back, the next run re-pulls the same domains", async () => {
    await engineOn(h);
    serveBuiltWith(up, { ...PAGES });
    v.elvFault = (k) => (k === "upload" ? new Response('{"error":"NOT_ENOUGH_CREDIT"}', { status: 403 }) : undefined);
    const ruleId = await seedRule(h, 1);
    const first = await pullingRun(ruleId);
    const r1 = await settle(first);
    expect(r1).toMatchObject({ status: "failed", stage: "verifying", failure_code: "elv_out_of_credits" });
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|US|p1"]);
    const l1 = await leads(first);
    expect(l1.map((l) => l.domain)).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"].map((d) => `${d}.example`));
    expect(l1.map((l) => [l.state, l.exclude_reason])).toEqual(l1.map(() => ["excluded", "run_ended"]));
    // The END the run saw is undone: the rule starts the list again.
    expect(await cursors(ruleId)).toEqual([{ tech: "Shopify", country: "US", next_offset: null, exhausted_at: null,
      held_run_id: null, held_from_offset: null }]);

    v.elvFault = undefined;
    const second = await pullingRun(ruleId);
    await tick(at(30 * MIN));
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|US|p1", "Shopify|US|", "Shopify|US|p1"]);
    const l2 = await leads(second);
    expect(l2.map((l) => l.domain)).toEqual(l1.map((l) => l.domain));
    expect(l2.every((l) => l.state === "candidate")).toBe(true);
    expect(await runRow(h, second)).toMatchObject({ status: "running", pulled: 6, eligible: 6 });
    expect(await cursors(ruleId)).toEqual([{ tech: "Shopify", country: "US", next_offset: null, exhausted_at: at(30 * MIN).toISOString(),
      held_run_id: second, held_from_offset: null }]);
  }, SLOW);

  /** Lead rows on `runId` (domain d<i>.example) in the given states. */
  async function seedLeads(runId: number, ruleId: number, list: [string, string | null, string | null][]) {
    for (const [domain, state, verifiedAt] of list) {
      await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, country,
        state, exclude_reason, created_at, verified_at, loaded_at) VALUES (?, ?, 'westpeak', 'cloudpeak', ?, ?, ?, 'US', ?, ?, ?, ?, ?)`)
        .bind(runId, ruleId, cid(1), domain, `jane@${domain}`, state, state === "excluded" ? "microsoft_mx" : null, ago(9 * DAY),
          verifiedAt, state === "uploaded" ? ago(DAY) : null).run();
    }
  }
  const states = async (runId: number) => Object.fromEntries((await leads(runId)).map((l) => [l.domain, [l.state, l.exclude_reason]]));

  it("REL-002 skipped at loading: verified <= 7 days stay adoptable (ENG-INT-039), older / undated verified and candidates are released", async () => {
    await engineOn(h);
    const ruleId = await seedRule(h, 1);
    const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "running", stage: "loading", goal: 10,
      stock_before: 300, cursor_json: "{}" });
    await seedLeads(runId, ruleId, [
      ["fresh.example", "verified", ago(2 * DAY)], ["edge.example", "verified", ago(7 * DAY - HOUR)],
      ["old.example", "verified", ago(8 * DAY)], ["undated.example", "verified", null], ["cand.example", "candidate", null],
      ["sent.example", "uploaded", ago(2 * DAY)], ["ms.example", "excluded", null], ["dupe.example", "skipped_existing", null],
      ["lf.example", "load_failed", null],
    ]);
    const other = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "failed", finished_at: ago(DAY) });
    await seedLeads(other, ruleId, [["elsewhere.example", "candidate", null]]);
    await h.env.DB.prepare(`INSERT INTO lg_la_cursors (rule_id, tech, country, next_offset, exhausted_at, pulled_total, updated_at,
      held_run_id, held_from_offset) VALUES (?, 'Shopify', 'US', NULL, ?, 30, ?, ?, 'p2'), (?, 'Shopify', 'GB', 'p9', NULL, 30, ?, 999, 'p1')`)
      .bind(ruleId, ago(HOUR), ago(HOUR), runId, ruleId, ago(HOUR)).run();
    await h.env.DB.prepare("UPDATE lg_la_rules SET state = 'disabled' WHERE id = ?").bind(ruleId).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "rule_disabled" });
    expect(await states(runId)).toEqual({
      "fresh.example": ["verified", null], "edge.example": ["verified", null],
      "old.example": ["excluded", "run_ended"], "undated.example": ["excluded", "run_ended"],
      "cand.example": ["excluded", "run_ended"], "sent.example": ["uploaded", null], "ms.example": ["excluded", "microsoft_mx"],
      "dupe.example": ["skipped_existing", null], "lf.example": ["load_failed", null],
    });
    expect(await states(other)).toEqual({ "elsewhere.example": ["candidate", null] }); // another run's rows: untouched
    expect(await cursors(ruleId)).toEqual([
      { tech: "Shopify", country: "GB", next_offset: "p9", exhausted_at: null, held_run_id: 999, held_from_offset: "p1" },
      { tech: "Shopify", country: "US", next_offset: "p2", exhausted_at: null, held_run_id: null, held_from_offset: null },
    ]);
    // The live-domain index: released domains can be stored again, kept ones cannot.
    const next = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "running", stage: "pulling" });
    await seedLeads(next, ruleId, [["cand.example", "candidate", null], ["old.example", "candidate", null]]);
    await expect(seedLeads(next, ruleId, [["fresh.example", "candidate", null]])).rejects.toThrow(/UNIQUE/);
  }, SLOW);

  it("REL-003 done / partial keep their leftovers and the cursor; a failed finish that lost its lease releases nothing", async () => {
    const ruleId = await seedRule(h, 1);
    const cursor = () => h.env.DB.prepare(`INSERT OR REPLACE INTO lg_la_cursors (rule_id, tech, country, next_offset, exhausted_at,
      pulled_total, updated_at, held_run_id, held_from_offset) VALUES (?, 'Shopify', 'US', 'p5', NULL, 30, ?, ?, 'p2')`);
    for (const [status, token, released] of [["done", "ok", false], ["partial", "ok", false], ["failed", "stale", false],
      ["skipped", "ok", true]] as const) {
      const lease = ago(-5 * MIN);
      const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "running", stage: "loading", lease_until: lease });
      await seedLeads(runId, ruleId, [[`old-${status}-${token}.example`, "verified", ago(10 * DAY)]]);
      await cursor().bind(ruleId, ago(HOUR), runId).run();
      const l = new Lease(h.env, runId, token === "ok" ? lease : ago(HOUR));
      const run = { id: runId, rule_id: ruleId, stage: "loading" } as unknown as EngineRun;
      expect(await finishRun(h.env, l, run, status, status === "done" ? null : "x", null, T0)).toBe(token === "ok");
      expect((await leads(runId))[0].state).toBe(released ? "excluded" : "verified");
      expect((await cursors(ruleId))[0].next_offset).toBe(released ? "p2" : "p5");
    }
  }, SLOW);
});
