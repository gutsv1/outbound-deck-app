// ENG-INT-039 (task 25): a run adopts its rule's leftover verified leads
// (src/laadopt.ts) after preflight and before pulling. Driven through the
// minute-cron dispatcher with the laengfx recording stub (+ leads/add ledger,
// BuiltWith and verify stubs); the real network is never reached.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, cid, DAY, engineOn, events, HOUR, KEYS, one, others, rows, runRow, seedRule, seedRun, setEnv, SLOW,
  stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import { addEmails, addLeadRows, stubAddLeads, type AddCall } from "./helpers/laloadfx";
import { bwArgs, bwCalls, serveBuiltWith, sites } from "./helpers/labwfx";
import { elvCalls, stubVerify, VER_ENV } from "./helpers/laverfx";
import { countsConsistent, eventText, verifyResultLabel } from "../lacore";
import { adoptLeftovers, adoptedOf } from "../laadopt";
import { runLeadAutomation } from "../laengine";
import { claimRun } from "../lastate";

let h: Harness; let up: Upstream; let adds: AddCall[];
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness(false);
  setEnv(h.env, { ...KEYS, ...VER_ENV });
  up = stubUpstream();
  adds = stubAddLeads(up);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
});

const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));
const leadsOf = (runId: number) => rows(h, "SELECT id, domain, email, state, exclude_reason, verified_at FROM lg_la_leads WHERE run_id = ? ORDER BY id", runId);

/** Rule on campaign 1 + an earlier FINISHED run holding k verified
 *  leftovers `<p>1.example`.. verified `verifiedAgo` ms before T0. */
async function leftovers(k: number, o: { rule?: Json; p?: string; verifiedAgo?: number; status?: string } = {}) {
  await engineOn(h);
  const ruleId = await seedRule(h, 1, { countries_json: '["GB"]', ...o.rule });
  const oldRun = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: o.status ?? "done", stage: "loading",
    goal: 1, verified: k, loaded: 0, finished_at: ago(2 * DAY), countries_json: '["GB"]' });
  await addLeadRows(h, oldRun, ruleId, 1, "westpeak", k, o.p ?? "v", "verified", "ok", ago(3 * DAY));
  await h.env.DB.prepare("UPDATE lg_la_leads SET verified_at = ? WHERE run_id = ?").bind(ago(o.verifiedAgo ?? 2 * DAY), oldRun).run();
  return { ruleId, oldRun };
}
/** The new run: queued, Run now, for the same rule / campaign. */
const newRun = (ruleId: number, o: Json = {}) => seedRun(h, { rule_id: ruleId, campaign_id: cid(1), countries_json: '["GB"]', ...o });

