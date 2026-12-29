// ENG-INT-032..035, 047 + GAP-5 (verifying half): the verifying stage
// (src/laverify.ts + src/laverifyelv.ts) driven through the minute-cron
// dispatcher. The engine is made available via env LA_ENGINE_AVAILABLE = "1" (KEYS). DoH, homepages
// and EmailListVerify are helpers/laverfx.ts on top of the laengfx stub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  at, cid, engineOn, events, HOUR, KEYS, MIN, one, ruleRow, rows, runRow, seedRule, seedRun, setEnv, setting,
  SLOW, stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import { dohCalls, elvCalls, siteCalls, stubVerify, VER_ENV, type VerifyStub } from "./helpers/laverfx";
import { eventText } from "../lacore";
import { runLeadAutomation } from "../laengine";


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

const MS = ["acme-com.mail.protection.outlook.com"];
type Lead = { d: string; email?: string; country?: string };
const BRANDS: Record<string, Json> = {
  cloudpeak: { workspace: "westpeak", brand: "CloudPeak" },
  inlume: { workspace: "westpeak", brand: "Inlume" },
  pelicaniq: { workspace: "pelicaniq", brand: "PelicanIQ" },
};

/** An enabled rule on campaign n + its run in running/verifying holding
 *  `leads` as candidates (eligible = their count). */
async function verifying(n: number, leads: Lead[], o: { brand?: string; run?: Json } = {}) {
  await engineOn(h);
  const brand = o.brand ?? "cloudpeak";
  const camp = BRANDS[brand];
  const ruleId = await seedRule(h, n, { brand }, camp);
  const runId = await seedRun(h, { rule_id: ruleId, campaign_id: cid(n), status: "running", stage: "verifying", goal: 10,
    stock_before: 300, pulled: leads.length + 7, filtered_out: 7, eligible: leads.length, workspace: camp.workspace, brand,
    cursor_json: '{"skipped":{}}', ...o.run });
  for (const l of leads) {
    await h.env.DB.prepare(`INSERT INTO lg_la_leads (run_id, rule_id, workspace, brand, campaign_id, domain, email, country,
      state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?)`).bind(runId, ruleId, camp.workspace, brand, cid(n),
      l.d, l.email ?? `jane@${l.d}`, l.country ?? "US", T0.toISOString()).run();
  }
  return { ruleId, runId };
}
const us = (prefix: string, k: number, country = "US"): Lead[] =>
  Array.from({ length: k }, (_, i) => ({ d: `${prefix}${i + 1}.example`, country }));
const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const leads = (runId: number) =>
  rows(h, "SELECT domain, email, country, mx_class, elv_result, state, exclude_reason FROM lg_la_leads WHERE run_id = ? ORDER BY id", runId);
const byState = async (runId: number, state: string) => (await leads(runId)).filter((l) => l.state === state).map((l) => l.domain);
const released = async (runId: number) =>
  (await leads(runId)).filter((l) => l.state === "excluded" && l.exclude_reason === "run_ended").map((l) => l.domain);
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));
const cursor = async (runId: number) => JSON.parse((await runRow(h, runId)).cursor_json ?? "null");

