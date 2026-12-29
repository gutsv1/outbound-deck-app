// ENG-INT-036..044, 047 (leads/add half), GAP-2/GAP-5 loading halves: the
// loading stage (src/laload.ts) driven through the minute-cron dispatcher.
// The engine is made available via env LA_ENGINE_AVAILABLE = "1" (KEYS). leads/add is the existing
// Instantly stub ledger (helpers/ixaddleads.ts via helpers/laloadfx.ts) on
// top of the laengfx recording stub; the real network is never reached.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  ago, at, cid, DAY, events, HOUR, instantly, KEYS, MIN, one, ruleRow, rows, runRow, seedRun, setEnv, setting, SLOW,
  stubUpstream, T0, type Json, type Upstream,
} from "./helpers/laengfx";
import { addEmails, addLeadRows, createdLeads, loadingRun, stubAddLeads, type AddCall } from "./helpers/laloadfx";
import type { IxAddLeadsOpts } from "./helpers/ixaddleads";
import { countsConsistent, eventText, loadRows } from "../lacore";
import { runLeadAutomation, runLeadAutomationEngine } from "../laengine";
import { runLoading } from "../laload";
import { claimRun } from "../lastate";


let h: Harness; let up: Upstream; let adds: AddCall[];
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  h = await createHarness(false);
  setEnv(h.env, KEYS);
  up = stubUpstream();
  adds = stubAddLeads(up);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await h.dispose();
});

/** Re-install the leads/add ledger with knobs (replaces the default one). */
const ledger = (o: IxAddLeadsOpts) => { vi.unstubAllGlobals(); up = stubUpstream({ slack: up.slack }); adds = stubAddLeads(up, o); };
const tick = (when: Date = T0) => runLeadAutomation(h.env, when);
const leads = (runId: number) => rows(h, "SELECT id, email, state, loaded_at FROM lg_la_leads WHERE run_id = ? ORDER BY id", runId);
const states = async (runId: number) => {
  const out: Record<string, number> = {};
  for (const l of await leads(runId)) out[l.state] = (out[l.state] ?? 0) + 1;
  return out;
};
const texts = async (runId: number) => (await events(h, runId)).map((e) => eventText(e.kind, JSON.parse(e.detail_json)));
const firstId = async (runId: number) => (await leads(runId))[0].id as number;
/** Tick until the run is terminal (each tick at the run's next_attempt_at). */
async function untilDone(runId: number, max = 12) {
  for (let i = 0; i < max; i++) {
    const r = await runRow(h, runId);
    if (!["queued", "running"].includes(r.status)) return r;
    const due = r.next_attempt_at ? new Date(Math.max(Date.parse(r.next_attempt_at), T0.getTime())) : T0;
    vi.setSystemTime(due);
    await tick(due);
  }
  return runRow(h, runId);
}

