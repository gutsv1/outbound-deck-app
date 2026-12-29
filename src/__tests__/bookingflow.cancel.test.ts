// The booking drain, cancel and reschedule path: invitee.canceled
// closes the VIP DEMO, notes the deal and posts Card C where the booking card
// went; the created half of a reschedule matches through old_invitee.
// IDs: spec §12 FLOW-U-029..032, test-plan-cancel-reschedule CANC-*.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";
import {
  AE,
  afterSettle,
  bookingRow,
  calendlyEnvelope,
  calendlyRequest,
  danaWorld,
  recordBooking,
  stubBookingWorld,
  withBookingEnv,
  type EnvelopeOverrides,
  type World,
} from "./helpers/bookingstub";
import { runBookingDrain } from "../bookingflow";

const SLOW = 30_000;
let h: Harness;
let world: World;

beforeEach(async () => {
  h = await createHarness(true, true);
  withBookingEnv(h);
});

afterEach(async () => {
  expect(world?.violations ?? []).toEqual([]);
  vi.unstubAllGlobals();
  await h.dispose();
});

const plus = (d: Date, min: number) => new Date(d.getTime() + min * 60000);
const puts = (re: RegExp) => world.writes().filter((c) => c.method === "PUT" && re.test(c.path));
const notes = () => world.writes().filter((c) => c.method === "POST" && c.path === "/notes");
const actPosts = () => world.writes().filter((c) => c.method === "POST" && c.path === "/activities");
const openDemos = () => world.activities.filter((a) => a.type === "vip_demo" && !a.done);
const rearm = (id: number) => h.env.DB.prepare(
  "UPDATE sdr_booking_events SET status = 'pending', attempts = 0, next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
).bind(id).run();

/** Records a booking and drains it; returns its row id. */
async function booked(o: EnvelopeOverrides = {}): Promise<number> {
  const id = await recordBooking(h, o);
  await runBookingDrain(h.env, afterSettle());
  return id;
}
const cancel = (o: EnvelopeOverrides = {}) => recordBooking(h, o, "canceled");

const OLD_INVITEE = "https://api.calendly.com/scheduled_events/EV123/invitees/INV456";
/** The created half of a reschedule of the default booking. */
const rebook = (o: EnvelopeOverrides = {}): EnvelopeOverrides => ({
  ev: "EV999", inv: "INV998",
  payload: { old_invitee: OLD_INVITEE },
  scheduled_event: { start_time: "2026-11-06T18:00:00.000000Z", end_time: "2026-11-06T18:30:00.000000Z" },
  ...o,
});
const RESCHEDULED: EnvelopeOverrides = {
  payload: { rescheduled: true, new_invitee: "https://api.calendly.com/scheduled_events/EV999/invitees/INV998" },
};

const CARD_C = [
  "Demo cancelled",
  "OUTBOUND",
  "Deal: <https://example-co.pipedrive.com/deal/802246>",
  "Lead: Dana Whitfield",
  "Email: <mailto:dana@harborbakeryco.example|dana@harborbakeryco.example>",
  "Demo was: Thu Nov 5, 9:00 AM PT",
  "Cancelled by: Dana Whitfield (invitee) — \"Need to move it\"",
  "AE: <@U0EXAMPL001>",
].join("\n");