describe("ENG-INT-032 brand matrix", () => {
  it("ENG-INT-032 LA-ENG-010 Microsoft MX dropped only for CloudPeak / PelicanIQ; FR fr dropped, FR en kept; IE never probed", async () => {
    const set = (p: string): Lead[] => [{ d: `${p}-ms.example` }, { d: `${p}-ok.example` }, { d: `${p}-fren.example`, country: "FR" },
      { d: `${p}-frfr.example`, country: "FR" }, { d: `${p}-ie.example`, country: "IE" }];
    for (const p of ["c", "i", "p"]) { v.mx[`${p}-ms.example`] = MS; v.lang[`${p}-frfr.example`] = "fr"; }
    const c = await verifying(1, set("c"));
    const i = await verifying(2, set("i"), { brand: "inlume" });
    const p = await verifying(3, set("p"), { brand: "pelicaniq" });
    await tick();
    expect(v.uploads).toHaveLength(3);
    await tick(at(MIN));
    for (const r of [c, i, p]) expect(await runRow(h, r.runId)).toMatchObject({ status: "running", stage: "loading" });
    expect(await byState(c.runId, "verified")).toEqual(["c-ok.example", "c-fren.example", "c-ie.example"]);
    expect(await byState(p.runId, "verified")).toEqual(["p-ok.example", "p-fren.example", "p-ie.example"]);
    expect(await byState(i.runId, "verified")).toEqual(["i-ms.example", "i-ok.example", "i-fren.example", "i-ie.example"]);
    const cl = await leads(c.runId);
    expect(cl[0]).toMatchObject({ mx_class: "microsoft", state: "excluded", exclude_reason: "microsoft_mx", elv_result: null });
    expect(cl[3]).toMatchObject({ mx_class: "other", state: "excluded", exclude_reason: "non_english_site" });
    expect((await leads(i.runId)).every((l) => l.mx_class === null)).toBe(true);
    expect(dohCalls(up).map((x) => x.query.get("name")).filter((d) => d!.startsWith("i-"))).toEqual([]);
    expect(dohCalls(up).every((x) => x.query.get("type") === "MX")).toBe(true);
    expect(siteCalls(up).map((x) => x.path).sort()).toEqual(
      ["/c-fren.example/", "/c-frfr.example/", "/i-fren.example/", "/i-frfr.example/", "/p-fren.example/", "/p-frfr.example/"]);
    // Only the survivors were sent to ELV.
    expect(v.uploads[0]).toEqual(["jane@c-fren.example", "jane@c-ie.example", "jane@c-ok.example"]);
    expect(JSON.parse((await runRow(h, c.runId)).verify_json)).toEqual({ ok: 3, microsoft_mx: 1, non_english_site: 1 });
  }, SLOW);
});

