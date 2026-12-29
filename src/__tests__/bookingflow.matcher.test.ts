// The booking matcher's tie-break and fallbacks, the Cold Calling pipeline,
// the AC-SEQ close-out and the admin re-match (2026-11-05, branch
// pedro/sdr-booking-matcher). Same harness as bookingflow.test.ts.
// Synthetic leads only. IDs: MATCH-TB-*, MATCH-FB-*, SEQ-*, REMATCH-*.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import {
  AE,
  afterSettle,
  bookingRow,
  danaWorld,
  recordBooking,
  stubBookingWorld,
  withBookingEnv,
  type EnvelopeOverrides,
  type World,
  type WorldActivity,
} from "./helpers/bookingstub";
import { companyLabel, fullName, runBookingDrain, sameCompany, tieBreak } from "../bookingflow";
import { handleBookingRetry } from "../bookingsadmin";
import type { SdrUser } from "../types";

const SLOW = 30_000;
let h: Harness;
let world: World | undefined;

beforeEach(async () => {
  h = await createHarness(true, true);
  withBookingEnv(h);
  world = undefined;
});

afterEach(async () => {
  expect(world?.violations ?? []).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
});

const puts = (w: World, re: RegExp) => w.writes().filter((c) => c.method === "PUT" && re.test(c.path));

/** A lead with only the given identity fields (no default phone/website). */
const lead = (email: string, name: string, extra: { phone?: string; website?: string } = {}): EnvelopeOverrides => ({
  payload: {
    email, name, text_reminder_number: extra.phone ?? null,
    questions_and_answers: extra.website ? [{ question: "Website", answer: extra.website, position: 0 }] : [],
  },
});

const reply = (email: string, at: string) => h.env.DB.prepare(
  "INSERT INTO sdr_reply_deadlines (workspace, lead_email, received_at, deadline_at, state, created_at) " +
    "VALUES ('westpeak', ?, ?, ?, 'answered', ?)",
).bind(email, at, at, at).run();

const SKALEGEN = lead("arsalen@skalegen.example", "Opabife Bime", { website: "https://www.skalegen.example/" });
const skalegenWorld = () => stubBookingWorld({
  persons: [
    { id: 2879481, emails: ["contact@skalegen.example"] },
    { id: 2893939, emails: ["ops@skalegen.example"] },
  ],
  deals: [
    { id: 800582, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 2879481, update_time: "2026-11-05 10:00:00" },
    { id: 802351, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 2893939, update_time: "2026-11-05 11:33:44" },
  ],
});

describe("domain tie-break (the SkaleGen shape, event 375)", () => {
  it("MATCH-TB-001: 2 open deals on the domain -> the one whose person replied last; candidates kept", async () => {
    world = skalegenWorld();
    await reply("contact@skalegen.example", "2026-11-05T11:33:37.830Z");
    const id = await recordBooking(h, SKALEGEN);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1, no_deal: 0 });
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 800582, match_method: "domain_tiebreak",
      candidate_deal_ids: "[800582,802351]", warnings: '["tiebreak_reply"]', activity_result: "created",
    });
    expect(puts(world, /^\/deals\/\d+$/).map((c) => c.path)).toEqual(["/deals/800582"]);
  }, SLOW);

  it("MATCH-TB-002: no reply on either -> the most recently updated deal", async () => {
    world = skalegenWorld();
    const id = await recordBooking(h, SKALEGEN);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 802351, match_method: "domain_tiebreak", warnings: '["tiebreak_recent"]',
    });
  }, SLOW);

  it("MATCH-TB-003: tieBreak is reply, then update_time, then highest id", () => {
    const c = (id: number, t: string | null, emails: string[] = []) => ({ id, update_time: t, emails });
    expect(tieBreak([c(1, "2026-01-02", ["a@x.io"]), c(2, "2026-01-03", ["b@x.io"])], new Map([["a@x.io", "2026-01-01"]])))
      .toEqual({ id: 1, how: "reply" });
    expect(tieBreak([c(1, "2026-01-02"), c(2, "2026-01-03")], new Map())).toEqual({ id: 2, how: "recent" });
    expect(tieBreak([c(5, null), c(9, null)], new Map())).toEqual({ id: 9, how: "recent" });
    const both = new Map([["a@x.io", "2026-01-01"], ["b@x.io", "2026-01-01"]]);
    expect(tieBreak([c(1, "2026-01-05", ["a@x.io"]), c(2, "2026-01-03", ["b@x.io"])], both)).toEqual({ id: 1, how: "recent" });
  });
});

