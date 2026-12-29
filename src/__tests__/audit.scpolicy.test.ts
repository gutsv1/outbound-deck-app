// AUD-SC-001..008 (plan §5.4; QA test-plan-audit.md AUD-001..008, same
// scenarios). 2026-11-24, Abe via Pedro: SalesCanyon outbound (pipeline 63,
// lane `saleout` while the pipeline is unknown) goes to self-signup, so the
// intent audit makes NO "Call to Book" / "Lead Gave Availability - Book ASAP"
// task for it, in active or shadow. The row settles `skipped_stale` with the
// `sc_outbound_policy:` marker and counts as verify.skipped_policy.
// Policy cases leave `createActivity` unset: any POST throws in the stub, and
// the recorded call log proves zero POSTs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The 30-minute grace timeline of audit.f78.test.ts.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { handleAuditMode, runIntentAudit, verifyAndAct, writeAuditMode } from "../audit";
import type { SdrUser } from "../types";
import { createHarness, type Harness } from "./helpers/harness";
import {
  activitiesCalls,
  dealsCalls,
  envelope,
  paging,
  postedActivities,
  QUOTA_HEADERS,
  rawDeal,
  rawNote,
  stubPipedrive,
  type AcCall,
} from "./helpers/acstub";

const SLOW = 30_000;
const MARKER = "sc_outbound_policy:";
const PERSON = 583940;
const T0 = "2026-10-03 04:00:00";
const at = (minutes: number) => new Date(Date.parse(`${T0.replace(" ", "T")}Z`) + minutes * 60_000);
const ADMIN = { id: 1, email: "qa-admin@westpeak.example", role: "admin", client_id: null } as unknown as SdrUser;
const INBOUND = (body: string, campaign: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: ${campaign}</p><p>Reply body: ${body}</p>`;
const PHONE = "Call me at 555-0134 & mornings are best";
const AVAIL = "Tuesday at 3pm works";
const flagged = (id: number, deal: number, body = PHONE, addTime = T0, campaign = "PLQ Outbound NV") =>
  rawNote(id, { deal_id: deal, person_id: PERSON, add_time: addTime, content: INBOUND(body, campaign) });
const notes = (list: Record<string, unknown>[]) => () => envelope(list, paging(false));
const created = (id = 7000001) => () => envelope({ id });
const fail500 = () =>
  new Response(JSON.stringify({ success: false, error: "boom" }), { status: 500, headers: QUOTA_HEADERS });

let h: Harness;
let logs: string[];

beforeEach(async () => {
  h = await createHarness(true, true);
  await h.seedQuota(3_000_000, 4_130_000);
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await h.dispose();
});

const row = (deal: number, intent = "PHONE_REQUEST") =>
  h.env.DB.prepare("SELECT deal_id, intent, action, last_error, checked_at, claimed_by, created_activity_id FROM sdr_intent_audit WHERE deal_id = ? AND intent = ?")
    .bind(deal, intent).first<Record<string, unknown>>();
const rollup = (deal: number) =>
  h.env.DB.prepare("SELECT lane, pd_pipeline_id FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(deal).first<{ lane: string; pd_pipeline_id: number | null }>();
const activate = () => writeAuditMode(h.env, "active", "qa@westpeak.example", at(0));
const switchTo = (mode: string, now: Date) =>
  handleAuditMode(h.env, ADMIN, new Request("https://outbound-deck.test/api/audit/mode", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }),
  }), now);
/** GET /deals/{id} (not /activities) issued after `from` in the log. */
const dealReads = (calls: AcCall[], from = 0) => dealsCalls(calls.slice(from));

/** The policy outcome, read from the D1 row. */
async function expectPolicySkip(deal: number, intent = "PHONE_REQUEST"): Promise<void> {
  const r = await row(deal, intent);
  expect(r).toMatchObject({ action: "skipped_stale", created_activity_id: null });
  expect(String(r?.last_error)).toMatch(/^sc_outbound_policy: /);
  expect(r?.checked_at).not.toBeNull();
}

/** A due PHONE_REQUEST row seeded straight into D1 (the lease suites'
 *  pattern) plus its rollup, so verifyAndAct runs with an empty lookup memo
 *  and the fresh GET /deals/{id} is the one at (d) / (f). */
async function seedDue(deal: number, rollupLane: string, pipeline: number | null, now: Date): Promise<void> {
  const iso = (m: number) => new Date(now.getTime() + m * 60_000).toISOString();
  await h.env.DB.prepare(
    "INSERT INTO sdr_intent_audit (deal_id, intent, note_id, person_id, lane, note_add_time, detected_at, check_after, verbatim) " +
      "VALUES (?, 'PHONE_REQUEST', ?, ?, ?, ?, ?, ?, 'call me 555 123 4567')",
  ).bind(deal, deal, PERSON, rollupLane, iso(-40), iso(-39), iso(-10)).run();
  await h.env.DB.prepare(
    "INSERT INTO sdr_ac_deal_rollup (deal_id, lane, pd_pipeline_id, updated_at) VALUES (?, ?, ?, ?)",
  ).bind(deal, rollupLane, pipeline, iso(-39)).run();
}

describe("AUD-SC-001/002 (QA AUD-001): active mode, pipeline 63 => skipped_stale + marker, no Pipedrive activity call", () => {
  for (const [id, body, intent, deal] of [
    ["AUD-SC-001", PHONE, "PHONE_REQUEST", 863001],
    ["AUD-SC-002", AVAIL, "AVAILABILITY", 863002],
  ] as const) {
    it(`${id}: ${intent}, past grace`, async () => {
      const calls = stubPipedrive({ notes: notes([flagged(deal - 800000, deal, body)]), deal: (d) => rawDeal(d, 63) });
      await activate();
      const r = await runIntentAudit(h.env, at(31));
      expect(r.verify).toMatchObject({ mode: "active", checked: 1, skipped_policy: 1, skipped_stale: 0, created: 0, failed: 0, retried: 0 });
      await expectPolicySkip(deal, intent);
      expect(postedActivities(calls)).toEqual([]);
      expect(activitiesCalls(calls)).toEqual([]);
      expect(dealReads(calls)).toEqual([deal]); // the lane lookup only, no re-read
    }, SLOW);
  }

  it("QA AUD-001: PHONE_REQUEST and AVAILABILITY on one deal => both skipped, zero activity calls", async () => {
    const deal = 863003;
    const calls = stubPipedrive({
      notes: notes([flagged(63031, deal, PHONE), flagged(63032, deal, AVAIL, "2026-10-03 04:01:00")]),
      deal: (d) => rawDeal(d, 63),
    });
    await activate();
    const r = await runIntentAudit(h.env, at(32));
    expect(r.verify).toMatchObject({ checked: 2, skipped_policy: 2, created: 0 });
    await expectPolicySkip(deal, "PHONE_REQUEST");
    await expectPolicySkip(deal, "AVAILABILITY");
    expect(postedActivities(calls)).toEqual([]);
    expect(activitiesCalls(calls)).toEqual([]);
  }, SLOW);
});

describe("AUD-SC-003 (QA AUD-002): shadow mode, pipeline 63", () => {
  it("skipped_stale (not would_create), zero activity calls, and the switch to active reopens nothing", async () => {
    const deal = 863004;
    const calls = stubPipedrive({ notes: notes([flagged(63041, deal)]), deal: (d) => rawDeal(d, 63) });
    const r = await runIntentAudit(h.env, at(31));
    expect(r.verify).toMatchObject({ mode: "shadow", checked: 1, skipped_policy: 1, would_create: 0 });
    await expectPolicySkip(deal);
    expect(activitiesCalls(calls)).toEqual([]);
    const res = await switchTo("active", at(33));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, backfill: { rows_reopened: 0 } });
    await expectPolicySkip(deal);
    const next = await runIntentAudit(h.env, at(41));
    expect(next.verify).toMatchObject({ mode: "active", checked: 0 });
    expect(postedActivities(calls)).toEqual([]);
  }, SLOW);
});

describe("AUD-SC-004/005 (QA AUD-003/004): controls keep creating Call to Book", () => {
  for (const [id, pipeline, deal] of [["AUD-SC-004 (59, PelicanIQ)", 59, 802428], ["AUD-SC-005 (66, Salein, D1)", 66, 866001]] as const) {
    it(`${id}: active => created, exactly one POST "Call to Book"`, async () => {
      const calls = stubPipedrive({ notes: notes([flagged(deal - 800000, deal)]), deal: (d) => rawDeal(d, pipeline), createActivity: created() });
      await activate();
      const r = await runIntentAudit(h.env, at(31));
      expect(r.verify).toMatchObject({ checked: 1, created: 1, skipped_policy: 0, skipped_stale: 0 });
      expect(await row(deal)).toMatchObject({ action: "created", created_activity_id: 7000001, last_error: null });
      const posts = postedActivities(calls);
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toMatchObject({ subject: "Call to Book", deal_id: deal });
      expect((await rollup(deal))?.pd_pipeline_id).toBe(pipeline);
    }, SLOW);
  }
});

describe("AUD-SC-006 (QA AUD-005): pipeline unknown in the rollup => the lane decides", () => {
  it("lookup failed, rollup lane saleout (SC campaign) => skipped_stale, zero activity calls, no re-read", async () => {
    const deal = 863006;
    const calls = stubPipedrive({ notes: notes([flagged(63061, deal, PHONE, T0, "SC v17 NV")]), deal: fail500 });
    await activate();
    const before = calls.length;
    const r = await runIntentAudit(h.env, at(31));
    expect(await rollup(deal)).toMatchObject({ lane: "saleout", pd_pipeline_id: null });
    expect(r.verify).toMatchObject({ checked: 1, skipped_policy: 1, created: 0, retried: 0 });
    await expectPolicySkip(deal);
    expect(postedActivities(calls)).toEqual([]);
    expect(activitiesCalls(calls)).toEqual([]);
    expect(dealReads(calls, before).length).toBeGreaterThan(0); // the failed lookup(s) only
  }, SLOW);

  it("control: unknown pipeline on another lane is not skipped (the verifier goes on to Pipedrive)", async () => {
    const deal = 802441;
    const calls = stubPipedrive({ notes: notes([flagged(59061, deal)]), deal: fail500 });
    await activate();
    const r = await runIntentAudit(h.env, at(31));
    expect((await rollup(deal))?.pd_pipeline_id).toBeNull();
    expect((await rollup(deal))?.lane).not.toBe("saleout");
    expect(r.verify).toMatchObject({ checked: 1, skipped_policy: 0 });
    expect(activitiesCalls(calls)).toEqual([deal]);
    expect(String((await row(deal))?.last_error ?? "")).not.toMatch(/^sc_outbound_policy/);
  }, SLOW);

  it("control: a known pipeline wins over lane saleout (59 + saleout => created)", async () => {
    const deal = 802454;
    const now = at(60);
    await seedDue(deal, "saleout", 59, now);
    await activate();
    const calls = stubPipedrive({ deal: (d) => rawDeal(d, 59), createActivity: created() });
    const v = await verifyAndAct(h.env, now, "active");
    expect(v).toMatchObject({ checked: 1, created: 1, skipped_policy: 0 });
    expect(postedActivities(calls)).toHaveLength(1);
  }, SLOW);
});

describe("AUD-SC-007 (QA AUD-006): second check point, the fresh GET /deals/{id} says 63", () => {
  for (const mode of ["active", "shadow"] as const) {
    it(`${mode}: rollup pipeline NULL, lane unmapped => skipped_stale, zero POSTs`, async () => {
      const deal = 863007;
      const now = at(60);
      await seedDue(deal, "unmapped", null, now);
      if (mode === "active") await activate();
      const calls = stubPipedrive({ deal: (d) => rawDeal(d, 63) });
      const v = await verifyAndAct(h.env, now, mode);
      expect(v).toMatchObject({ mode, checked: 1, skipped_policy: 1, created: 0, would_create: 0, failed: 0, retried: 0 });
      await expectPolicySkip(deal);
      expect(postedActivities(calls)).toEqual([]);
      expect(dealReads(calls)).toEqual([deal]);
    }, SLOW);
  }

  it("active: the deal moved from 59 to 63 since the lookup => skipped_stale, zero POSTs", async () => {
    const deal = 863008;
    const now = at(60);
    await seedDue(deal, "plqi", 59, now);
    await activate();
    const calls = stubPipedrive({ deal: (d) => rawDeal(d, 63) });
    const v = await verifyAndAct(h.env, now, "active");
    expect(v).toMatchObject({ checked: 1, skipped_policy: 1, created: 0 });
    await expectPolicySkip(deal);
    expect(postedActivities(calls)).toEqual([]);
  }, SLOW);

  it("control: rollup pipeline NULL, fresh GET says 59 => created", async () => {
    const deal = 802467;
    const now = at(60);
    await seedDue(deal, "unmapped", null, now);
    await activate();
    const calls = stubPipedrive({ deal: (d) => rawDeal(d, 59), createActivity: created() });
    const v = await verifyAndAct(h.env, now, "active");
    expect(v).toMatchObject({ checked: 1, created: 1, skipped_policy: 0 });
    expect(postedActivities(calls)).toHaveLength(1);
  }, SLOW);
});

describe("AUD-SC-008 (QA AUD-007): a newer inbound re-arms the skipped row (acnotes CR-3)", () => {
  it("the next tick settles skipped_stale again with zero upstream verifier calls, and it does not loop", async () => {
    const deal = 863009;
    const list = [flagged(63091, deal)];
    const calls = stubPipedrive({ notes: notes(list), deal: (d) => rawDeal(d, 63) });
    await activate();
    await runIntentAudit(h.env, at(31));
    await expectPolicySkip(deal);

    list.push(flagged(63092, deal, "Call me at 555-0199 please", "2026-10-03 05:00:00"));
    await runIntentAudit(h.env, at(70)); // indexed, re-armed, not due yet
    expect(await row(deal)).toMatchObject({ action: "pending", last_error: null });

    const from = calls.length;
    const r = await runIntentAudit(h.env, at(91));
    expect(r.verify).toMatchObject({ checked: 1, skipped_policy: 1, created: 0 });
    await expectPolicySkip(deal);
    const tick = calls.slice(from);
    expect(activitiesCalls(tick)).toEqual([]);
    expect(postedActivities(tick)).toEqual([]);
    expect(dealsCalls(tick)).toEqual([]); // pipeline known: no lookup, no re-read

    const again = await runIntentAudit(h.env, at(101));
    expect(again.verify).toMatchObject({ checked: 0, skipped_policy: 0 });
    await expectPolicySkip(deal);
  }, SLOW);
});

describe("QA AUD-008: summary log line and the claim token", () => {
  it("the sdr_intent_audit summary line carries skipped_policy with the right count", async () => {
    stubPipedrive({
      notes: notes([flagged(63101, 863010), flagged(63102, 863011), flagged(59101, 802480)]),
      deal: (d) => rawDeal(d, d === 802480 ? 59 : 63),
      createActivity: created(),
    });
    await activate();
    await runIntentAudit(h.env, at(31));
    const summary = logs
      .filter((l) => l.startsWith("sdr_intent_audit {"))
      .map((l) => JSON.parse(l.slice("sdr_intent_audit ".length)) as Record<string, unknown>)
      .find((o) => "checked" in o);
    expect(summary).toMatchObject({ checked: 3, created: 1, skipped_policy: 2, skipped_stale: 0, mode: "active" });
  }, SLOW);

  it("the policy settle writes only under this tick's claim token", async () => {
    const deal = 863012;
    const now = at(60);
    await seedDue(deal, "unmapped", null, now);
    await activate();
    const calls = stubPipedrive({
      // Another tick takes the row over while this one is inside the re-read.
      deal: (async (d: number) => {
        await h.env.DB.prepare("UPDATE sdr_intent_audit SET claimed_by = 'other-tick' WHERE deal_id = ?").bind(d).run();
        return rawDeal(d, 63);
      }) as never,
    });
    const v = await verifyAndAct(h.env, now, "active");
    expect(v).toMatchObject({ checked: 1, skipped_policy: 0, created: 0 });
    expect(await row(deal)).toMatchObject({ action: "pending", claimed_by: "other-tick", last_error: null });
    expect(postedActivities(calls)).toEqual([]);
  }, SLOW);
});
