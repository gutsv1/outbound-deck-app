// The booking drain, created path: routing, matching, AE,
// stage/owner, VIP DEMO, card. Miniflare D1 + the real webhook route to
// record; runBookingDrain(env, now) with an injected clock; stubBookingWorld
// for Calendly/Pipedrive/Slack. IDs: spec §12 FLOW-U-*, test plan PROC-*.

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
  type World,
} from "./helpers/bookingstub";
import { runBookingDrain } from "../bookingflow";
import { bookedCard, noDealCard } from "../bookingcards";
import { CALENDLY_BOOKING_ROUTES } from "../types";

const SLOW = 30_000;
let h: Harness;

beforeEach(async () => {
  h = await createHarness(true, true);
  withBookingEnv(h);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

const puts = (w: World, re: RegExp) => w.writes().filter((c) => c.method === "PUT" && re.test(c.path));
const posts = (w: World, path: string) => w.writes().filter((c) => c.method === "POST" && c.path === path);

describe("settle window", () => {
  it("PROC-SETTLE-001/002 (FLOW-U-001): 59 s after receipt nothing; at 60 s it is processed", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    const received = Date.parse(String((await bookingRow(h, id)).received_at));
    const early = await runBookingDrain(h.env, new Date(received + 59_000));
    expect(early.claimed).toBe(0);
    expect(world.calls).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 0 });
    const due = await runBookingDrain(h.env, new Date(received + 60_000));
    expect(due).toMatchObject({ claimed: 1, done: 1 });
  }, SLOW);
});

describe("golden path", () => {
  it("PROC-STAGE-001 / PROC-ACT-001 (FLOW-U-005/016): one PUT, one VIP DEMO, Card A, done", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 1, done: 1 });

    const put = puts(world, /^\/deals\/802246$/);
    expect(put.map((c) => c.raw)).toEqual(['{"stage_id":54,"user_id":10000156}']);
    const act = posts(world, "/activities");
    expect(act).toHaveLength(1);
    expect(Object.keys(act[0].body!)).toEqual(
      ["subject", "type", "due_date", "due_time", "duration", "user_id", "deal_id", "person_id", "note"]);
    expect(act[0].body).toMatchObject({
      subject: "VIP DEMO", type: "vip_demo", due_date: "2026-11-05", due_time: "17:00",
      duration: "00:30", user_id: AE.MARK, deal_id: 802246, person_id: 5001,
    });
    expect(act[0].body!.note).toContain(`Outbound Deck booking event #${id}`);

    const route = CALENDLY_BOOKING_ROUTES["demos-example"];
    expect(world.posted).toEqual([{
      channel: "C0EXAMPL013",
      text: bookedCard({
        route, deal_id: 802246,
        lead: { name: "Dana Whitfield", email: "dana@harborbakeryco.example", phone: "+1 604-555-0148", website: "harborbakeryco.example" },
        ae: { host_email: "mark.ratner@westpeak.example", roster: { email: "mark.ratner@westpeak.example", slack_user_id: "U0EXAMPL001" } },
      }),
    }]);
    expect(world.posted[0].text).toContain("AE: <@U0EXAMPL001>");
    expect(world.calendly()).toHaveLength(1);
    expect(world.violations).toEqual([]);
    expect(posts(world, "/persons")).toHaveLength(0);
    expect(posts(world, "/deals")).toHaveLength(0);

    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", attempts: 0, last_error: null, team_slug: "demos-example", route_key: "outbound",
      source: "self", deal_id: 802246, match_method: "email", ae_email: "mark.ratner@westpeak.example",
      ae_pipedrive_user_id: AE.MARK, ae_slack_user_id: "U0EXAMPL001", stage_result: "moved",
      owner_result: "set", activity_id: 3460012, activity_result: "created", slack_channel: "C0EXAMPL013",
      slack_result: "posted", warnings: null,
    });
    const row = await bookingRow(h, id);
    expect(row.slack_posted_at).not.toBeNull();
    expect(row.processed_at).not.toBeNull();
    expect(world.deals.get(802246)).toMatchObject({ stage_id: 54, owner_id: AE.MARK });
  }, SLOW);
});

const ET = (uuid: string) => ({ scheduled_event: { event_type: `https://api.calendly.com/event_types/${uuid}` } });