describe("Cold Calling pipeline", () => {
  it("MATCH-CALL-001: an open deal already in pipeline 72 (Demo Booked) is matched; its stage is not moved", async () => {
    world = stubBookingWorld(danaWorld({ pipeline_id: 72, stage_id: 500 }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 802246, match_method: "email", stage_result: "skipped_later_stage", owner_result: "set",
    });
    expect(puts(world, /^\/deals\//).map((c) => c.raw)).toEqual(['{"user_id":10000156}']);
  }, SLOW);
});

const GMAIL = "sam.ortega@gmail.com";

describe("fallbacks after email + domain", () => {
  it("MATCH-FB-001: website -> the organization whose Website field is that host", async () => {
    world = stubBookingWorld({
      orgs: [{ id: 70, name: "Ortega Plumbing", website: "https://www.ortegaplumbing.example/" }, { id: 71, name: "Other", website: "https://notortegaplumbing.example" }],
      deals: [
        { id: 900001, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: null, org_id: 70 },
        { id: 900002, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: null, org_id: 71 },
      ],
    });
    const id = await recordBooking(h, lead(GMAIL, "Sam", { website: "ortegaplumbing.example" }));
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", deal_id: 900001, match_method: "website" });
  }, SLOW);

  it("MATCH-FB-002: phone -> the person whose stored phone has the same digits", async () => {
    world = stubBookingWorld({
      persons: [{ id: 41, emails: ["sam@elsewhere.example"], phones: ["(604) 555-0148"] }],
      deals: [{ id: 900003, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 41 }],
    });
    const id = await recordBooking(h, lead(GMAIL, "Sam", { phone: "+1 604-555-0148" }));
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", deal_id: 900003, match_method: "phone" });
    const s = world.calls.find((c) => c.query.fields === "phone");
    expect(s?.query.term).toBe("6045550148");
  }, SLOW);

  it("MATCH-FB-003: full name -> one person, one open deal", async () => {
    world = stubBookingWorld({
      persons: [{ id: 42, emails: ["s.ortega@elsewhere.example"], name: "Sam Ortega" }],
      deals: [{ id: 900004, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 42 }],
    });
    const id = await recordBooking(h, lead(GMAIL, "Sam Ortega"));
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", deal_id: 900004, match_method: "name" });
  }, SLOW);

  it("MATCH-FB-004: a name with 2 open deals does not count (no tie-break): no_deal, candidates on the card", async () => {
    world = stubBookingWorld({
      persons: [{ id: 42, emails: ["s.ortega@elsewhere.example"], name: "Sam Ortega" }],
      deals: [
        { id: 900004, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 42 },
        { id: 900005, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 42 },
      ],
    });
    const id = await recordBooking(h, lead(GMAIL, "Sam Ortega"));
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ no_deal: 1 });
    expect(world.writes()).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "no_deal", match_method: "none", candidate_deal_ids: "[900004,900005]", warnings: '["ambiguous_name"]',
    });
  }, SLOW);

  it("MATCH-FB-005: a lone first name or two people are never name-searched", async () => {
    world = stubBookingWorld({ persons: [{ id: 42, emails: ["x@elsewhere.example"], name: "Sam" }], deals: [] });
    await recordBooking(h, { ev: "A", ...lead(GMAIL, "Sam") });
    await recordBooking(h, { ev: "B", ...lead(GMAIL, "Sam Ortega and Ana Lee") });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ no_deal: 2 });
    expect(world.calls.filter((c) => c.query.fields === "name")).toHaveLength(0);
    expect(fullName("Dr Okori Vudefebo")).toBe("Dr Okori Vudefebo");
    expect(fullName("DaJon/ZobCity Comics")).toBeNull();
  }, SLOW);
});