describe("ENG-INT-036 happy path", () => {
  it("ENG-INT-036 LA-ENG-008 verified leads load in one chunk: done, counters, stock_after, lead body, list freed, failures reset", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 3);
    await h.env.DB.prepare("UPDATE lg_la_rules SET consecutive_failures = 2 WHERE id = ?").bind(ruleId).run();
    expect(await tick()).toMatchObject({ claimed: 1, steps: { loading: 1 } });
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "done", stage: "loading", failure_code: null, loaded: 3, skipped_existing: 0,
      load_failed: 0, stock_after: 303, lease_until: null });
    expect(countsConsistent(r)).toBe(true);
    expect(JSON.parse(r.load_json)).toEqual({ skipped_count: 0, duplicated_leads: 0, in_blocklist: 0, invalid_email_count: 0,
      duplicate_email_count: 0, load_failed: 0 });
    // The ELV address list is dropped from the saved state once loading starts.
    const cur = JSON.parse(r.cursor_json);
    expect(cur.elv).toMatchObject({ phase: "uploaded", list_id: "list1", emails_sent: 3 });
    expect(cur.elv.emails).toBeUndefined();
    expect(cur.load).toEqual({ queued: 3, at: T0.toISOString() });
    expect(adds).toHaveLength(1);
    const b = adds[0].body;
    expect(b).toMatchObject({ campaign_id: cid(1), skip_if_in_workspace: true, verify_leads_on_import: false,
      idempotency_key: `la-${runId}-${await firstId(runId)}` });
    expect(b.leads[0]).toEqual({ email: "jane@v1.example", first_name: "Jane", company_name: "v1 Co", website: "https://v1.example",
      custom_variables: { services: "web design", examples: "a, b", ev_status: "ok", ev_date: ago(DAY).slice(0, 10), ev_ok: 1,
        ev_catchall: 0, ev_block: 0, la_source: "builtwith:Shopify:GB", la_run: runId } });
    expect(b.leads[1].first_name).toBeUndefined(); // nameless lead loads (AD-4)
    expect((await leads(runId)).every((l) => l.state === "uploaded" && l.loaded_at === T0.toISOString())).toBe(true);
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(0);
    expect(up.slack).toEqual([]);
    const t = await texts(runId);
    expect(t).toContain("Loading 3 verified leads into Instantly (1 chunk).");
    expect(t).toContain("Chunk sent: 3 loaded, 0 skipped by Instantly.");
    expect(t[t.length - 1]).toMatch(/^Done\. 3 loaded/);
    // LA-ENG-025: the only Instantly write is leads/add.
    expect(instantly(up).filter((c) => c.method !== "GET").map((c) => c.path)).toEqual(["/api/v2/leads/add"]);
  }, SLOW);

  it("ENG-INT-047 LA-ENG-009 (leads/add half) only verified leads of the run are sent; excluded ones never", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 4);
    await addLeadRows(h, runId, ruleId, 1, "westpeak", 3, "x", "excluded", "ok_for_all");
    await tick();
    const sent = adds.flatMap(addEmails);
    expect(sent).toHaveLength(4);
    const ok = new Set((await rows(h, "SELECT email FROM lg_la_leads WHERE elv_result = 'ok'")).map((l) => l.email));
    expect(sent.every((e) => ok.has(e))).toBe(true);
    expect(await states(runId)).toEqual({ uploaded: 4, excluded: 3 });
  }, SLOW);
});

describe("ENG-INT-037 Instantly skips", () => {
  it("ENG-INT-037 LA-ENG-012 leads already in the workspace are skipped_existing, not loaded; breakdown recorded", async () => {
    ledger({ inWorkspace: { westpeak: ["jane@v2.example", "jane@v4.example", "jane@v5.example"] } });
    const { runId } = await loadingRun(h, 1, 6);
    await tick();
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "done", loaded: 3, skipped_existing: 3, load_failed: 0, stock_after: 303 });
    expect(JSON.parse(r.load_json)).toMatchObject({ skipped_count: 3, load_failed: 0 });
    expect(loadRows(JSON.parse(r.load_json))).toEqual([
      { key: "skipped_count", label: "Already in the workspace (skipped by Instantly)", count: 3 }]);
    expect(await states(runId)).toEqual({ uploaded: 3, skipped_existing: 3 });
    expect(adds.every((a) => a.body.skip_if_in_workspace === true && a.body.verify_leads_on_import === false)).toBe(true);
  }, SLOW);
});