describe("cancel after a processed booking", () => {
  it("CANC-U-001/002/005, CANC-E2E-SMOKE-001 (FLOW-U-029): VIP DEMO done, one note, Card C, no stage/owner/create; redelivery is a no-op", async () => {
    world = stubBookingWorld(danaWorld());
    const created = await booked();
    const before = world.writes().length;
    const id = await cancel();
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 1, done: 1 });
    const w = world.writes().slice(before);
    expect(w.map((c) => `${c.method} ${c.path} ${c.raw}`)).toEqual([
      "PUT /activities/3460012 {\"done\":1}",
      expect.stringMatching(/^POST \/notes \{"deal_id":802246,"content":"<p>Demo cancelled by Dana Whitfield \(invitee\)/),
    ]);
    expect(String(w[1].body?.content)).toContain("(was Thu Nov 5, 9:00 AM PT).<br>Outbound Deck booking event #" + id);
    expect(world.activities[0].done).toBe(true);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL013", "C0EXAMPL013"]);
    expect(world.posted[1].text).toBe(CARD_C);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 802246, match_method: "created_row", activity_id: 3460012,
      activity_result: "marked_done", stage_result: null, owner_result: null, slack_channel: "C0EXAMPL013",
      slack_result: "posted", last_error: null, attempts: 0,
    });
    expect(typeof (await bookingRow(h, id)).note_id).toBe("number");
    expect((await bookingRow(h, created)).status).toBe("done");

    const again = await h.fetch(calendlyRequest(calendlyEnvelope("canceled")));
    expect(await again.json()).toMatchObject({ recorded: false, duplicate: true, id });
    const calls = world.calls.length;
    expect(await runBookingDrain(h.env, afterSettle(120))).toMatchObject({ claimed: 0 });
    expect(world.calls).toHaveLength(calls);
  }, SLOW);

  it("CANC-U-004: Card C goes to the channel the booking card used, not the route default", async () => {
    world = stubBookingWorld(danaWorld());
    const created = await booked();
    await h.env.DB.prepare("UPDATE sdr_booking_events SET slack_channel = 'C0EXAMPL015' WHERE id = ?").bind(created).run();
    await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL013", "C0EXAMPL015"]);
  }, SLOW);

  it("deal moved past Qualified: the cancel notes it and closes the VIP DEMO, the stage never moves", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.deals.get(802246)!.stage_id = 79;
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(puts(/^\/deals\//)).toHaveLength(1);
    expect(world.deals.get(802246)!.stage_id).toBe(79);
    expect(notes()).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_result: "marked_done" });
  }, SLOW);
});

describe("cancel that arrives early or without its booking", () => {
  it("CANC-U-006: an agent-booked demo -> the agent's upgraded meeting is the one closed", async () => {
    world = stubBookingWorld(danaWorld({}, { activities: [{
      id: 7701, deal_id: 802246, type: "meeting", subject: "Demo booked (Calendly): Dana Whitfield",
      due_date: "2026-11-05", due_time: "17:00", user_id: AE.MARK, done: false,
    }] }));
    await h.env.DB.prepare(
      "INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, host_email, pipedrive_activity_id, created_at) " +
        "VALUES (802246, 'adam', 'demos-example', 'https://api.calendly.com/event_types/ET789', 'https://api.calendly.com/scheduled_events/EV123', '2026-11-05T17:00:00Z', 'mark.ratner@westpeak.example', 7701, ?)",
    ).bind(new Date().toISOString()).run();
    await booked();
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(puts(/^\/activities\/7701$/).map((c) => c.raw).at(-1)).toBe("{\"done\":1}");
    expect(world.activities).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_id: 7701, activity_result: "marked_done", source: "agent" });
  }, SLOW);

  it("CANC-U-007, CANC-E2E-004: a no-deal booking's cancel -> no_deal, zero Pipedrive writes, Card C to the no-deal channel", async () => {
    world = stubBookingWorld({});
    await booked();
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(world.writes()).toHaveLength(0);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL014", "C0EXAMPL014"]);
    expect(world.posted[1].text).toContain("Deal: none found in ");
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", deal_id: null, match_method: "none", note_id: null });
  }, SLOW);

  it("CANC-U-008/009/010, CANC-INT-003 (FLOW-U-030): waits while its booking is pending or retrying, then completes", async () => {
    world = stubBookingWorld(danaWorld({}, { faults: [{ host: "pipedrive", path: /^\/persons\/search$/, status: 429 }] }));
    const created = await recordBooking(h);
    const id = await cancel();
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ claimed: 2, retried: 2 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 1, last_error: "awaiting_created", match_method: null });
    expect(puts(/^\/activities\//)).toHaveLength(0);
    expect(await runBookingDrain(h.env, plus(now, 2))).toMatchObject({ done: 2 });
    expect((await bookingRow(h, created)).status).toBe("done");
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_result: "marked_done", last_error: null });
    expect(openDemos()).toHaveLength(0);
    expect(world.posted.map((p) => p.text.split("\n")[0])).toEqual(["New calendly event was created", "Demo cancelled"]);
  }, SLOW);
});