describe("ENG-INT-033 MX budget + fail closed", () => {
  it("ENG-INT-033 more candidates than LA_DNS_LOOKUPS_PER_TICK spread over ticks; servfail / no MX / NXDOMAIN -> mx_unknown", async () => {
    const ls = us("m", 45);
    v.mx["m2.example"] = "servfail"; v.mx["m3.example"] = []; v.mx["m4.example"] = "nxdomain";
    const { runId } = await verifying(1, ls);
    await tick();
    expect(dohCalls(up)).toHaveLength(40);
    expect(elvCalls(up)).toEqual([]);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", lease_until: null, attempts: 0 });
    expect((await leads(runId)).filter((l) => l.mx_class === null)).toHaveLength(5);
    await tick(at(MIN));
    expect(dohCalls(up)).toHaveLength(45);
    expect(v.n.upload).toBe(1);
    const out = await leads(runId);
    for (const i of [1, 2, 3]) expect(out[i]).toMatchObject({ mx_class: "unknown", state: "excluded", exclude_reason: "mx_unknown" });
    expect(v.uploads[0]).toHaveLength(42);
  }, SLOW);

  it("ENG-INT-033 more than half of a tick's lookups failing -> dns_unavailable retry with nothing written; failed after 5", async () => {
    v.mxDefault = "network";
    v.mx["n1.example"] = ["mx.other.example"];
    const { runId } = await verifying(1, us("n", 4));
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", attempts: 1 });
    expect((await runRow(h, runId)).next_attempt_at).toBe(at(MIN).toISOString());
    expect((await leads(runId)).every((l) => l.mx_class === null && l.state === "candidate")).toBe(true);
    for (let i = 1; i <= 4; i++) await tick(at(i * 2 * HOUR));
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "dns_unavailable", eligible: 4, verified: null });
    expect(elvCalls(up)).toEqual([]);
    expect(await texts(runId)).toContain("Failed: Too many email-host (MX) lookups failed.");
  }, SLOW);

  it("ENG-INT-033 a small tail of failures (< LA_VERIFY_MASS_FAIL_MIN) is fail-closed, not an outage", async () => {
    v.mx["t1.example"] = "servfail"; v.mx["t2.example"] = "network";
    const { runId } = await verifying(1, us("t", 2));
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "none_verified", verified: 0, attempts: 0 });
    expect((await leads(runId)).map((l) => l.exclude_reason)).toEqual(["mx_unknown", "mx_unknown"]);
    expect(JSON.parse((await runRow(h, runId)).verify_json)).toEqual({ mx_unknown: 2 });
    expect(elvCalls(up)).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-034 English-site probes", () => {
  it("ENG-INT-034 probes capped at LA_SITE_PROBES_PER_TICK; the rest wait for the next tick, not excluded", async () => {
    const { runId } = await verifying(1, us("f", 12, "FR"), { brand: "inlume" });
    await tick();
    expect(siteCalls(up)).toHaveLength(10);
    expect(elvCalls(up)).toEqual([]);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", lease_until: null });
    expect(await cursor(runId)).toMatchObject({ v: 1, lang_id: expect.any(Number), lang_retry: {} });
    await tick(at(MIN));
    expect(siteCalls(up)).toHaveLength(12);
    expect(new Set(siteCalls(up).map((c) => c.path)).size).toBe(12);
    expect(v.uploads[0]).toHaveLength(12);
  }, SLOW);

  it("ENG-INT-034 more than half failing in transit -> site_language_unavailable retry, nothing excluded", async () => {
    v.langDefault = "network";
    v.lang["g1.example"] = 503;
    const { runId } = await verifying(1, us("g", 4, "DE"), { brand: "inlume" });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", attempts: 1 });
    expect(await byState(runId, "candidate")).toHaveLength(4);
    const ev = (await events(h, runId)).at(-1)!;
    expect(ev.kind).toBe("retry");
    expect(JSON.parse(ev.detail_json)).toMatchObject({ code: "site_language_unavailable", attempt: 1 });
  }, SLOW);

  it("ENG-INT-034 one site failing in transit is retried on later ticks, then language_unknown; answered errors exclude at once", async () => {
    v.lang["h1.example"] = "network"; v.lang["h2.example"] = 404; v.lang["h3.example"] = "de"; v.lang["h5.example"] = "en-GB";
    const { runId } = await verifying(1, us("h", 5, "DE"), { brand: "inlume" });
    await tick();
    expect(await cursor(runId)).toMatchObject({ lang_retry: { [String((await one(h, "SELECT id FROM lg_la_leads WHERE domain = 'h1.example'")).id)]: 1 } });
    expect(await byState(runId, "candidate")).toEqual(["h1.example", "h4.example", "h5.example"]);
    expect(elvCalls(up)).toEqual([]);
    await tick(at(MIN));
    expect(await byState(runId, "candidate")).toContain("h1.example");
    await tick(at(2 * MIN));
    expect(siteCalls(up).filter((c) => c.path === "/h1.example/")).toHaveLength(3);
    const out = await leads(runId);
    expect(out.map((l) => [l.domain, l.state, l.exclude_reason])).toEqual([
      ["h1.example", "excluded", "language_unknown"], ["h2.example", "excluded", "language_unknown"],
      ["h3.example", "excluded", "non_english_site"], ["h4.example", "candidate", null], ["h5.example", "candidate", null]]);
    expect(v.uploads[0]).toEqual(["jane@h4.example", "jane@h5.example"]);
  }, SLOW);
});

const e503 = () => new Response("busy", { status: 503 });

