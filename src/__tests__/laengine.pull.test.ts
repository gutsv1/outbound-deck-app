// ENG-INT-026..031 + the task 19 per-technology decision: the pulling
// (src/lapull.ts) and filtering (src/lafilter.ts) stages, driven through
// the minute-cron dispatcher. The engine is made available via env
// LA_ENGINE_AVAILABLE = "1" (KEYS). BuiltWith is helpers/labwfx.ts on top of the laengfx recording
// stub; any other non-Instantly origin (ELV, DoH, ...) stays uncalled.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, at, cid, DAY, engineOn, events, HOUR, KEYS, MIN, one, others, ruleRow, rows, runRow, seedRule, seedRun, setEnv,
  setting, SLOW, stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import {
  BW, bwArgs, bwCalls, bwError, bwPage, serveBuiltWith, site, sites, TECH_LIMIT, UNKNOWN_TECH, type BwServe,
} from "./helpers/labwfx";
import { eventText, techPeriod } from "../lacore";
import { runLeadAutomation } from "../laengine";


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

/** An enabled rule on campaign n + its run already in running/pulling. */
async function pulling(n = 1, o: { rule?: Json; run?: Json; goal?: number } = {}) {
  await engineOn(h);
  const rule = { technologies_json: '["Shopify"]', countries_json: '["US"]', ...o.rule };
  const ruleId = await seedRule(h, n, rule);
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "pulling",
    goal: o.goal ?? 2000, stock_before: 300, technologies_json: rule.technologies_json,
    countries_json: rule.countries_json, ...o.run });
  return { ruleId, runId };
}
const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const serve = (pages: Record<string, BwServe>) => serveBuiltWith(up, pages);
const leads = (runId: number) => rows(h, "SELECT * FROM lg_la_leads WHERE run_id = ? ORDER BY id", runId);
const cursors = (ruleId: number) =>
  rows(h, "SELECT tech, country, next_offset, exhausted_at, pulled_total FROM lg_la_cursors WHERE rule_id = ? ORDER BY tech, country", ruleId);
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));
const offsets = () => bwCalls(up).map((c) => `${bwArgs(c).tech}|${bwArgs(c).country}|${bwArgs(c).offset ?? ""}`);
const notBw = () => others(up).filter((c) => c.origin !== BW);