describe("routing", () => {
  it("PROC-E2E-020 (FLOW-U-002): a personal calendar is ignored: no payload kept, nothing called or posted", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h, ET("ET-PERS"));
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 1, ignored: 1 });
    expect(world.calls.map((c) => c.host)).toEqual(["calendly"]);
    expect(world.posted).toEqual([]);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "ignored", team_slug: "mark-ratner", route_key: null, payload_json: null, last_error: null,
    });
  }, SLOW);

  it("GAP-HOOK-2: a Calendly 404 on the event type is failed at once, never ignored", async () => {
    stubBookingWorld(danaWorld());
    const id = await recordBooking(h, ET("ET-GONE"));
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ failed: 1, ignored: 0 });
    const row = await bookingRow(h, id);
    expect(row).toMatchObject({ status: "failed", attempts: 1, route_key: null });
    expect(String(row.last_error)).toMatch(/^calendly_404/);
  }, SLOW);

  it("HOOK-ROUTE-009: a Calendly 503 or network error takes the ladder", async () => {
    stubBookingWorld(danaWorld({}, { faults: [{ host: "calendly", path: /event_types/, status: 503 }] }));
    const id = await recordBooking(h);
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
    expect(await bookingRow(h, id)).toMatchObject({
      status: "pending", attempts: 1, next_attempt_at: new Date(now.getTime() + 60_000).toISOString(),
    });
  }, SLOW);

  it("FLOW-U-003: two rows on one event type in a tick make one Calendly GET", async () => {
    const world = stubBookingWorld({ persons: [], deals: [] });
    await recordBooking(h, { ev: "EV1", ...ET("ET-PERS") });
    await recordBooking(h, { ev: "EV2", ...ET("ET-PERS") });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 2, ignored: 2 });
    expect(world.calendly()).toHaveLength(1);
  }, SLOW);

  it("FLOW-U-004: no CALENDLY_PAT -> pending, calendly_not_configured, attempt counted", async () => {
    const world = stubBookingWorld(danaWorld());
    withBookingEnv(h, { pat: null });
    const id = await recordBooking(h);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ retried: 1 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 1, last_error: "calendly_not_configured" });
    expect(world.calls).toHaveLength(0);
  }, SLOW);
});

const SAM = { payload: { email: "sam.ortega@gmail.com", name: "Sam Ortega", questions_and_answers: [] } };
const GRACE = {
  payload: {
    email: "grace@ekobod.ca", name: "Grace Lin",
    questions_and_answers: [{ question: "Website", answer: "ekobod.ca", position: 0 }],
  },
  scheduled_event: { event_memberships: [{ user_email: "ana.p@westpeak.example", user_name: "Ana P" }] },
};