describe("company name and free-mail", () => {
  it("MATCH-FB-006: company name from the email domain -> the one org of that name, one open deal", async () => {
    world = stubBookingWorld({
      orgs: [{ id: 80, name: "Ortega Plumbing Inc." }, { id: 81, name: "Ortega Plumbing Supplies" }],
      deals: [{ id: 900006, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: null, org_id: 80 }],
    });
    const id = await recordBooking(h, lead("sam@ortega-plumbing.example", "Sam"));
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", deal_id: 900006, match_method: "company" });
    expect(world.calls.find((c) => c.path === "/organizations/search" && c.query.fields === "name")?.query.term)
      .toBe("ortega plumbing");
    expect(sameCompany("Harbor Bakery Co.", "harborbakery")).toBe(true);
    expect(sameCompany("Harbor Bakery Supplies", "harborbakery")).toBe(false);
    expect(companyLabel("los.example.jo")).toBeNull();
  }, SLOW);

  it("MATCH-FB-007: freemail email + freemail website -> no domain, website or company search", async () => {
    world = stubBookingWorld({
      persons: [{ id: 1, emails: ["someone@gmail.com"] }],
      orgs: [{ id: 90, name: "Gmail", website: "https://gmail.com" }],
      deals: [
        { id: 900007, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 1 },
        { id: 900008, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: null, org_id: 90 },
      ],
    });
    const id = await recordBooking(h, lead(GMAIL, "Sam", { website: "https://www.gmail.com" }));
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ no_deal: 1 });
    expect(world.calls.filter((c) => c.query.exact_match === "false" && c.query.fields === "email")).toHaveLength(0);
    expect(world.calls.filter((c) => c.path.startsWith("/organizations"))).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", match_method: "none" });
  }, SLOW);
});

const seqAct = (id: number, subject: string, done = false): WorldActivity => ({
  id, deal_id: 802246, type: "task", subject, due_date: "2026-11-06", due_time: "10:00", user_id: 1, done,
});
const SEQ = () => [
  seqAct(7001, "Follow up #2 - AC-SEQ: link sent, no booking yet"),
  seqAct(7002, "Call to Book - AC-SEQ 1/3: link sent, no booking"),
  seqAct(7003, "Follow up #1 - AC-SEQ: link sent, no booking yet", true),
  seqAct(7004, "Call the lead back"),
];

describe("AC-SEQ close-out on a created booking", () => {
  it("SEQ-001: open AC-SEQ activities are marked done (PUT done=1), never deleted; others untouched", async () => {
    world = stubBookingWorld(danaWorld({}, { activities: SEQ() }));
    const id = await recordBooking(h);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(puts(world, /^\/activities\/700\d$/).map((c) => [c.path, c.raw])).toEqual([
      ["/activities/7001", '{"done":1}'], ["/activities/7002", '{"done":1}'],
    ]);
    expect(world.writes().filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(world.activities.find((a) => a.id === 7004)?.done).toBe(false);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", seq_result: "closed:2", warnings: null });
  }, SLOW);

  it("SEQ-002: no open AC-SEQ -> seq_result none", async () => {
    world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", seq_result: "none" });
  }, SLOW);

  it("SEQ-003: a 429 re-queues the booking; the retry closes the rest without repeating the deal or demo writes", async () => {
    world = stubBookingWorld(danaWorld({}, {
      activities: SEQ(), faults: [{ host: "pipedrive", method: "PUT", path: /^\/activities\/7002$/, status: 429 }],
    }));
    const id = await recordBooking(h);
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 1, seq_result: null, activity_result: "created" });
    await runBookingDrain(h.env, new Date(now.getTime() + 2 * 60_000));
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", seq_result: "closed:1" });
    expect(world.activities.filter((a) => /AC-SEQ/.test(a.subject) && !a.done)).toHaveLength(0);
    expect(world.writes().filter((c) => c.method === "POST" && c.path === "/activities")).toHaveLength(1);
    expect(puts(world, /^\/deals\//)).toHaveLength(1);
  }, SLOW);

  it("SEQ-004: a non-retryable failure -> partial, warning ac_seq_partial, booking still done", async () => {
    world = stubBookingWorld(danaWorld({}, {
      activities: SEQ(), faults: [{ host: "pipedrive", method: "PUT", path: /^\/activities\/7002$/, status: 400 }],
    }));
    const id = await recordBooking(h);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", seq_result: "partial:1/2", warnings: '["ac_seq_partial"]',
    });
  }, SLOW);
});