describe("ENG-INT-026 cursors + bounded pages", () => {
  it("ENG-INT-026 LA-ENG-013 run 2 resumes at the stored NextOffset; END exhausts the pair and the next pair is used", async () => {
    serve({ "Shopify|US|": { rows: sites("a", 3), next: "p2" }, "Shopify|US|p2": { rows: sites("b", 2) },
      "Wix|US|": { rows: sites("c", 2), next: "w2" } });
    const tj = '["Shopify","Wix"]';
    const { ruleId, runId } = await pulling(1, { rule: { technologies_json: tj }, goal: 1 }); // target ceil(1 x 250%) = 3
    await tick();
    expect(offsets()).toEqual(["Shopify|US|"]);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "filtering", pulled: 3, eligible: 3,
      filtered_out: 0, attempts: 0, lease_until: null });
    expect(await cursors(ruleId)).toEqual([{ tech: "Shopify", country: "US", next_offset: "p2", exhausted_at: null, pulled_total: 3 }]);
    const ls = await leads(runId);
    expect(ls.map((l) => l.domain)).toEqual(["a1.example", "a2.example", "a3.example"]);
    expect(ls[0]).toMatchObject({ state: "candidate", email: "jane@a1.example", first_name: "Jane", company: "a1 Co",
      website: "a1.example", country: "US", vertical: "Shopping", tech: "Shopify", workspace: "westpeak",
      brand: "cloudpeak", campaign_id: cid(1), rule_id: ruleId, created_at: T0.toISOString() });
    expect(JSON.parse(ls[0].vars_json)).toHaveProperty("services");
    expect(await texts(runId)).toEqual(["Pulled 3 records from BuiltWith: 3 candidates."]);

    await h.env.DB.prepare("UPDATE lg_la_runs SET status = 'done', stage = 'loading' WHERE id = ?").bind(runId).run();
    const run2 = await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "running", stage: "pulling", goal: 2000,
      technologies_json: tj, countries_json: '["US"]' });
    up.calls.length = 0;
    await tick(at(MIN));
    expect(offsets()).toEqual(["Shopify|US|p2", "Wix|US|"]);
    expect(await cursors(ruleId)).toEqual([
      { tech: "Shopify", country: "US", next_offset: null, exhausted_at: at(MIN).toISOString(), pulled_total: 5 },
      { tech: "Wix", country: "US", next_offset: "w2", exhausted_at: null, pulled_total: 2 },
    ]);
    expect(await runRow(h, run2)).toMatchObject({ status: "running", stage: "pulling", pulled: 4, eligible: 4,
      lease_until: null, heartbeat_at: at(MIN).toISOString() });
    up.calls.length = 0;
    await tick(at(2 * MIN));
    expect(offsets()).toEqual(["Wix|US|w2"]); // the exhausted Shopify pair is never called again
    expect(await runRow(h, run2)).toMatchObject({ stage: "filtering", pulled: 4, eligible: 4 });
  }, SLOW);

  it("ENG-INT-026 at most LA_PULL_PAGES_PER_TICK pages per tick, only list-api, nothing but BuiltWith", async () => {
    serve({ "Shopify|US|": { rows: sites("a", 1), next: "p2" }, "Shopify|US|p2": { rows: sites("b", 1), next: "p3" },
      "Shopify|US|p3": { rows: sites("c", 1), next: "p4" } });
    const { runId } = await pulling();
    await tick();
    expect(bwCalls(up)).toHaveLength(2);
    for (const c of bwCalls(up)) expect(c.body).toMatchObject({ method: "tools/call", params: { name: "list-api" } });
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", pulled: 2, lease_until: null });
    await tick(at(MIN));
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|US|p2", "Shopify|US|p3", "Shopify|US|p4"]);
    expect(notBw()).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-027 source exhausted / no eligible leads", () => {
  it("ENG-INT-027 LA-ENG-014 every pair answers END with nothing -> failed source_exhausted, zero ELV calls", async () => {
    serve({});
    const { ruleId, runId } = await pulling(1, { rule: { technologies_json: '["Shopify","Wix"]', countries_json: '["US","GB"]' } });
    await tick();
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|UK|"]);
    expect((await runRow(h, runId)).status).toBe("running");
    await tick(at(MIN));
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|UK|", "Wix|US|", "Wix|UK|"]);
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "source_exhausted", pulled: 0 });
    expect((await cursors(ruleId)).map((c) => `${c.tech}|${c.country}|${c.exhausted_at ? "END" : "-"}`))
      .toEqual(["Shopify|GB|END", "Shopify|US|END", "Wix|GB|END", "Wix|US|END"]);
    expect(notBw()).toEqual([]);
  }, SLOW);

  it("ENG-INT-027 LA-ENG-014 only free-mail records -> filtering fails no_eligible_leads, nothing stored", async () => {
    serve({ "Shopify|US|": { rows: sites("g", 3, { META: { Emails: ["shop@gmail.com"] } }) } });
    const { runId } = await pulling();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", pulled: 3, eligible: 0, filtered_out: 3 });
    await tick(at(MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "failed", failure_code: "no_eligible_leads", pulled: 3, filtered_out: 3, eligible: 0 });
    expect(JSON.parse(r.filter_json)).toEqual({ free_mail: 3 });
    expect(await leads(runId)).toEqual([]);
    expect(notBw()).toEqual([]);
  }, SLOW);
});

const status = (s: number) => () => new Response(`stub ${s}`, { status: s });