describe("deal matching", () => {
  it("PROC-MATCH-002/003 (FLOW-U-006/007): the routed pipeline's most recently updated deal, with a warning", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 5001, emails: ["dana@harborbakeryco.example"] }],
      deals: [
        { id: 1, pipeline_id: 59, stage_id: 370, owner_id: AE.ADAM, person_id: 5001, update_time: "2026-10-30 12:00:00" },
        { id: 2, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001, update_time: "2026-10-01 09:00:00" },
        { id: 3, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001, update_time: "2026-10-20 09:00:00" },
      ],
    });
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 3, match_method: "email", warnings: '["multiple_open_deals"]',
    });
    expect(puts(world, /^\/deals\/\d+$/).map((c) => c.path)).toEqual(["/deals/3"]);
  }, SLOW);

  it("PROC-MATCH-004 / PROC-UX-D-004 (FLOW-U-008, FLOW-U-015): website domain match, unknown host keeps the owner", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 6002, emails: ["grace.office@ekobod.ca"] }],
      deals: [{ id: 801727, pipeline_id: 12, stage_id: 52, owner_id: AE.ADAM, person_id: 6002 }],
    });
    const id = await recordBooking(h, GRACE);
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/deals\//).map((c) => c.raw)).toEqual(['{"stage_id":54}']);
    expect(posts(world, "/activities")[0].body).toMatchObject({ user_id: 10000121, deal_id: 801727, person_id: 6002 });
    expect(world.posted[0].text).toContain("AE: unknown (ana.p@westpeak.example)");
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", match_method: "domain", stage_result: "moved", owner_result: "skipped_unknown_ae",
      ae_pipedrive_user_id: null, warnings: '["ae_unknown"]',
    });
  }, SLOW);

  it("PROC-MATCH-005/013: no website -> the business email domain; an email hit never searches domains", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 6002, emails: ["office@ekobod.ca"] }],
      deals: [{ id: 801727, pipeline_id: 12, stage_id: 52, owner_id: AE.ADAM, person_id: 6002 }],
    });
    const id = await recordBooking(h, { payload: { ...GRACE.payload, questions_and_answers: [] } });
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ deal_id: 801727, match_method: "domain" });
    const searches = world.calls.filter((c) => c.path === "/persons/search");
    expect(searches.map((c) => [c.query.term, c.query.exact_match])).toEqual([["grace@ekobod.ca", "true"], ["ekobod.ca", "false"]]);

    const w2 = stubBookingWorld(danaWorld());
    await recordBooking(h, { ev: "EV2" });
    await runBookingDrain(h.env, afterSettle());
    expect(w2.calls.filter((c) => c.query.exact_match === "false")).toHaveLength(0);
  }, SLOW);

  it("PROC-NODEAL-001 / PROC-MATCH-006 (FLOW-U-009/028): gmail, no website -> no domain search, Card B, zero writes", async () => {
    const world = stubBookingWorld({ persons: [], deals: [] });
    const id = await recordBooking(h, { ...SAM, ...ET("ET-PLQ"), scheduled_event: { ...ET("ET-PLQ").scheduled_event, event_memberships: [{ user_email: "cameron.nash@westpeak.example" }] } });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ no_deal: 1 });
    // The phone fallback is a fuzzy digits search; no DOMAIN search ever runs.
    expect(world.calls.filter((c) => c.query.exact_match === "false" && c.query.fields !== "phone")).toHaveLength(0);
    expect(world.writes()).toHaveLength(0);
    expect(world.posted).toEqual([{
      channel: "C0EXAMPL014",
      text: noDealCard({
        route: CALENDLY_BOOKING_ROUTES.pelicaniq,
        lead: { name: "Sam Ortega", email: "sam.ortega@gmail.com", phone: "+1 604-555-0148", website: null },
        ae: { host_email: "cameron.nash@westpeak.example", roster: { email: "cameron.nash@westpeak.example", slack_user_id: "U0EXAMPL003" } },
      }),
    }]);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "no_deal", deal_id: null, match_method: "none", route_key: "plq", slack_channel: "C0EXAMPL014",
      slack_result: "posted", ae_pipedrive_user_id: AE.CAMERON, stage_result: null, activity_id: null,
    });
  }, SLOW);

  it("PROC-MATCH-009/010/011 (FLOW-U-010, tie-break 2026-11-05): two deals on a domain -> tie-break (latest update, then id) with candidates; look-alikes and colleagues", async () => {
    const world = stubBookingWorld({
      persons: [
        { id: 1, emails: ["a@ekobod.ca"] }, { id: 2, emails: ["b@ekobod.ca"] }, { id: 3, emails: ["c@ekobod.ca"], deal_ids: [802012] },
        { id: 4, emails: ["x@notekobod.ca"] },
      ],
      deals: [
        { id: 802142, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 2 },
        { id: 802012, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 1 },
        { id: 999, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 4 },
      ],
    });
    const id = await recordBooking(h, GRACE);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1, no_deal: 0 });
    expect(world.calls.filter((c) => c.path === "/persons/4/deals")).toHaveLength(0);
    expect(puts(world, /^\/deals\/\d+$/).map((c) => c.path)).toEqual(["/deals/802142"]);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", deal_id: 802142, match_method: "domain_tiebreak", candidate_deal_ids: "[802012,802142]",
      warnings: '["tiebreak_recent","ae_unknown"]',
    });
  }, SLOW);

  it("PROC-MATCH-012: the only open deal is in another pipeline -> no-deal card, no wrong-pipeline write", async () => {
    const world = stubBookingWorld(danaWorld({ pipeline_id: 59, stage_id: 370 }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(world.writes()).toHaveLength(0);
    expect(world.posted[0].channel).toBe("C0EXAMPL014");
    expect((await bookingRow(h, id)).status).toBe("no_deal");
  }, SLOW);
});