describe("chunks + caps", () => {
  it("ENG-INT-036 chunks of <= 500, <= 2 per tick; keys la-<run>-<first lead id>; no lead in two chunks", async () => {
    const { runId } = await loadingRun(h, 1, 1200);
    await tick();
    expect(adds.map((a) => a.body.leads.length)).toEqual([500, 500]);
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "loading", loaded: 1000, lease_until: null });
    await tick(at(MIN));
    expect(adds.map((a) => a.body.leads.length)).toEqual([500, 500, 200]);
    expect(await runRow(h, runId)).toMatchObject({ status: "done", loaded: 1200, stock_after: 1500 });
    const ids = (await leads(runId)).map((l) => l.id as number);
    expect(adds.map((a) => a.body.idempotency_key)).toEqual([0, 500, 1000].map((i) => `la-${runId}-${ids[i]}`));
    const sent = adds.flatMap(addEmails);
    expect(new Set(sent).size).toBe(1200);
  }, SLOW);

  it("goal cap: only `goal` verified leads are queued; the rest stay verified and are never sent", async () => {
    const { runId } = await loadingRun(h, 1, 7, { run: { goal: 5 } });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "done", loaded: 5, verified: 7 });
    expect(await states(runId)).toEqual({ uploaded: 5, verified: 2 });
    expect(await texts(runId)).toContain(
      "Loading 5 verified leads into Instantly (1 chunk). 2 more verified leads are kept, not loaded: the run's goal is reached.");
  }, SLOW);

  it("ENG-INT-042 daily cap reached mid-run: cap left 600 of 1,200 verified -> loads 600, done, shortfall noted", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 1200);
    await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "done", loaded: 1400, started_at: ago(2 * HOUR),
      created_at: ago(2 * HOUR), finished_at: ago(HOUR) });
    await tick();
    await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "done", loaded: 600, failure_code: null });
    expect(await states(runId)).toEqual({ uploaded: 600, verified: 600 });
    expect(adds.map((a) => a.body.leads.length)).toEqual([500, 100]);
    expect((await texts(runId)).some((t) => t.includes("600 more verified leads are kept, not loaded: today's daily cap is reached."))).toBe(true);
  }, SLOW);

  it("nothing left of today's cap at loading -> skipped daily_cap_reached, no leads/add", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 3, { rule: { daily_cap: 100 } });
    await seedRun(h, { rule_id: ruleId, campaign_id: cid(1), status: "done", loaded: 100, started_at: ago(HOUR), created_at: ago(HOUR) });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: "daily_cap_reached", loaded: 0 });
    expect(adds).toEqual([]);
    expect(await states(runId)).toEqual({ verified: 3 });
  }, SLOW);
});

describe("ENG-INT-038 ambiguous leads/add", () => {
  it("ENG-INT-038 LA-ENG-016 a lost answer is retried with the same leads and key; Instantly replays; nothing created twice", async () => {
    ledger({ statuses: ["lost"] });
    const { runId } = await loadingRun(h, 1, 4);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "running", stage: "loading", attempts: 1, loaded: 0 });
    expect(await states(runId)).toEqual({ queued: 4 });
    const r = await untilDone(runId);
    expect(r).toMatchObject({ status: "done", loaded: 4, skipped_existing: 0 });
    expect(adds).toHaveLength(2);
    expect(adds[1].body.idempotency_key).toBe(adds[0].body.idempotency_key);
    expect(JSON.stringify(adds[1].body.leads)).toBe(JSON.stringify(adds[0].body.leads));
    expect(adds[1].result).toMatchObject({ status: 200, replay: true });
    expect(createdLeads(adds)).toEqual(["jane@v1.example", "jane@v2.example", "jane@v3.example", "jane@v4.example"]);
    // The chunk's event is written once, so the breakdown is not doubled.
    expect((await texts(runId)).filter((t) => t.startsWith("Chunk sent"))).toHaveLength(1);
  }, SLOW);

  it("ENG-INT-038 LA-ENG-016 worker restart mid-load: sent but not settled -> the reclaimed run resends the same chunk; uploaded rows never resent", async () => {
    const { runId } = await loadingRun(h, 1, 700);
    // Tick 1: chunk 1 is settled, then the isolate dies after chunk 2 reached
    // Instantly (its D1 settle batch never lands, the lease is never released).
    const db = h.env.DB;
    let n = 0;
    const dying = { ...h.env, DB: {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (s: D1PreparedStatement[]) => {
        // 1 = queue; per chunk 3 load-guard reads (block list, Customizer,
        // workspace loads; TASK-004-026 M3) then its settle: 2-4 + 5 = chunk
        // 1, 6-8 + 9 = chunk 2 settle.
        if (++n === 9) throw new Error("isolate killed");
        return db.batch(s);
      },
    } } as unknown as typeof h.env;
    const seen = await one(h, "SELECT id, status, lease_until FROM lg_la_runs WHERE id = ?", runId);
    const c = (await claimRun(dying, seen as never, T0))!;
    await expect(runLoading(dying, c.run, c.lease, T0)).rejects.toThrow("isolate killed");
    expect(adds).toHaveLength(2);
    expect(await states(runId)).toEqual({ uploaded: 500, queued: 200 });
    // The lease runs out; a later tick reclaims the run (a crash attempt).
    const later = at(3 * MIN);
    vi.setSystemTime(later);
    await tick(later);
    expect(adds).toHaveLength(3);
    expect(adds[2].body.idempotency_key).toBe(adds[1].body.idempotency_key);
    expect(adds[2].result).toMatchObject({ replay: true });
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "done", loaded: 700, load_failed: 0 });
    expect(createdLeads(adds)).toHaveLength(700);
    expect(new Set(createdLeads(adds)).size).toBe(700);
  }, SLOW);
});