describe("ENG-INT-035 EmailListVerify", () => {
  it("ENG-INT-035 one upload per run: the list id + exact emails are stored and the same list is polled across ticks", async () => {
    v.pollsBeforeFinish = 2;
    const { runId } = await verifying(1, [...us("a", 2), { d: "b.example", email: " Bad@B.example " }], { brand: "inlume" });
    await tick();
    expect(v.n).toEqual({ upload: 1, progress: 0, download: 0 });
    const st = await cursor(runId);
    expect(st.elv).toEqual({ phase: "uploaded", at: T0.toISOString(), list_id: "list1",
      emails: ["bad@b.example", "jane@a1.example", "jane@a2.example"] });
    expect(st).not.toHaveProperty("skipped");
    expect(await texts(runId)).toContain("Sent 3 addresses to EmailListVerify.");
    await tick(at(MIN));
    await tick(at(2 * MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", verified: null });
    await tick(at(3 * MIN));
    expect(v.n).toEqual({ upload: 1, progress: 3, download: 1 });
    expect(elvCalls(up).filter((c) => c.path !== "/api/verifyApiFile").every((c) => c.path.startsWith("/api/maillists/list1"))).toBe(true);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "loading", verified: 2, eligible: 3, attempts: 0 });
    expect((await leads(runId)).find((l) => l.domain === "b.example"))
      .toMatchObject({ state: "excluded", exclude_reason: "unverified", elv_result: "email_disabled" });
    expect(await texts(runId)).toContain("Verifying done: 2 of 3 candidates verified (EmailListVerify ok).");
  }, SLOW);

  it("ENG-INT-035 a 503 on upload retries the stage (attempts 1), then one list is made", async () => {
    v.elvFault = (k, n) => (k === "upload" && n === 1 ? e503() : undefined);
    const { runId } = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying", attempts: 1 });
    expect((await cursor(runId)).elv).toBeUndefined();
    await tick(at(MIN));
    expect(v.n.upload).toBe(2);
    expect(v.uploads).toEqual([["jane@a1.example", "jane@a2.example"]]);
    expect(await runRow(h, runId)).toMatchObject({ attempts: 0 });
    await tick(at(2 * MIN));
    expect(await runRow(h, runId)).toMatchObject({ stage: "loading", verified: 2 });
  }, SLOW);

  it("ENG-INT-035 LA-ENG-018 a list unfinished after LA_ELV_WAIT_MINUTES -> failed elv_timeout, candidates released unloaded", async () => {
    v.pollsBeforeFinish = 1e6;
    const { runId } = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    for (const m of [1, 10, 24]) await tick(at(m * MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "verifying" });
    await tick(at(25 * MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "elv_timeout", verified: null });
    // TASK-004-027: the failed run releases its candidates (they no longer hold their domains).
    expect(await byState(runId, "candidate")).toEqual([]);
    expect(await released(runId)).toEqual(["a1.example", "a2.example"]);
    expect(v.n).toMatchObject({ upload: 1, download: 0 });
    expect(up.calls.filter((c) => c.path.startsWith("/api/v2/leads") && c.method === "POST" && c.path !== "/api/v2/leads/list")).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-035 EmailListVerify failures", () => {
  it("ENG-INT-035 finished with zero ok -> failed none_verified with the breakdown; ok_for_all never verifies", async () => {
    v.result = () => "ok_for_all";
    const { runId } = await verifying(1, us("a", 3), { brand: "inlume" });
    await tick(); await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "none_verified", verified: 0, eligible: 3 });
    expect(JSON.parse((await runRow(h, runId)).verify_json)).toEqual({ ok_for_all: 3 });
    expect((await leads(runId)).every((l) => l.state === "excluded" && l.elv_result === "ok_for_all")).toBe(true);
  }, SLOW);

  it("ENG-INT-035 out of credits -> failed elv_out_of_credits at once, one Slack alert, counts toward auto-disable", async () => {
    v.elvFault = (k) => (k === "upload" ? new Response('{"error":"NOT_ENOUGH_CREDIT"}', { status: 403 }) : undefined);
    const { runId, ruleId } = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "elv_out_of_credits", attempts: 0, verified: null });
    expect(v.n.upload).toBe(1);
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toContain("out of credits");
    expect(await ruleRow(h, ruleId)).toMatchObject({ consecutive_failures: 1, state: "enabled" });
  }, SLOW);

  it("ENG-INT-035 unset key -> failed elv_unconfigured at verifying, candidates released, nothing sent", async () => {
    setEnv(h.env, { ELV_API_KEY: "  " });
    const { runId } = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", stage: "verifying", failure_code: "elv_unconfigured" });
    expect(await released(runId)).toHaveLength(2); // TASK-004-027: excluded run_ended, not candidate
    expect(elvCalls(up)).toEqual([]);
  }, SLOW);

  it("ENG-INT-035 never uploads twice: no HTTP answer, or a marker left by a crashed tick, fails the run without resubmitting", async () => {
    v.elvFault = (k) => (k === "upload" ? new TypeError("fetch failed") : undefined);
    const a = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    expect(await runRow(h, a.runId)).toMatchObject({ status: "failed", failure_code: "elv_unavailable" });
    expect((await runRow(h, a.runId)).failure_reason).toContain("not sent again");
    const crashed = JSON.stringify({ v: 1, lang_id: 0, lang_retry: {}, elv: { phase: "uploading", at: T0.toISOString() } });
    const b = await verifying(2, us("b", 2), { brand: "inlume", run: { cursor_json: crashed } });
    await tick(at(MIN));
    expect(await runRow(h, b.runId)).toMatchObject({ status: "failed", failure_code: "elv_unavailable" });
    expect(v.n.upload).toBe(1);
  }, SLOW);

  it("ENG-INT-035 a 503 on progress / download retries the stage on the same list", async () => {
    v.elvFault = (k, n) => ((k === "progress" || k === "download") && n === 1 ? e503() : undefined);
    const { runId } = await verifying(1, us("a", 2), { brand: "inlume" });
    await tick();
    await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ stage: "verifying", attempts: 1 });
    await tick(at(2 * MIN));
    // A finished progress read does not reset the count before the download
    // (a download that always fails must still reach LA_STAGE_MAX_ATTEMPTS).
    expect(await runRow(h, runId)).toMatchObject({ stage: "verifying", attempts: 2 });
    await tick(at(10 * MIN));
    expect(await runRow(h, runId)).toMatchObject({ stage: "loading", verified: 2, attempts: 0 });
    expect(v.n).toEqual({ upload: 1, progress: 3, download: 2 });
  }, SLOW);
});