describe("stage and owner (forward-only)", () => {
  const run = async (deal: Parameters<typeof danaWorld>[0], o: Parameters<typeof recordBooking>[1] = {}) => {
    const world = stubBookingWorld(danaWorld(deal));
    const id = await recordBooking(h, o);
    await runBookingDrain(h.env, afterSettle());
    return { world, row: await bookingRow(h, id), put: puts(world, /^\/deals\//).map((c) => c.raw) };
  };

  it("PROC-STAGE-002: Unqualified (52) also moves to Qualified", async () => {
    expect((await run({ stage_id: 52 })).put).toEqual(['{"stage_id":54,"user_id":10000156}']);
  }, SLOW);

  it("PROC-STAGE-005 / PROC-E2E-013 (FLOW-U-011): Demo Held keeps its stage; owner and VIP DEMO still apply", async () => {
    const r = await run({ stage_id: 79 });
    expect(r.put).toEqual(['{"user_id":10000156}']);
    expect(r.row).toMatchObject({ status: "done", stage_result: "skipped_later_stage", owner_result: "set", activity_result: "created" });
  }, SLOW);

  it("PROC-STAGE-007: already Qualified, other owner -> owner only", async () => {
    const r = await run({ stage_id: 54 });
    expect(r.put).toEqual(['{"user_id":10000156}']);
    expect(r.row).toMatchObject({ stage_result: "already", owner_result: "set" });
  }, SLOW);

  it("PROC-STAGE-008 (FLOW-U-012): Qualified and owned by the AE -> no PUT at all", async () => {
    const r = await run({ stage_id: 54, owner_id: AE.MARK });
    expect(r.put).toEqual([]);
    expect(r.row).toMatchObject({ status: "done", stage_result: "already", owner_result: "already" });
    expect(posts(r.world, "/activities")).toHaveLength(1);
  }, SLOW);

  it("PROC-OWNER-001: pre-booking deal already owned by the AE -> stage only", async () => {
    expect((await run({ owner_id: AE.MARK })).put).toEqual(['{"stage_id":54}']);
  }, SLOW);

  it("PROC-OWNER-002: unknown host on a later-stage deal -> no deal update", async () => {
    const r = await run({ stage_id: 79 }, { scheduled_event: { event_memberships: [{ user_email: "ana.p@westpeak.example" }] } });
    expect(r.put).toEqual([]);
    expect(r.row).toMatchObject({ stage_result: "skipped_later_stage", owner_result: "skipped_unknown_ae" });
  }, SLOW);

  it("PROC-STAGE-003/004/006 (FLOW-U-013): PLQ -> 372, Inlume -> 184, later stages never move back", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 1, emails: ["dana@harborbakeryco.example"] }],
      deals: [
        { id: 59001, pipeline_id: 59, stage_id: 371, owner_id: AE.ADAM, person_id: 1 },
        { id: 37001, pipeline_id: 37, stage_id: 182, owner_id: AE.ADAM, person_id: 1 },
      ],
    });
    await recordBooking(h, { ev: "P", ...ET("ET-PLQ") });
    await recordBooking(h, { ev: "I", ...ET("ET-INV") });
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/deals\//).map((c) => [c.path, c.body!.stage_id])).toEqual([["/deals/59001", 372], ["/deals/37001", 184]]);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL016", "C0EXAMPL015"]);

    world.deals.get(59001)!.stage_id = 373;
    await recordBooking(h, { ev: "P2", ...ET("ET-PLQ") });
    await runBookingDrain(h.env, afterSettle());
    expect(world.deals.get(59001)!.stage_id).toBe(373);
  }, SLOW);
});