describe("cancel with a stuck, failed, missing or ignored booking", () => {
  it("CANC-U-011, CANC-E2E-009: a booking that never finishes -> failed after the ladder; Retry once it is done", async () => {
    world = stubBookingWorld(danaWorld());
    const created = await recordBooking(h);
    await h.env.DB.prepare("UPDATE sdr_booking_events SET next_attempt_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").bind(created).run();
    const id = await cancel();
    let now = afterSettle();
    for (let i = 0; i < 5; i++) {
      expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
      now = new Date(String((await bookingRow(h, id)).next_attempt_at));
    }
    expect(await runBookingDrain(h.env, now)).toMatchObject({ failed: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "failed", attempts: 6, last_error: "awaiting_created" });
    expect(world.writes()).toHaveLength(0);

    await rearm(created);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    await rearm(id);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_id: 3460012, activity_result: "marked_done" });
    expect(openDemos()).toHaveLength(0);
  }, SLOW);

  it("CANC-U-012: the booking failed before its VIP DEMO -> its deal; an open vip_demo at that start is closed", async () => {
    world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "POST", path: /^\/activities$/, status: 400 }],
    }));
    const created = await booked();
    expect((await bookingRow(h, created)).status).toBe("failed");
    world.activities.push({ id: 990, deal_id: 802246, type: "vip_demo", subject: "VIP DEMO", due_date: "2026-11-05", due_time: "17:00", user_id: AE.MARK, done: false });
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(puts(/^\/activities\//).map((c) => c.path)).toEqual(["/activities/990"]);
    expect(notes()).toHaveLength(1);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL013"]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", match_method: "created_row", activity_id: 990, activity_result: "marked_done" });
  }, SLOW);

  it("CANC-U-013/014, CANC-E2E-010 (FLOW-U-031): no booking row -> email match, only the open vip_demo at that start closes", async () => {
    const at = { due_date: "2026-11-05", due_time: "17:00", user_id: AE.MARK, deal_id: 802246, subject: "VIP DEMO" };
    world = stubBookingWorld(danaWorld({ stage_id: 54 }, { activities: [
      { id: 901, type: "vip_demo", done: true, ...at },
      { id: 902, type: "vip_demo", done: false, ...at, due_date: "2026-11-06" },
      { id: 903, type: "meeting", done: false, ...at },
      { id: 904, type: "vip_demo", done: false, ...at, deal_id: 777 },
      { id: 900, type: "vip_demo", done: false, ...at },
    ] }));
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(puts(/./).map((c) => c.path)).toEqual(["/activities/900"]);
    expect(actPosts()).toHaveLength(0);
    expect(notes()).toHaveLength(1);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL013"]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", match_method: "email", deal_id: 802246, activity_id: 900 });
  }, SLOW);
});

describe("cancel with no deal or no route", () => {
  it("CANC-U-015: no booking row and no deal -> no_deal card, nothing written", async () => {
    world = stubBookingWorld({});
    const id = await cancel();
    await runBookingDrain(h.env, afterSettle());
    expect(world.writes()).toHaveLength(0);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL014"]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "no_deal", match_method: "none" });
  }, SLOW);

  it("CANC-U-016, CANC-E2E-005: an ignored booking's cancel is ignored with no call at all", async () => {
    world = stubBookingWorld(danaWorld());
    const personal = { scheduled_event: { event_type: "https://api.calendly.com/event_types/ET-PERS" } };
    const created = await booked(personal);
    expect((await bookingRow(h, created)).status).toBe("ignored");
    const calls = world.calls.length;
    const id = await cancel(personal);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ ignored: 1 });
    expect(world.calls).toHaveLength(calls);
    expect(world.posted).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "ignored", route_key: null, team_slug: "mark-ratner", payload_json: null, deal_id: null,
    });
  }, SLOW);
});

