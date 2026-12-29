// AUD-F78 -- the deal is re-read right before a row acts.
// The lookup caches pd_status ONCE (lookupDealPipelines only runs while the
// pipeline is unknown), so a deal that closes after its row was detected
// used to get a task (QA TASK-005-105: lost 802547 -> #7000003, purged
// 802548 -> #7000004) and a re-opened deal stayed skipped_closed for ever.
// Now: GET /deals/{id} before would_create / POST /activities, at most once
// per deal per tick (this tick's lookup answer counts), won / lost /
// deleted / missing => skipped_closed, the fresh status cached either way.
// The bot's own close report (sdr_deals.status) still needs no request.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// These tests are written on a 30-minute grace timeline; the production
// value (120, replyguard.test.ts RG-U-013) only shifts it.
vi.mock("../types", async (orig) => ({ ...(await orig<typeof import("../types")>()), INTENT_GRACE_MINUTES: 30 }));
import { runIntentAudit, writeAuditMode } from "../audit";
import { createHarness, type Harness } from "./helpers/harness";
import {
  activitiesCalls,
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
const DEAL = 802547;
const PERSON = 583940;
const T0 = "2026-10-03 04:00:00";
const at = (minutes: number) => new Date(Date.parse(`${T0.replace(" ", "T")}Z`) + minutes * 60_000);
const INBOUND = (body: string) =>
  `<p>Initial inbound reply from Instantly campaign</p><p>Campaign: PLQ Outbound NV</p><p>Reply body: ${body}</p>`;
const PHONE = "Call me at 555-0134 & mornings are best";
const AVAIL = "Tuesday at 3pm works";
const flagged = (id: number, deal: number, body = PHONE, addTime = T0) =>
  rawNote(id, { deal_id: deal, person_id: PERSON, add_time: addTime, content: INBOUND(body) });
/** GET /deals/{id} (not /activities), in call order. */
const dealReads = (calls: AcCall[]): number[] =>
  calls.flatMap((c) => {
    const m = /\/deals\/(\d+)$/.exec(c.path);
    return m && c.method === "GET" ? [Number(m[1])] : [];
  });

let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  await h.seedQuota(3_000_000, 4_130_000);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await h.dispose();
});

const row = (deal = DEAL, intent = "PHONE_REQUEST") =>
  h.env.DB.prepare("SELECT * FROM sdr_intent_audit WHERE deal_id = ? AND intent = ?").bind(deal, intent).first<Record<string, unknown>>();
const cached = async (deal = DEAL) =>
  (await h.env.DB.prepare("SELECT pd_status FROM sdr_ac_deal_rollup WHERE deal_id = ?").bind(deal).first<{ pd_status: string | null }>())?.pd_status;
const activate = () => writeAuditMode(h.env, "active", "qa@westpeak.example", at(0));

type DealAnswer = "open" | "lost" | "won" | "deleted" | "null" | "404";
const answer = (state: DealAnswer, id: number): Response =>
  state === "null"
    ? envelope(null)
    : state === "404"
      ? new Response(JSON.stringify({ success: false, error: "Deal not found" }), { status: 404, headers: QUOTA_HEADERS })
      : rawDeal(id, 59, { status: state });
/** A stub whose GET /deals/{id} answers whatever `deal.state` says NOW. */
const mutableDeal = (notes: () => Response) => {
  const deal = { state: "open" as DealAnswer };
  const calls = stubPipedrive({ notes, deal: (id) => answer(deal.state, id), createActivity: () => envelope({ id: 7000003 }) });
  return { deal, calls };
};