describe("AE resolution", () => {
  it("PROC-AE-002 / PROC-E2E-003 (FLOW-U-014): jarvis@bryt.example -> Jarvis via the alias", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 1, emails: ["luis@nasigevo-okore.pt"] }],
      deals: [{ id: 802221, pipeline_id: 37, stage_id: 183, owner_id: AE.ADAM, person_id: 1 }],
    });
    const id = await recordBooking(h, {
      payload: { email: "luis@nasigevo-okore.pt" },
      scheduled_event: { ...ET("ET-INV").scheduled_event, event_memberships: [{ user_email: "Jarvis@Bryt.example" }] },
    });
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/deals\//)[0].raw).toBe('{"stage_id":184,"user_id":10000135}');
    expect(world.posted[0].text).toContain("AE: <@U0EXAMPL002>");
    expect(await bookingRow(h, id)).toMatchObject({ ae_email: "jarvis@westpeak.example", ae_slack_user_id: "U0EXAMPL002" });
  }, SLOW);

  it("PROC-AE-004/005/006/007: inactive -> unknown; no Slack id -> local part; no host -> unknown; alias INSERT live", async () => {
    const world = stubBookingWorld(danaWorld());
    await h.env.DB.prepare("UPDATE sdr_pipedrive_users SET active = 0 WHERE email = 'mark.ratner@westpeak.example'").run();
    await h.env.DB.prepare("UPDATE sdr_pipedrive_users SET slack_user_id = NULL WHERE email = 'devon.sawyer@westpeak.example'").run();
    await h.env.DB.prepare("INSERT INTO sdr_ae_email_aliases (alias_email, email) VALUES ('d@calendly-alias.io', 'devon.sawyer@westpeak.example')").run();
    const a = await recordBooking(h, { ev: "A" });
    const b = await recordBooking(h, { ev: "B", scheduled_event: { event_memberships: [] } });
    const c = await recordBooking(h, { ev: "C", scheduled_event: { event_memberships: [{ user_email: "d@calendly-alias.io" }] } });
    await runBookingDrain(h.env, afterSettle());
    expect((await bookingRow(h, a)).owner_result).toBe("skipped_unknown_ae");
    // b and c land on a's VIP DEMO (same deal, same start: GAP-PROC-3).
    expect(JSON.parse(String((await bookingRow(h, b)).warnings))).toEqual(["ae_unknown", "vip_demo_reused"]);
    expect(posts(world, "/activities")).toHaveLength(1);
    expect((await bookingRow(h, c)).ae_email).toBe("devon.sawyer@westpeak.example");
    expect(world.posted.map((p) => p.text.split("\n").pop())).toEqual(
      ["AE: unknown (mark.ratner@westpeak.example)", "AE: unknown", "AE: devon.sawyer"]);
  }, SLOW);
});

const EV_URI = "https://api.calendly.com/scheduled_events/EV123";

async function agentRow(activityId: number | null, dealId = 802246): Promise<void> {
  await h.env.DB.prepare(
    "INSERT INTO sdr_calendly_bookings (deal_id, agent, calendly_org, event_type_uri, event_uri, start_time, host_email, pipedrive_activity_id, created_at) " +
      "VALUES (?, 'adam', 'demos-example', 'https://api.calendly.com/event_types/ET789', ?, '2026-11-05T17:00:00Z', 'mark.ratner@westpeak.example', ?, ?)",
  ).bind(dealId, EV_URI, activityId, new Date().toISOString()).run();
}

const meeting = (id: number, o: Record<string, unknown> = {}) => ({
  id, deal_id: 802246, type: "meeting", subject: "Demo booked (Calendly): Dana Whitfield",
  due_date: "2026-11-05", due_time: "17:00", user_id: AE.MARK, done: false, ...o,
});
const UPGRADE = '{"type":"vip_demo","subject":"VIP DEMO","user_id":10000156,"due_date":"2026-11-05","due_time":"17:00","duration":"00:30"}';