describe("cancel never touches AC-SEQ", () => {
  it("SEQ-005: a cancel closes the VIP DEMO only; open AC-SEQ stays open", async () => {
    world = stubBookingWorld(danaWorld());
    const booked = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect((await bookingRow(h, booked)).seq_result).toBe("none");
    // The sequence appears after the booking (e.g. a later link send).
    world.activities.push(seqAct(7101, "Follow up #3 - AC-SEQ: link sent, no booking yet"));
    const canceled = await recordBooking(h, {}, "canceled");
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, canceled)).toMatchObject({ status: "done", activity_result: "marked_done", seq_result: null });
    expect(world.activities.find((a) => a.id === 7101)?.done).toBe(false);
    expect(puts(world, /^\/activities\/7101$/)).toHaveLength(0);
  }, SLOW);
});

const ADMIN = { id: 1, email: "pedro@westpeak.example", role: "admin" } as unknown as SdrUser;
const FUTURE = { scheduled_event: { start_time: "2099-01-05T17:00:00.000000Z", end_time: "2099-01-05T17:30:00.000000Z" } };

describe("admin re-match of a no_deal booking", () => {
  it("REMATCH-001: a future no_deal row is re-armed, re-matched, and Card A goes to the route channel", async () => {
    world = stubBookingWorld({ persons: [], deals: [] });
    const id = await recordBooking(h, { ...lead("sam@ortega-plumbing.example", "Sam"), ...FUTURE });
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", slack_channel: "C0EXAMPL014" });

    world.orgs.push({ id: 80, name: "Ortega Plumbing" });
    world.deals.set(900006, { id: 900006, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: null, org_id: 80, status: "open" });
    const res = await handleBookingRetry(h.env, ADMIN, id, new Date());
    expect(await res.json()).toMatchObject({ ok: true, rematch: true });
    await runBookingDrain(h.env, afterSettle(120));
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 900006, match_method: "company", activity_result: "created",
      slack_channel: "C0EXAMPL013", seq_result: "none",
    });
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL014", "C0EXAMPL013"]);
  }, SLOW);

  it("REMATCH-002: still nothing -> no_deal again, Card B not re-posted; a past demo is refused", async () => {
    world = stubBookingWorld({ persons: [], deals: [] });
    const id = await recordBooking(h, { ...lead(GMAIL, "Sam"), ...FUTURE });
    const past = await recordBooking(h, { ev: "PAST", ...lead(GMAIL, "Sam") });
    await runBookingDrain(h.env, afterSettle());
    expect((await (await handleBookingRetry(h.env, ADMIN, id, new Date())).json())).toMatchObject({ ok: true });
    await runBookingDrain(h.env, afterSettle(120));
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", match_method: "none" });
    expect(world.posted).toHaveLength(2);
    const r = await handleBookingRetry(h.env, ADMIN, past, new Date("2099-06-01T00:00:00Z"));
    expect(r.status).toBe(409);
  }, SLOW);
});