describe("ENG-INT-039 adopt leftover verified leads", () => {
  it("ENG-INT-039 adopted >= goal: no pull, no ELV call, straight to loading; loads with the original ev_date", async () => {
    const { ruleId, oldRun } = await leftovers(3, { rule: { daily_cap: 2 } });
    up.unsent[cid(1)] = 300;
    const runId = await newRun(ruleId);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "loading", goal: 2, verified: 2,
      pulled: null, eligible: null });
    expect(JSON.parse((await runRow(h, runId)).verify_json)).toEqual({ adopted: 2 });
    expect((await leadsOf(runId)).map((l) => l.domain)).toEqual(["v1.example", "v2.example"]);
    expect((await leadsOf(oldRun)).map((l) => [l.domain, l.state])).toEqual([["v3.example", "verified"]]);
    expect((await texts(runId)).slice(-2)).toEqual([
      "Adopted 2 verified leads left over by earlier runs of this rule (verified by EmailListVerify in the last 7 days; not sent again).",
      "Preflight passed: goal 2 leads, all covered by 2 verified leads from earlier runs. No BuiltWith pull and no EmailListVerify check.",
    ]);
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "done", loaded: 2, verified: 2 });
    expect(others(up)).toEqual([]); // no BuiltWith, no ELV, no DoH / homepage
    expect(adds.map(addEmails)).toEqual([["jane@v1.example", "jane@v2.example"]]);
    expect(adds[0].body.leads[0].custom_variables.ev_date).toBe(ago(2 * DAY).slice(0, 10));
  }, SLOW);

  it("ENG-INT-039 adopted < goal: the pull target shrinks; verify_json marks adopted; the ELV list holds only new candidates", async () => {
    const { ruleId } = await leftovers(1, { rule: { daily_cap: 4 } });
    up.unsent[cid(1)] = 300;
    serveBuiltWith(up, { "Shopify|UK|": { rows: sites("a", 8, { Country: "UK" }), next: "p2" }, // BuiltWith says UK
      "Shopify|UK|p2": { rows: sites("b", 8, { Country: "UK" }) } });
    const vs = stubVerify(up);
    const runId = await newRun(ruleId);
    await tick(); // preflight: 1 adopted, goal 4
    expect(await runRow(h, runId)).toMatchObject({ stage: "pulling", goal: 4, verified: 1 });
    expect((await texts(runId)).at(-1)).toBe("Preflight passed: goal 4 leads. 1 verified leads adopted from earlier runs; pulling for the other 3.");
    await tick(); // pulling: target ceil(3 x 250%) = 8 -> one page (goal 4 alone would need 10 -> two pages)
    expect(bwCalls(up).map((c) => bwArgs(c).offset ?? "")).toEqual([""]);
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", pulled: 8, eligible: 8 });
    for (let i = 0; i < 6 && (await runRow(h, runId)).stage !== "loading"; i++) {
      vi.setSystemTime(new Date(T0.getTime() + (i + 1) * 60_000));
      await tick(new Date(T0.getTime() + (i + 1) * 60_000));
    }
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ stage: "loading", eligible: 8, verified: 9 });
    expect(JSON.parse(r.verify_json)).toMatchObject({ adopted: 1, ok: 8 });
    expect(vs.uploads).toHaveLength(1);
    expect(vs.uploads[0]).not.toContain("jane@v1.example");
    expect(elvCalls(up).filter((c) => c.method === "POST")).toHaveLength(1);
    expect(verifyResultLabel("adopted")).toBe("Adopted from an earlier run (already verified)");
  }, SLOW);
});

describe("ENG-INT-039 what is adopted", () => {
  it("ENG-INT-039 only fresh leftovers of the same rule that pass the block list / dedupe re-check", async () => {
    const { ruleId, oldRun } = await leftovers(6);
    const set = (sql: string, ...b: unknown[]) => h.env.DB.prepare(sql).bind(...b).run();
    await set("UPDATE lg_la_leads SET verified_at = ? WHERE domain = 'v1.example'", ago(8 * DAY)); // too old: stays
    await set("UPDATE lg_la_leads SET verified_at = NULL WHERE domain = 'v2.example'"); // no verification time: stays
    await set(`INSERT INTO lg_blocklist (kind, value, reason, added_by, created_at, updated_at)
      VALUES ('client', 'jane@v3.example', NULL, 'a@b.c', ?, ?)`, ago(DAY), ago(DAY));
    await set("INSERT INTO lg_cz_rows (id, job_id, seq, idx, domain, load_status) VALUES (1, 'j1', 0, 1, 'v4.example', 'uploaded')");
    await set("UPDATE lg_la_leads SET domain = 'shop.v7.example', email = 'jane@shop.v7.example' WHERE domain = 'v6.example'");
    // Another rule (campaign 2, same workspace): its leftover is never taken,
    // and its uploaded v7.example makes shop.v7.example a root-domain duplicate.
    const rule2 = await seedRule(h, 2);
    const run2 = await seedRun(h, { rule_id: rule2, campaign_id: cid(2), status: "done", stage: "loading" });
    await addLeadRows(h, run2, rule2, 2, "westpeak", 1, "w", "verified", "ok");
    await set("UPDATE lg_la_leads SET verified_at = ? WHERE run_id = ?", ago(DAY), run2);
    await addLeadRows(h, run2, rule2, 2, "westpeak", 1, "v7x", "uploaded", "ok");
    await set("UPDATE lg_la_leads SET domain = 'v7.example' WHERE domain = 'v7x1.example'");

    up.unsent[cid(1)] = 300;
    const runId = await newRun(ruleId);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ stage: "pulling", goal: 2000, verified: 1 });
    expect((await leadsOf(runId)).map((l) => l.domain)).toEqual(["v5.example"]);
    expect((await leadsOf(oldRun)).map((l) => [l.domain, l.state, l.exclude_reason])).toEqual([
      ["v1.example", "verified", null], ["v2.example", "verified", null], ["v3.example", "excluded", "blocklisted"],
      ["v4.example", "excluded", "duplicate_domain"], ["shop.v7.example", "excluded", "duplicate_domain"],
    ]);
    expect((await leadsOf(run2)).map((l) => l.state)).toEqual(["verified", "uploaded"]);
    const ev = (await events(h, runId)).map((e) => JSON.parse(e.detail_json)).find((d) => d.adopted);
    expect(ev).toMatchObject({ adopted: 1, dropped: { blocklisted: 1, duplicate_domain: 2 } });
  }, SLOW);

  it("ENG-INT-039 leftovers of an open run are never taken; nothing to adopt leaves verify_json alone", async () => {
    const { ruleId, oldRun } = await leftovers(2, { status: "running" });
    await h.env.DB.prepare("UPDATE lg_la_runs SET lease_until = ?, next_attempt_at = ? WHERE id = ?")
      .bind(new Date(T0.getTime() + HOUR).toISOString(), new Date(T0.getTime() + HOUR).toISOString(), oldRun).run();
    up.unsent[cid(1)] = 300;
    const runId = await newRun(ruleId);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ stage: "pulling", verified: null, verify_json: null });
    expect((await texts(runId)).at(-1)).toBe("Preflight passed: goal 2,000 leads.");
    expect(await leadsOf(oldRun)).toHaveLength(2);
  }, SLOW);
});