describe("VIP DEMO activity", () => {
  it("PROC-AGENT-001/004 (FLOW-U-018): agent booking -> no lead search, meeting upgraded in place, deal moved", async () => {
    const world = stubBookingWorld(danaWorld({}, { activities: [meeting(7701)] }));
    await agentRow(7701);
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(world.calls.filter((c) => c.path.startsWith("/persons"))).toHaveLength(0);
    expect(puts(world, /^\/activities\/7701$/).map((c) => c.raw)).toEqual([UPGRADE]);
    expect(posts(world, "/activities")).toHaveLength(0);
    expect(puts(world, /^\/deals\//).map((c) => c.raw)).toEqual(['{"stage_id":54,"user_id":10000156}']);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", source: "agent", match_method: "booking_row", activity_id: 7701, activity_result: "upgraded",
    });
    expect(world.activities).toHaveLength(1);
  }, SLOW);

  it("PROC-AGENT-002/003 (FLOW-U-019/020): no recorded meeting, or a deleted one -> a new VIP DEMO", async () => {
    const world = stubBookingWorld(danaWorld());
    await agentRow(7701);
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/activities\//)).toHaveLength(1);
    expect(posts(world, "/activities")).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({
      activity_id: 3460012, activity_result: "created", warnings: '["agent_activity_missing"]',
    });

    await h.env.DB.prepare("UPDATE sdr_calendly_bookings SET pipedrive_activity_id = NULL, event_uri = ?").bind(EV_URI.replace("EV123", "EV9")).run();
    const w2 = stubBookingWorld(danaWorld());
    const id2 = await recordBooking(h, { ev: "EV9", scheduled_event: { start_time: "2026-11-09T17:00:00Z", end_time: "2026-11-09T17:30:00Z" } });
    await runBookingDrain(h.env, afterSettle());
    expect(puts(w2, /^\/activities\//)).toHaveLength(0);
    expect(posts(w2, "/activities")).toHaveLength(1);
    expect(await bookingRow(h, id2)).toMatchObject({ source: "agent", match_method: "booking_row", activity_result: "created" });
  }, SLOW);

  it("PROC-MATCH-014: the agent's deal was closed -> email match, the agent's meeting is not touched", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 5001, emails: ["dana@harborbakeryco.example"] }],
      deals: [
        { id: 800, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001, status: "lost" },
        { id: 802246, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001 },
      ],
      activities: [meeting(7701, { deal_id: 800 })],
    });
    await agentRow(7701, 800);
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/activities\//)).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({ source: "agent", match_method: "email", deal_id: 802246, activity_result: "created" });
  }, SLOW);

  it("PROC-ACT-005 / PROC-E2E-007 (FLOW-U-021): no booking row yet, the agent's meeting at that start is upgraded", async () => {
    const world = stubBookingWorld(danaWorld({}, { activities: [meeting(7702, { due_time: "17:04" })] }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/activities\/7702$/).map((c) => c.raw)).toEqual([UPGRADE]);
    expect(posts(world, "/activities")).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({ source: "self", activity_id: 7702, activity_result: "upgraded" });
  }, SLOW);

  it("PROC-ACT-006: done, other-subject, all-day or off-by-an-hour meetings are not mistaken for the demo", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      activities: [
        meeting(1, { done: true }), meeting(2, { subject: "Intro call" }),
        meeting(3, { due_time: null }), meeting(4, { due_time: "18:00" }),
        meeting(5, { type: "vip_demo", subject: "VIP DEMO", due_date: "2026-11-06", due_time: "17:06" }),
      ],
    }));
    await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(puts(world, /^\/activities\//)).toHaveLength(0);
    expect(posts(world, "/activities")).toHaveLength(1);
  }, SLOW);

  it("PROC-ACT-007b (802090): an open VIP DEMO the same day at another time, or with no time, is reused, never duplicated", async () => {
    for (const v of [{ due_time: "15:30" }, { due_time: null }]) {
      const world = stubBookingWorld(danaWorld({}, {
        activities: [meeting(9101, { type: "vip_demo", subject: "VIP DEMO", user_id: AE.MARK, ...v })],
      }));
      const id = await recordBooking(h, { ev: `E-${String(v.due_time)}` });
      await runBookingDrain(h.env, afterSettle());
      expect(posts(world, "/activities")).toHaveLength(0);
      expect(puts(world, /^\/activities\/9101$/)).toHaveLength(1);
      expect(await bookingRow(h, id)).toMatchObject({ activity_id: 9101, activity_result: "upgraded" });
    }
  }, SLOW);

  it("PROC-ACT-007 (GAP-PROC-3): an open vip_demo within ±5 min is reused (owner, subject, note), never duplicated", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      activities: [meeting(9001, { type: "vip_demo", subject: "VIP DEMO (zapier)", due_time: "16:55", user_id: AE.ADAM })],
    }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(posts(world, "/activities")).toHaveLength(0);
    const put = puts(world, /^\/activities\/9001$/);
    expect(put).toHaveLength(1);
    expect(put[0].body).toMatchObject({ subject: "VIP DEMO", user_id: AE.MARK, due_time: "17:00" });
    expect(String(put[0].body!.note)).toContain(`Outbound Deck booking event #${id}`);
    expect(await bookingRow(h, id)).toMatchObject({ activity_id: 9001, activity_result: "upgraded", warnings: '["vip_demo_reused"]' });
  }, SLOW);

  it("PROC-ACT-002 (GAP-PROC-4): duration from end - start, else the event type's minutes", async () => {
    const world = stubBookingWorld(danaWorld({}, { eventTypeMinutes: 45 }));
    await recordBooking(h, { ev: "E1", scheduled_event: { end_time: "2026-11-05T18:00:00.000000Z" } });
    await recordBooking(h, { ev: "E2", scheduled_event: { start_time: "2026-11-12T17:00:00Z", end_time: null } });
    await runBookingDrain(h.env, afterSettle());
    expect(posts(world, "/activities").map((c) => c.body!.duration)).toEqual(["01:00", "00:45"]);
    expect(world.calendly()).toHaveLength(1);
  }, SLOW);
});