describe("reschedule (cancel + create)", () => {
  it("CANC-U-017/018, CANC-INT-002, CANC-E2E-002 (FLOW-U-032): old VIP DEMO closed, new one on the same deal, no person search, cards in order", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    const calls = world.calls.length;
    const c = await cancel(RESCHEDULED);
    const n = await recordBooking(h, rebook());
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 2, done: 2 });
    expect(world.calls.slice(calls).filter((x) => x.path.startsWith("/persons"))).toHaveLength(0);
    expect(String(notes()[0].body?.content)).toContain("Demo rescheduled by the lead (was Thu Nov 5, 9:00 AM PT).");
    expect(world.posted.map((p) => p.text.split("\n")[0])).toEqual([
      "New calendly event was created", "Demo rescheduled — new booking card follows", "New calendly event was created",
    ]);
    expect(world.posted[1].text).not.toContain("Cancelled by");
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL013", "C0EXAMPL013", "C0EXAMPL013"]);
    expect(await bookingRow(h, c)).toMatchObject({ status: "done", rescheduled: 1, activity_result: "marked_done" });
    expect(await bookingRow(h, n)).toMatchObject({
      status: "done", match_method: "reschedule", deal_id: 802246, stage_result: "already", owner_result: "already",
      activity_result: "created",
    });
    expect(openDemos().map((a) => `${a.due_date} ${a.due_time}`)).toEqual(["2026-11-06 18:00"]);
  }, SLOW);

  it("CANC-U-019: the round robin gives the new demo to another AE -> owner and VIP DEMO follow", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    await cancel(RESCHEDULED);
    const n = await recordBooking(h, rebook({
      scheduled_event: { start_time: "2026-11-06T18:00:00.000000Z", event_memberships: [{ user_email: "cameron.nash@westpeak.example" }] },
    }));
    await runBookingDrain(h.env, afterSettle());
    expect(puts(/^\/deals\//).map((c) => c.raw).at(-1)).toBe(`{"user_id":${AE.CAMERON}}`);
    expect(openDemos().map((a) => a.user_id)).toEqual([AE.CAMERON]);
    expect(await bookingRow(h, n)).toMatchObject({ match_method: "reschedule", owner_result: "set" });
  }, SLOW);
});

describe("reschedule fallbacks", () => {
  it("CANC-U-020: the old booking was never seen (pre-deploy) -> normal email match", async () => {
    world = stubBookingWorld(danaWorld());
    const n = await recordBooking(h, rebook());
    await runBookingDrain(h.env, afterSettle());
    expect(world.calls.filter((c) => c.path === "/persons/search")).toHaveLength(1);
    expect(await bookingRow(h, n)).toMatchObject({ status: "done", match_method: "email", deal_id: 802246 });
  }, SLOW);

  it("CANC-U-021: the old booking had no deal -> searches again and finds the deal added since", async () => {
    world = stubBookingWorld({ deals: danaWorld().deals });
    await booked();
    world.persons.push(...danaWorld().persons!);
    const c = await cancel(RESCHEDULED);
    const n = await recordBooking(h, rebook());
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, c)).toMatchObject({ status: "no_deal", match_method: "none" });
    expect(await bookingRow(h, n)).toMatchObject({ status: "done", match_method: "email", deal_id: 802246 });
    expect(notes()).toHaveLength(0);
  }, SLOW);

  it("CANC-INT-005: rescheduled before the original was processed -> exactly one open VIP DEMO, at the new time", async () => {
    world = stubBookingWorld(danaWorld());
    await recordBooking(h);
    await cancel(RESCHEDULED);
    await recordBooking(h, rebook());
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 3, done: 3 });
    expect(openDemos().map((a) => a.due_date)).toEqual(["2026-11-06"]);
    expect(world.activities.filter((a) => a.done).map((a) => a.due_date)).toEqual(["2026-11-05"]);
  }, SLOW);
});