describe("ENG-INT-039 later stages", () => {
  it("ENG-INT-039 a dry source with adopted leads still loads them (no source_exhausted, no ELV)", async () => {
    const { ruleId } = await leftovers(1);
    const runId = await newRun(ruleId, { status: "running", stage: "pulling", goal: 5, stock_before: 300,
      verified: 1, verify_json: JSON.stringify({ adopted: 1 }) });
    await h.env.DB.prepare("UPDATE lg_la_leads SET run_id = ? WHERE domain = 'v1.example'").bind(runId).run();
    await h.env.DB.prepare(`INSERT INTO lg_la_cursors (rule_id, tech, country, next_offset, exhausted_at, pulled_total, updated_at)
      VALUES (?, 'Shopify', 'GB', NULL, ?, 10, ?)`).bind(ruleId, ago(DAY), ago(DAY)).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "filtering" });
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "running", stage: "loading", verified: 1, eligible: 0, pulled: 0 });
    expect(JSON.parse(r.verify_json)).toEqual({ adopted: 1 });
    expect((await texts(runId)).at(-1)).toBe("Filtering done: no new candidates. Loading the 1 verified leads adopted from earlier runs.");
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "done", loaded: 1 });
    expect(others(up)).toEqual([]);
  }, SLOW);

  it("ENG-INT-039 adoption is idempotent (a retried preflight adopts only the rest) and counts stay consistent", async () => {
    const { ruleId } = await leftovers(3);
    const runId = await newRun(ruleId, { status: "running", stage: "preflight" });
    const c = await claimRun(h.env, { id: runId, status: "running", lease_until: null }, T0);
    expect(await adoptLeftovers(h.env, c!.lease, c!.run, ruleId, "westpeak", 2, T0)).toBe(2);
    expect(await adoptLeftovers(h.env, c!.lease, c!.run, ruleId, "westpeak", 2, T0)).toBe(2);
    expect(await adoptLeftovers(h.env, c!.lease, c!.run, ruleId, "westpeak", 5, T0)).toBe(3);
    expect((await events(h, runId)).map((e) => JSON.parse(e.detail_json).adopted).filter(Boolean)).toEqual([2, 1]);
    expect(adoptedOf((await runRow(h, runId)).verify_json)).toBe(3);
    expect(adoptedOf(null)).toBe(0);
    expect(adoptedOf("{bad")).toBe(0);
    // verified may exceed eligible by exactly the adopted leads
    expect(countsConsistent({ pulled: 10, filtered_out: 4, eligible: 6, verified: 8 }, 3)).toBe(true);
    expect(countsConsistent({ pulled: 10, filtered_out: 4, eligible: 6, verified: 8 })).toBe(false);
    // a lost lease adopts nothing
    await h.env.DB.prepare("UPDATE lg_la_runs SET lease_until = NULL WHERE id = ?").bind(runId).run();
    const before = await one(h, "SELECT COUNT(*) AS n FROM lg_la_leads WHERE run_id = ?", runId);
    expect(await adoptLeftovers(h.env, c!.lease, c!.run, ruleId, "westpeak", 5, T0)).toBeNull();
    expect(await one(h, "SELECT COUNT(*) AS n FROM lg_la_leads WHERE run_id = ?", runId)).toEqual(before);
  }, SLOW);
});