describe("AUD-F78-U-001: a deal that closes after its row was detected never gets a task", () => {
  for (const [late, cachedAs] of [["lost", "lost"], ["won", "won"], ["deleted", "deleted"], ["null", "deleted"], ["404", "deleted"]] as const) {
    it(`active: open at lookup, ${late} at verification => skipped_closed, ZERO POSTs, rollup cached '${cachedAs}'`, async () => {
      const { deal, calls } = mutableDeal(() => envelope([flagged(78001, DEAL)], paging(false)));
      await runIntentAudit(h.env, at(10)); // indexed + looked up (open), not due yet
      expect(await cached()).toBe("open");
      expect(await row()).toMatchObject({ action: "pending" });
      deal.state = late;
      await activate();
      const r = await runIntentAudit(h.env, at(31));
      expect(r.verify).toMatchObject({ mode: "active", checked: 1, skipped_closed: 1, created: 0, failed: 0, retried: 0 });
      expect(await row()).toMatchObject({ action: "skipped_closed", created_activity_id: null, attempts: 0, last_error: null });
      expect(postedActivities(calls)).toEqual([]);
      expect(dealReads(calls)).toEqual([DEAL, DEAL]); // the lookup, then ONE re-read
      expect(await cached()).toBe(cachedAs);
    }, SLOW);
  }

  it("shadow: a late close is skipped_closed, not would_create (so the switch to active has nothing to reopen)", async () => {
    const { deal, calls } = mutableDeal(() => envelope([flagged(78002, DEAL)], paging(false)));
    await runIntentAudit(h.env, at(10));
    deal.state = "lost";
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "skipped_closed" });
    expect(postedActivities(calls)).toEqual([]);
  }, SLOW);

  it("QA E2E-AUD-007 path: would_create in shadow, closed in Pipedrive, reopened by the switch => skipped_closed, no POST", async () => {
    const { deal, calls } = mutableDeal(() => envelope([flagged(78003, DEAL)], paging(false)));
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "would_create" });
    deal.state = "lost";
    // What PUT /api/audit/mode does to a < 24 h would_create row.
    await h.env.DB.prepare("UPDATE sdr_intent_audit SET action = 'pending', check_after = ? WHERE deal_id = ?").bind(at(40).toISOString(), DEAL).run();
    await activate();
    await runIntentAudit(h.env, at(41));
    expect(await row()).toMatchObject({ action: "skipped_closed", created_activity_id: null });
    expect(postedActivities(calls)).toEqual([]);
    expect(await cached()).toBe("lost");
  }, SLOW);
});

describe("AUD-F78-U-002: a re-opened deal becomes eligible again", () => {
  it("won at lookup => skipped_closed; re-opened in Pipedrive => the next flagged reply on it is created (one POST)", async () => {
    const notes = [flagged(78101, DEAL)];
    const { deal, calls } = mutableDeal(() => envelope(notes, paging(false)));
    deal.state = "won";
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "skipped_closed" });
    expect(activitiesCalls(calls)).toEqual([]); // closed: no activities call
    expect(await cached()).toBe("won");

    deal.state = "open";
    notes.push(flagged(78102, DEAL, AVAIL, "2026-10-03 05:00:00"));
    await runIntentAudit(h.env, at(70)); // indexed, not due
    const before = dealReads(calls).length;
    const r = await runIntentAudit(h.env, at(91));
    expect(r.verify).toMatchObject({ checked: 1, created: 1 });
    expect(await row(DEAL, "AVAILABILITY")).toMatchObject({ action: "created", created_activity_id: 7000003 });
    expect(postedActivities(calls)).toHaveLength(1);
    expect(dealReads(calls).length - before).toBe(1); // cache said won => ONE re-read, reused before the POST
    expect(await cached()).toBe("open");
    // A settled row is terminal: the old skipped_closed row is not revisited.
    expect(await row()).toMatchObject({ action: "skipped_closed" });
  }, SLOW);

  it("cache says won, Pipedrive says open at the row's own first check => created", async () => {
    const { deal, calls } = mutableDeal(() => envelope([flagged(78103, DEAL)], paging(false)));
    deal.state = "won";
    await runIntentAudit(h.env, at(10));
    expect(await cached()).toBe("won");
    deal.state = "open";
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "created" });
    expect(postedActivities(calls)).toHaveLength(1);
    expect(dealReads(calls)).toEqual([DEAL, DEAL]);
  }, SLOW);
});