describe("ENG-INT-039 failed chunks", () => {
  it("ENG-INT-039 LA-ENG-017 chunk 1 ok, chunk 2 refused 400 -> partial instantly_rejected, one alert, failures reset", async () => {
    ledger({ statuses: [null, 400] });
    const { ruleId, runId } = await loadingRun(h, 1, 700);
    await h.env.DB.prepare("UPDATE lg_la_rules SET consecutive_failures = 2 WHERE id = ?").bind(ruleId).run();
    await tick();
    await tick(at(MIN));
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "partial", failure_code: "instantly_rejected", loaded: 500, load_failed: 200,
      skipped_existing: 0, stock_after: 800, alert_state: "sent" });
    expect(r.failure_reason).toMatch(/HTTP 400/);
    expect(JSON.parse(r.load_json)).toMatchObject({ load_failed: 200 });
    expect(countsConsistent(r)).toBe(true);
    expect(await states(runId)).toEqual({ uploaded: 500, load_failed: 200 });
    expect(up.slack).toHaveLength(1);
    expect(up.slack[0]).toMatch(/partly failed/);
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "enabled", consecutive_failures: 0 });
  }, SLOW);

  it("ENG-INT-039 every chunk refused -> failed instantly_rejected (counts toward auto-disable)", async () => {
    ledger({ statuses: [422] });
    const { ruleId, runId } = await loadingRun(h, 1, 3);
    await tick();
    await tick(at(MIN));
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "instantly_rejected", loaded: 0, load_failed: 3 });
    expect((await ruleRow(h, ruleId)).consecutive_failures).toBe(1);
  }, SLOW);

  it("ENG-INT-039 403 -> failed instantly_scope_missing at once; unsent leads back to verified", async () => {
    ledger({ statuses: [403] });
    const { runId } = await loadingRun(h, 1, 3);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "instantly_scope_missing", loaded: 0 });
    expect(await states(runId)).toEqual({ verified: 3 });
    expect(adds).toHaveLength(1);
  }, SLOW);

  it("ENG-INT-039 503 x5 -> instantly_unavailable after the ladder; partial when an earlier chunk loaded", async () => {
    ledger({ fault: (n) => (n === 1 ? null : 503) });
    const { runId } = await loadingRun(h, 1, 600);
    const r = await untilDone(runId);
    expect(r).toMatchObject({ status: "partial", failure_code: "instantly_unavailable", loaded: 500, load_failed: 100 });
    expect(adds).toHaveLength(6); // chunk 1 once + chunk 2 five times, same key each time
    expect(new Set(adds.slice(1).map((a) => a.body.idempotency_key)).size).toBe(1);
  }, SLOW);

  it("no Instantly key for the workspace -> failed instantly_unconfigured, nothing sent", async () => {
    setEnv(h.env, { INSTANTLY_KEY_WESTPEAK: undefined });
    const { runId } = await loadingRun(h, 1, 3);
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "instantly_unconfigured" });
    expect(adds).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-041 / GAP-5 stops mid-run", () => {
  for (const [what, act, code] of [
    ["rule disabled", (ruleId: number) => h.env.DB.prepare("UPDATE lg_la_rules SET state = 'disabled' WHERE id = ?").bind(ruleId).run(), "rule_disabled"],
    ["engine off", () => setting(h, "lead_automation.engine", "off"), "engine_off"],
  ] as const) {
    it(`ENG-INT-041 LA-ENG-024 ${what} after the first tick -> skipped ${code} before the next chunk; sent chunks stay counted`, async () => {
      const { ruleId, runId } = await loadingRun(h, 1, 1200);
      await tick();
      expect(adds).toHaveLength(2);
      await act(ruleId);
      await tick(at(MIN));
      expect(adds).toHaveLength(2);
      expect(await runRow(h, runId)).toMatchObject({ status: "skipped", failure_code: code, loaded: 1000, stock_after: 1300 });
      expect(await states(runId)).toEqual({ uploaded: 1000, verified: 200 });
    }, SLOW);
  }
});