describe("ENG-INT-028 retry ladder + terminal errors", () => {
  it("ENG-INT-028 LA-ENG-015 a 503 keeps the run in pulling (attempts 1, due +1 min); success on retry continues", async () => {
    const pages = serve({ "Shopify|US|": status(503) });
    const { runId } = await pulling();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "pulling", attempts: 1,
      next_attempt_at: at(MIN).toISOString(), lease_until: null });
    expect(await texts(runId)).toEqual(["Retrying: BuiltWith could not be reached."]);
    expect((await tick(at(30_000))).claimed).toBe(0);
    pages["Shopify|US|"] = { rows: sites("a", 2) };
    await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", attempts: 0, pulled: 2, eligible: 2 });
  }, SLOW);

  it("ENG-INT-028 LA-ENG-015 five 503s -> failed builtwith_unavailable; five 429s -> builtwith_rate_limited", async () => {
    serve({ "Shopify|US|": status(503), "Wix|US|": status(429) });
    const a = await pulling(1);
    const b = await pulling(2, { rule: { technologies_json: '["Wix"]' } });
    for (let i = 0; i < 5; i++) await tick(at(i * 2 * HOUR));
    expect(await runRow(h, a.runId)).toMatchObject({ status: "failed", failure_code: "builtwith_unavailable", attempts: 4 });
    expect(await runRow(h, b.runId)).toMatchObject({ status: "failed", failure_code: "builtwith_rate_limited" });
    expect(bwCalls(up)).toHaveLength(10);
  }, SLOW);

  it("ENG-INT-028 401 fails builtwith_auth at once; a tool error fails builtwith_bad_response", async () => {
    const toolErr = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true,
      content: [{ type: "text", text: "internal tool failure" }] } }), { status: 200 });
    serve({ "Shopify|US|": status(401), "Wix|US|": toolErr });
    const a = await pulling(1);
    const b = await pulling(2, { rule: { technologies_json: '["Wix"]' } });
    await tick();
    expect(await runRow(h, a.runId)).toMatchObject({ status: "failed", failure_code: "builtwith_auth", attempts: 0 });
    expect(await runRow(h, b.runId)).toMatchObject({ status: "failed", failure_code: "builtwith_bad_response" });
    expect(bwCalls(up)).toHaveLength(2);
  }, SLOW);

  it("ENG-INT-028 key unset -> failed builtwith_unconfigured with zero BuiltWith calls", async () => {
    setEnv(h.env, { BUILTWITH_API_KEY: undefined });
    serve({ "Shopify|US|": { rows: sites("a", 2) } });
    const { runId } = await pulling();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "builtwith_unconfigured" });
    expect(bwCalls(up)).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-029 technology slots", () => {
  const period = techPeriod(T0, null).period_start;
  const used = async (...techs: string[]) => {
    for (const t of techs) {
      await h.env.DB.prepare(`INSERT INTO lg_la_tech_usage (period_start, tech, first_used_at, calls, via)
        VALUES (?, ?, ?, 1, 'reported')`).bind(period, t, ago(HOUR)).run();
    }
  };
  const usage = () => rows(h, "SELECT tech, calls, via FROM lg_la_tech_usage WHERE period_start = ? ORDER BY tech", period);

  it("ENG-INT-029 LA-ENG-020 limit 3 used: a new tech fails tech_slots_exhausted before any call; a counted tech runs", async () => {
    await setting(h, "lead_automation.bw_tech_limit", "3");
    await used("Shopify", "Wix", "Magento");
    serve({ "shopify|US|": { rows: sites("a", 1) } });
    const a = await pulling(1, { rule: { technologies_json: '["BigCommerce"]' } });
    const b = await pulling(2, { rule: { technologies_json: '["shopify"]' } });
    await tick();
    expect(await runRow(h, a.runId)).toMatchObject({ status: "failed", failure_code: "tech_slots_exhausted" });
    expect(JSON.parse((await ruleRow(h, a.ruleId)).notices_json)).toMatchObject([{ code: "tech_slots_exhausted", tech: "BigCommerce" }]);
    expect(offsets()).toEqual(["shopify|US|"]);
    expect(await runRow(h, b.runId)).toMatchObject({ stage: "filtering", pulled: 1 });
    // The counted spelling is reused: no second row for "shopify", calls + 1 for this run.
    expect(await usage()).toEqual([{ tech: "Magento", calls: 1, via: "reported" }, { tech: "Shopify", calls: 2, via: "reported" },
      { tech: "Wix", calls: 1, via: "reported" }]);
  }, SLOW);

  it("ENG-INT-029 a new tech under the limit is counted via outbound-deck once per run; a refused tech never", async () => {
    serve({ "Wix|US|": { rows: sites("a", 1), next: "w2" }, "Wix|US|w2": { rows: sites("b", 1), next: "w3" },
      "Nope|US|": () => bwError(TECH_LIMIT) });
    const { runId } = await pulling(1, { rule: { technologies_json: '["Nope","Wix"]' } });
    await tick();
    await tick(at(MIN));
    expect(offsets()).toEqual(["Nope|US|", "Wix|US|", "Wix|US|w2", "Wix|US|w3"]);
    expect(await usage()).toEqual([{ tech: "Wix", calls: 1, via: "outbound-deck" }]);
    expect(await rows(h, "SELECT tech, run_id FROM lg_la_tech_runs")).toEqual([{ tech: "Wix", run_id: runId }]);
  }, SLOW);
});