describe("repeated cancels, retries and failures", () => {
  it("CANC-U-022, CANC-E2E-008: Slack 500 after the Pipedrive steps -> the retry only re-posts the card", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.slack.C0EXAMPL013 = 500;
    const id = await cancel();
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", activity_result: "marked_done", slack_result: "failed_500" });
    const writes = world.writes().length;
    world.slack.C0EXAMPL013 = 200;
    expect(await runBookingDrain(h.env, plus(now, 2))).toMatchObject({ done: 1 });
    expect(world.writes()).toHaveLength(writes);
    expect(notes()).toHaveLength(1);
    expect(world.posted.map((p) => p.text.split("\n")[0])).toEqual(["New calendly event was created", "Demo cancelled"]);
  }, SLOW);

  it("CANC-U-023/024, CANC-E2E-006: 429 closing the VIP DEMO, then 429 on the note -> each step done once, no token leaked", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.faults.push(
      { host: "pipedrive", method: "PUT", path: /^\/activities\//, status: 429, body: `limit api_token=${PIPEDRIVE_TOKEN}` },
      { host: "pipedrive", method: "POST", path: /^\/notes$/, status: 429 },
    );
    const id = await cancel();
    const now = afterSettle();
    await runBookingDrain(h.env, now);
    const first = await bookingRow(h, id);
    expect(first).toMatchObject({ status: "pending", attempts: 1, activity_result: null });
    expect(String(first.last_error)).toMatch(/^pipedrive_429/);
    expect(String(first.last_error)).not.toContain(PIPEDRIVE_TOKEN);
    await runBookingDrain(h.env, plus(now, 2));
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 2, activity_result: "marked_done", note_id: null });
    expect(await runBookingDrain(h.env, plus(now, 10))).toMatchObject({ done: 1 });
    expect(puts(/^\/activities\//).filter((c) => c.raw === "{\"done\":1}")).toHaveLength(2);
    expect(notes()).toHaveLength(2);
    expect(world.posted).toHaveLength(2);
  }, SLOW);

  it("CANC-U-025: the AE already deleted the VIP DEMO -> not_found, nothing created, note and card still go", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.activities.length = 0;
    const id = await cancel();
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(actPosts()).toHaveLength(1);
    expect(notes()).toHaveLength(1);
    expect(world.posted).toHaveLength(2);
    expect(await bookingRow(h, id)).toMatchObject({ activity_id: 3460012, activity_result: "not_found" });
  }, SLOW);

  it("CANC-U-026, CANC-E2E-007: a 400 on the note fails at once, keeps the closed VIP DEMO; Retry adds only the note", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.faults.push({ host: "pipedrive", method: "POST", path: /^\/notes$/, status: 400 });
    const id = await cancel();
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ failed: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "failed", attempts: 1, activity_result: "marked_done", note_id: null });
    expect(world.posted).toHaveLength(1);
    await rearm(id);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(puts(/^\/activities\//).filter((c) => c.raw === "{\"done\":1}")).toHaveLength(1);
    expect(world.posted).toHaveLength(2);
  }, SLOW);
});

describe("Slack outcomes, claims and isolation", () => {
  it("CANC-U-027, CANC-E2E-011: a missing Slack secret skips only Card C", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    delete (h.env as unknown as Record<string, unknown>).SLACK_WEBHOOK_BOOKINGS_OUTBOUND;
    const id = await cancel();
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(notes()).toHaveLength(1);
    expect(world.posted).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", slack_result: "unconfigured", slack_posted_at: null, warnings: "[\"slack_unconfigured\"]",
    });
  }, SLOW);

  it("CANC-U-028: a dead webhook on Card C is recorded once and never retried", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    world.slack.C0EXAMPL013 = 404;
    const id = await cancel();
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ slack_result: "failed_404", warnings: "[\"slack_dead_webhook\"]" });
    const slack = world.slackCalls().length;
    await runBookingDrain(h.env, afterSettle(600));
    expect(world.slackCalls()).toHaveLength(slack);
  }, SLOW);

  it("CANC-U-029/030: two overlapping drains process a cancel once; a finished cancel is never claimed again", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    await cancel();
    const now = afterSettle();
    const [a, b] = await Promise.all([runBookingDrain(h.env, now), runBookingDrain(h.env, now)]);
    expect(a.done + b.done).toBe(1);
    expect(notes()).toHaveLength(1);
    expect(world.posted).toHaveLength(2);
    expect(await runBookingDrain(h.env, plus(now, 60))).toMatchObject({ claimed: 0 });
  }, SLOW);

  it("CANC-U-031: no Pipedrive token -> the cancel waits, no attempt burned", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    const id = await cancel();
    const token = h.env.PIPEDRIVE_API_TOKEN;
    delete (h.env as { PIPEDRIVE_API_TOKEN?: string }).PIPEDRIVE_API_TOKEN;
    const calls = world.calls.length;
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ skipped: true, claimed: 0 });
    expect(world.calls).toHaveLength(calls);
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 0 });
    h.env.PIPEDRIVE_API_TOKEN = token;
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
  }, SLOW);

  it("CANC-U-032: a lead with two bookings cancels one -> only that VIP DEMO closes", async () => {
    world = stubBookingWorld(danaWorld());
    await booked();
    const later = { ev: "EVB", inv: "INVB", scheduled_event: { start_time: "2026-11-12T18:00:00.000000Z", end_time: "2026-11-12T18:30:00.000000Z" } };
    await booked(later);
    expect(openDemos()).toHaveLength(2);
    const id = await cancel(later);
    await runBookingDrain(h.env, afterSettle());
    expect(openDemos().map((a) => a.due_date)).toEqual(["2026-11-05"]);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_id: 3460013 });
  }, SLOW);
});