describe("campaign auto-paused mid-run", () => {
  it("Instantly auto-pauses the campaign after chunk 1 -> rule auto-disabled, run partial campaign_auto_paused", async () => {
    const { ruleId, runId } = await loadingRun(h, 1, 1200);
    await tick();
    await h.env.DB.prepare("UPDATE sdr_cold_campaigns SET status = -1 WHERE campaign_id = ?").bind(cid(1)).run();
    await tick(at(MIN));
    expect(adds).toHaveLength(2);
    const r = await runRow(h, runId);
    expect(r).toMatchObject({ status: "partial", failure_code: "campaign_auto_paused", loaded: 1000 });
    expect(eventText("finished", { status: "partial", failure_code: "campaign_auto_paused" })).toMatch(/auto-paused/);
    expect(await ruleRow(h, ruleId)).toMatchObject({ state: "auto_disabled", disabled_reason: "campaign_auto_paused" });
    expect(await states(runId)).toEqual({ uploaded: 1000, verified: 200 });
    expect(up.slack).toHaveLength(2); // the rule card + the run card
  }, SLOW);

  it("auto-paused before any chunk -> failed campaign_auto_paused, nothing sent", async () => {
    const { runId } = await loadingRun(h, 1, 3, { camp: { status: -2 } });
    await tick();
    expect(await runRow(h, runId)).toMatchObject({ status: "failed", failure_code: "campaign_auto_paused", loaded: 0 });
    expect(adds).toEqual([]);
  }, SLOW);
});

describe("ENG-INT-044 prune", () => {
  it("ENG-INT-044 non-uploaded rows older than 90 days go; uploaded rows and open runs' rows stay; hourly only", async () => {
    const old = ago(91 * DAY);
    const closed = await seedRun(h, { status: "done", started_at: old, created_at: old });
    const open = await seedRun(h, { status: "queued", started_at: old, created_at: old, next_attempt_at: at(DAY).toISOString() });
    await addLeadRows(h, closed, 1, 1, "westpeak", 3, "ex", "excluded", "invalid", old);
    await addLeadRows(h, closed, 1, 1, "westpeak", 2, "up", "uploaded", "ok", old);
    await addLeadRows(h, closed, 1, 1, "westpeak", 2, "new", "excluded", "invalid", ago(89 * DAY));
    await addLeadRows(h, open, 1, 1, "westpeak", 2, "op", "verified", "ok", old);
    const minute = (m: number) => new Date(Date.UTC(2026, 11, 3, 21, m));
    expect((await runLeadAutomationEngine(h.env, minute(16))).pruned).toBe(0);
    expect((await runLeadAutomationEngine(h.env, minute(17))).pruned).toBe(3);
    const left = (await rows(h, "SELECT domain FROM lg_la_leads ORDER BY id")).map((l) => l.domain);
    expect(left).toEqual(["up1.example", "up2.example", "new1.example", "new2.example", "op1.example", "op2.example"]);
  }, SLOW);
});