describe("TASK-004-019 decision: tech_limit / unknown_tech skip one technology", () => {
  it("ENG-INT-PULL-TECH-001 one tech over the limit: skipped with a rule notice + run event, the others continue", async () => {
    serve({ "Bad|US|": () => bwError(TECH_LIMIT), "Shopify|US|": { rows: sites("a", 2) } });
    const { ruleId, runId } = await pulling(1, { rule: { technologies_json: '["Bad","Shopify"]' } });
    await tick();
    expect(offsets()).toEqual(["Bad|US|", "Shopify|US|"]);
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "running", stage: "filtering", pulled: 2, eligible: 2 });
    // TASK-004-026 M2: the pull's start (cursor_json.since) is kept too.
    expect(JSON.parse(r.cursor_json)).toEqual({ skipped: { Bad: "builtwith_tech_limit" }, since: T0.toISOString() });
    const text = "BuiltWith technology “Bad” was skipped: BuiltWith refused the technology: the plan's technology limit"
      + " is reached. The rule's other technologies continue.";
    expect(JSON.parse((await ruleRow(h, ruleId)).notices_json)).toEqual([{ code: "builtwith_tech_limit", tech: "Bad", text }]);
    expect(await texts(runId)).toEqual([text, "Pulled 2 records from BuiltWith: 2 candidates."]);
    expect((await cursors(ruleId)).map((c) => c.tech)).toEqual(["Shopify"]);
  }, SLOW);

  it("ENG-INT-PULL-TECH-002 every tech fails -> failed with the first tech's code, reason lists each; notices not duplicated", async () => {
    serve({ "Bad|US|": () => bwError(TECH_LIMIT), "Gone|US|": () => bwError(UNKNOWN_TECH) });
    const { ruleId, runId } = await pulling(1, { rule: { technologies_json: '["Bad","Gone"]' } });
    await h.env.DB.prepare("UPDATE lg_la_rules SET notices_json = ? WHERE id = ?")
      .bind(JSON.stringify([{ code: "builtwith_tech_limit", tech: "Bad", text: "earlier" }]), ruleId).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "builtwith_tech_limit",
      failure_reason: "Bad: builtwith_tech_limit; Gone: builtwith_unknown_tech" });
    expect(JSON.parse((await ruleRow(h, ruleId)).notices_json).map((n: Json) => `${n.tech}:${n.code}`))
      .toEqual(["Bad:builtwith_tech_limit", "Gone:builtwith_unknown_tech"]);
  }, SLOW);
});