describe("AUD-F78-U-003: an open deal is still created exactly once, at one re-read per deal per tick", () => {
  it("two intents on one open deal => two POSTs, one GET /deals in the tick; later ticks read and write nothing", async () => {
    const { calls } = mutableDeal(() => envelope([flagged(78201, DEAL), flagged(78202, DEAL, AVAIL)], paging(false)));
    await runIntentAudit(h.env, at(10));
    await activate();
    const before = dealReads(calls).length;
    await runIntentAudit(h.env, at(31));
    expect(dealReads(calls).length - before).toBe(1);
    expect(postedActivities(calls)).toHaveLength(2);
    expect(await row()).toMatchObject({ action: "created" });
    expect(await row(DEAL, "AVAILABILITY")).toMatchObject({ action: "created" });
    const after = calls.length;
    await runIntentAudit(h.env, at(41));
    await runIntentAudit(h.env, at(51));
    expect(postedActivities(calls)).toHaveLength(2);
    expect(dealReads(calls.slice(after))).toEqual([]);
  }, SLOW);

  it("a deal looked up THIS tick is not read again before acting", async () => {
    const { calls } = mutableDeal(() => envelope([flagged(78203, DEAL)], paging(false)));
    await activate();
    await runIntentAudit(h.env, at(31));
    expect(dealReads(calls)).toEqual([DEAL]);
    expect(postedActivities(calls)).toHaveLength(1);
  }, SLOW);
});

describe("AUD-F78-U-004: budget and 429 behaviour is unchanged", () => {
  it("a 429 on the re-read burns one attempt (retry in 10 min) and never POSTs; the retry on an open deal creates once", async () => {
    let limited = false;
    const calls = stubPipedrive({
      notes: () => envelope([flagged(78301, DEAL)], paging(false)),
      deal: (id) =>
        limited ? new Response(JSON.stringify({ success: false, error: "Too many requests" }), { status: 429, headers: QUOTA_HEADERS }) : rawDeal(id, 59),
      createActivity: () => envelope({ id: 7000005 }),
    });
    await runIntentAudit(h.env, at(10));
    limited = true;
    await activate();
    const r = await runIntentAudit(h.env, at(31));
    expect(r.verify).toMatchObject({ checked: 1, retried: 1, created: 0 });
    expect(r.verify?.last_error).toMatch(/^pipedrive_429: /);
    expect(await row()).toMatchObject({ action: "pending", attempts: 1, check_after: at(41).toISOString() });
    expect(postedActivities(calls)).toEqual([]);
    expect(await cached()).toBe("open"); // an error says nothing about the deal: the cache is untouched
    limited = false;
    await runIntentAudit(h.env, at(41));
    expect(await row()).toMatchObject({ action: "created", created_activity_id: 7000005, attempts: 1 });
    expect(postedActivities(calls)).toHaveLength(1);
  }, SLOW);

  it("a red budget makes zero upstream calls -- no re-read either", async () => {
    const calls = stubPipedrive({ notes: () => envelope([flagged(78302, DEAL)], paging(false)), deal: (id) => rawDeal(id, 59) });
    await runIntentAudit(h.env, at(10));
    await h.seedQuota(100_000, 4_130_000, at(30).toISOString());
    const after = calls.length;
    await activate();
    const r = await runIntentAudit(h.env, at(31));
    expect(r.skipped).toBe("quota_red");
    expect(calls.slice(after)).toEqual([]);
    expect(await row()).toMatchObject({ action: "pending" });
  }, SLOW);
});

describe("AUD-F78-U-005: the bot's close report is still honoured without a request", () => {
  it("sdr_deals.status lost, Pipedrive (cache and live) open => skipped_closed, no re-read, no activities call", async () => {
    const { calls } = mutableDeal(() => envelope([flagged(78401, DEAL)], paging(false)));
    await runIntentAudit(h.env, at(10));
    await h.env.DB.prepare("INSERT INTO sdr_deals (deal_id, lane, status) VALUES (?, 'plqi', 'lost')").bind(DEAL).run();
    await activate();
    const after = calls.length;
    await runIntentAudit(h.env, at(31));
    expect(await row()).toMatchObject({ action: "skipped_closed" });
    expect(dealReads(calls.slice(after))).toEqual([]);
    expect(activitiesCalls(calls.slice(after))).toEqual([]);
    expect(postedActivities(calls)).toEqual([]);
  }, SLOW);
});