describe("ENG-INT-047 / ENG-INT-043 / GAP-5", () => {
  it("ENG-INT-047 LA-ENG-009 only strict ok is verified; verify_breakdown + counts are written stage-wise", async () => {
    v.mx["ms.example"] = MS;
    const ls: Lead[] = [{ d: "ms.example" }, { d: "ok1.example" }, { d: "ok2.example" }, { d: "c.example", email: "catch@c.example" },
      { d: "b.example", email: "bad@b.example" }, { d: "u.example", email: "unknown@u.example" }];
    v.result = (e) => (e.startsWith("unknown") ? "unknown" : e.startsWith("catch") ? "ok_for_all" : e.startsWith("bad") ? "email_disabled" : "ok");
    const { runId } = await verifying(1, ls);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ pulled: 13, filtered_out: 7, eligible: 6, verified: null, loaded: null });
    await tick(at(MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ stage: "loading", pulled: 13, filtered_out: 7, eligible: 6, verified: 2, loaded: null });
    expect(JSON.parse(r.verify_json)).toEqual({ ok: 2, ok_for_all: 1, email_disabled: 1, unknown: 1, microsoft_mx: 1 });
    const verified = (await leads(runId)).filter((l) => l.state === "verified");
    expect(verified.map((l) => l.domain)).toEqual(["ok1.example", "ok2.example"]);
    expect(verified.every((l) => l.elv_result === "ok")).toBe(true);
    expect(v.uploads[0]).not.toContain("jane@ms.example");
  }, SLOW);

  it("GAP-5 engine off / rule disabled mid-verifying -> skipped, no upstream call", async () => {
    const a = await verifying(1, us("a", 2));
    await setting(h, "lead_automation.engine", "off");
    await tick();
    expect(await runRow(h, a.runId)).toMatchObject({ status: "skipped", failure_code: "engine_off" });
    await engineOn(h);
    const b = await verifying(2, us("b", 2));
    await h.env.DB.prepare("UPDATE lg_la_rules SET state = 'disabled' WHERE id = ?").bind(b.ruleId).run();
    await tick(at(MIN));
    expect(await runRow(h, b.runId)).toMatchObject({ status: "skipped", failure_code: "rule_disabled" });
    expect([...dohCalls(up), ...siteCalls(up), ...elvCalls(up)]).toEqual([]);
  }, SLOW);
});