describe("ENG-INT-030 / ENG-INT-031 filtering", () => {
  const block = (kind: string, value: string) => h.env.DB.prepare(`INSERT INTO lg_blocklist (kind, value, reason, added_by,
    created_at, updated_at) VALUES (?, ?, NULL, 'a@b.c', ?, ?)`).bind(kind, value, ago(DAY), ago(DAY)).run();
  const czRow = (n: number, domain: string, loadStatus: string | null) => h.env.DB.prepare(`INSERT INTO lg_cz_rows
    (id, job_id, seq, idx, domain, load_status) VALUES (?, 'j1', 0, ?, ?, ?)`).bind(n, n, domain, loadStatus).run();
  const laLead = (domain: string, state: string) => h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace,
    brand, campaign_id, domain, email, state, created_at) VALUES (999, 999, 'westpeak', 'inlume', 'c', ?, ?, ?, ?)`)
    .bind(domain, `x@${domain}`, state, ago(DAY)).run();

  it("ENG-INT-030 drops are counted by first failing rule; only survivors are stored; pulled = filtered_out + eligible", async () => {
    await block("dnc", "bl.example");
    const named = (d: string) => [{ Email: `ann@${d}`, Name: "Ann Lee", Title: "Founder" }];
    serve({ "Shopify|US|": { rows: [
      site("g1.example"), site("g2.example", { Country: "UK" }), site("g3.example", { META: { Emails: named("g3.example") } }),
      site("nod.example", { D: "" }),
      site("fr.example", { Country: "FR" }),
      site("unk.example", { Country: "" }),
      site("ne.example", { META: { Emails: [] } }),
      site("fm.example", { META: { Emails: ["fm.shop@gmail.com"] } }),
      site("od.example", { META: { Emails: ["sales@elsewhere.example"] } }),
      site("nf.example", { META: { Emails: ["info@nf.example"] } }),
      site("um.example", { META: { Vertical: "Health And Fitness" } }),
      site("lf.example", { META: { Vertical: "Finance" } }),
      site("bl.example"),
      site("g1.example", { META: { Emails: named("g1.example") } }),
    ] } });
    const { ruleId, runId } = await pulling(1, { rule: { countries_json: '["US","GB"]' } });
    await h.env.DB.prepare("UPDATE lg_la_rules SET require_first_name = 1 WHERE id = ?").bind(ruleId).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", pulled: 14, filtered_out: 11, eligible: 3 });
    await tick(at(MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "running", stage: "verifying", pulled: 14, filtered_out: 11, eligible: 3, attempts: 0 });
    expect(r.pulled).toBe(r.filtered_out + r.eligible);
    expect(JSON.parse(r.filter_json)).toEqual({ no_domain: 1, country: 1, country_unknown: 1, no_email: 1, free_mail: 1,
      off_domain_email: 1, no_first_name: 1, unmapped_category: 1, low_fit: 1, blocklisted: 1, duplicate_domain: 1 });
    expect((await leads(runId)).map((l) => `${l.domain}|${l.country}|${l.email}|${l.state}`)).toEqual([
      "g1.example|US|jane@g1.example|candidate", "g2.example|GB|jane@g2.example|candidate", "g3.example|US|ann@g3.example|candidate"]);
    expect((await texts(runId)).at(-1)).toBe("Filtering done: 3 of 14 records passed the lead rules.");
    expect(notBw()).toEqual([]);
  }, SLOW);

  it("ENG-INT-031 LA-ENG-011 one lead per domain vs the run, past loads (shared workspace), Customizer and the block list", async () => {
    await laLead("inv.example", "uploaded"); // loaded for Inlume in the shared westpeak workspace (R-11)
    await laLead("old.example", "excluded"); // not live: may be pulled again
    await czRow(1, "cz.example", "uploaded");
    await czRow(2, "czq.example", null); // Customizer row never uploaded
    await block("client", "boss@be.example");
    await block("dnc", "rootco.example");
    serve({ "Shopify|US|": { rows: [
      site("inv.example"), site("old.example"), site("cz.example"), site("czq.example"),
      site("be.example", { META: { Emails: [{ Email: "boss@be.example", Name: "Bo Ss", Title: "CEO" }] } }),
      site("shop.rootco.example"), site("twin.example"), site("www.twin.example"),
    ] } });
    const { runId } = await pulling();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", pulled: 8, eligible: 3, filtered_out: 5 });
    expect(JSON.parse((await runRow(h, runId)).filter_json)).toEqual({ duplicate_domain: 3, blocklisted: 2 });
    expect((await leads(runId)).map((l) => l.domain)).toEqual(["old.example", "czq.example", "twin.example"]);
    // Changed while the run waited: czq is now blocked, twin was uploaded by Customizer.
    await block("dnc", "czq.example");
    await czRow(3, "twin.example", "uploaded");
    await tick(at(MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ stage: "verifying", pulled: 8, filtered_out: 7, eligible: 1 });
    expect(JSON.parse(r.filter_json)).toEqual({ duplicate_domain: 4, blocklisted: 3 });
    expect((await leads(runId)).map((l) => `${l.domain}|${l.state}|${l.exclude_reason}`)).toEqual([
      "old.example|candidate|null", "czq.example|excluded|blocklisted", "twin.example|excluded|duplicate_domain"]);
    expect(notBw()).toEqual([]);
  }, SLOW);

  it("ENG-INT-031 an insert lost to a concurrent run counts as duplicate_domain so the invariant holds", async () => {
    const { ruleId, runId } = await pulling();
    await h.env.DB.prepare("UPDATE lg_la_runs SET stage = 'filtering', pulled = 5, filtered_out = 3, eligible = 2, filter_json = ? WHERE id = ?")
      .bind(JSON.stringify({ free_mail: 2 }), runId).run();
    for (const d of ["a.example", "b.example"]) {
      await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, state,
        created_at) VALUES (?, ?, 'westpeak', 'cloudpeak', ?, ?, ?, 'candidate', ?)`).bind(runId, ruleId, cid(1), d, `j@${d}`, ago(MIN)).run();
    }
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ stage: "verifying", pulled: 5, filtered_out: 3, eligible: 2 });
    expect(JSON.parse(r.filter_json)).toEqual({ free_mail: 2, duplicate_domain: 1 });
  }, SLOW);
});

describe("ENG-INT-041 (pull/filter half) rule disabled or engine off mid-run", () => {
  it("ENG-INT-041 a rule disabled while pulling -> skipped rule_disabled, no BuiltWith call", async () => {
    serve({ "Shopify|US|": { rows: sites("a", 2) } });
    const { ruleId, runId } = await pulling();
    await h.env.DB.prepare("UPDATE lg_la_rules SET state = 'disabled' WHERE id = ?").bind(ruleId).run();
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "rule_disabled", stage: "pulling" });
    expect(bwCalls(up)).toEqual([]);
  }, SLOW);

  it("ENG-INT-041 GAP-5 the engine switched off before filtering -> skipped engine_off, candidates kept", async () => {
    serve({ "Shopify|US|": { rows: sites("a", 2) } });
    const { runId } = await pulling();
    await tick();
    await setting(h, "lead_automation.engine", "off");
    await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "engine_off", stage: "filtering", pulled: 2 });
    expect(await leads(runId)).toHaveLength(2);
  }, SLOW);
});

describe("LA_PULL_TARGET_PCT", () => {
  it("ENG-INT-026 pulling holds 250% of the goal before filtering (real strict-ok yield is 36-50%)", async () => {
    serve({ "Shopify|US|": { rows: sites("a", 3), next: "p2" }, "Shopify|US|p2": { rows: sites("b", 3), next: "p3" } });
    const { runId } = await pulling(1, { goal: 2 }); // target ceil(2 x 250%) = 5
    await tick();
    expect(offsets()).toEqual(["Shopify|US|", "Shopify|US|p2"]);
    expect(await runRow(h, runId)).toMatchObject({ stage: "filtering", pulled: 6, eligible: 6 });
  }, SLOW);
});
