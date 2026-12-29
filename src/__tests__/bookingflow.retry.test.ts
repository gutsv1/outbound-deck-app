// The booking drain's durability: per-step completion, the
// retry ladder, Slack outcomes, sticky no-deal, claims/leases, prune and the
// cron wiring. FLOW-U-022..028/033..036, PROC-STEP/RETRY/CLAIM-*.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, PIPEDRIVE_TOKEN, type Harness } from "./helpers/harness";
import {
  AE,
  afterSettle,
  bookingRow,
  danaWorld,
  makeDue,
  recordBooking,
  stubBookingWorld,
  withBookingEnv,
  type World,
} from "./helpers/bookingstub";
import { pruneBookingEvents, runBookingDrain } from "../bookingflow";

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

const dealPuts = (w: World) => w.writes().filter((c) => c.method === "PUT" && c.path.startsWith("/deals/"));
const actPosts = (w: World) => w.writes().filter((c) => c.method === "POST" && c.path === "/activities");
const plus = (d: Date, min: number) => new Date(d.getTime() + min * 60000);
/** What the admin Retry does: re-arm, keep the steps. */
const rearm = (id: number) => h.env.DB.prepare(
  "UPDATE sdr_booking_events SET status = 'pending', attempts = 0, next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?",
).bind(id).run();

describe("retry ladder", () => {
  it("PROC-RETRY-001 (FLOW-U-022): 429 on the PUT -> pending, attempt 1, +1 min, no token in last_error", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "PUT", path: /^\/deals\//, status: 429, body: `limit hit api_token=${PIPEDRIVE_TOKEN}` }],
    }));
    const id = await recordBooking(h);
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
    const row = await bookingRow(h, id);
    expect(row).toMatchObject({ status: "pending", attempts: 1, next_attempt_at: plus(now, 1).toISOString(), stage_result: null });
    expect(String(row.last_error)).toMatch(/^pipedrive_429/);
    expect(String(row.last_error)).not.toContain(PIPEDRIVE_TOKEN);
    expect(actPosts(world)).toHaveLength(0);
  }, SLOW);

  it("PROC-RETRY-002/003 (FLOW-U-024): 1 -> 5 -> 15 -> 60 -> 360 min, then failed on the 6th", async () => {
    stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", path: /^\/persons\/search$/, status: 503, times: 99 }],
    }));
    const id = await recordBooking(h);
    let now = afterSettle();
    const gaps: number[] = [];
    for (let i = 0; i < 5; i++) {
      await runBookingDrain(h.env, now);
      const next = new Date(String((await bookingRow(h, id)).next_attempt_at));
      gaps.push((next.getTime() - now.getTime()) / 60000);
      now = next;
    }
    expect(gaps).toEqual([1, 5, 15, 60, 360]);
    expect(await runBookingDrain(h.env, now)).toMatchObject({ failed: 1 });
    const row = await bookingRow(h, id);
    expect(row).toMatchObject({ status: "failed", attempts: 6 });
    expect(String(row.last_error)).toMatch(/^pipedrive_503/);
    expect(row.processed_at).not.toBeNull();
  }, SLOW);

  it("PROC-RETRY-005/006: a network error on the lead search retries before anything is written", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", path: /^\/persons\/search$/, status: 0 }],
    }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 1, match_method: null });
    expect(String((await bookingRow(h, id)).last_error)).toMatch(/^pipedrive_unreachable/);
    expect(world.writes()).toHaveLength(0);
  }, SLOW);

  it("PROC-RETRY-007 / PROC-E2E-019: no Pipedrive token -> nothing claimed, no attempt; then it completes", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    const token = h.env.PIPEDRIVE_API_TOKEN;
    delete (h.env as { PIPEDRIVE_API_TOKEN?: string }).PIPEDRIVE_API_TOKEN;
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ skipped: true, claimed: 0 });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 0 });
    expect(world.calls).toHaveLength(0);
    h.env.PIPEDRIVE_API_TOKEN = token;
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
  }, SLOW);
});

describe("per-step completion", () => {
  it("PROC-STEP-001 / PROC-E2E-015 (FLOW-U-023): Slack 500 after Pipedrive -> the retry only re-posts the card", async () => {
    const world = stubBookingWorld(danaWorld({}, { slack: { C0EXAMPL013: 500 } }));
    const id = await recordBooking(h);
    const now = afterSettle();
    expect(await runBookingDrain(h.env, now)).toMatchObject({ retried: 1 });
    expect(await bookingRow(h, id)).toMatchObject({
      status: "pending", attempts: 1, stage_result: "moved", owner_result: "set", activity_id: 3460012,
      slack_result: "failed_500", slack_posted_at: null,
    });
    const writes = world.writes().length;
    world.slack.C0EXAMPL013 = 200;
    expect(await runBookingDrain(h.env, plus(now, 2))).toMatchObject({ done: 1 });
    expect(world.writes()).toHaveLength(writes);
    expect(world.posted).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", slack_result: "posted", last_error: null });
  }, SLOW);

  it("PROC-STEP-002/003, PROC-RETRY-004/009, PROC-UX-G-001/002 (FLOW-U-025): a 400 on the activity fails at once; Retry runs only what is left", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "POST", path: /^\/activities$/, status: 400, body: '{"success":false,"error":"due_date invalid"}' }],
    }));
    const id = await recordBooking(h);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ failed: 1 });
    const failed = await bookingRow(h, id);
    expect(failed).toMatchObject({ status: "failed", attempts: 1, stage_result: "moved", owner_result: "set", activity_id: null });
    expect(String(failed.last_error)).toMatch(/^pipedrive_400: .*due_date invalid/);
    expect(world.posted).toHaveLength(0);

    await rearm(id);
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(dealPuts(world)).toHaveLength(1);
    expect(actPosts(world)).toHaveLength(2);
    expect(world.posted).toHaveLength(1);
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_result: "created", last_error: null });
  }, SLOW);

  it("PROC-RETRY-010: a deal moved forward while retrying is not dragged back", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "PUT", path: /^\/deals\//, status: 502 }],
    }));
    const id = await recordBooking(h);
    const now = afterSettle();
    await runBookingDrain(h.env, now);
    world.deals.get(802246)!.stage_id = 79;
    await runBookingDrain(h.env, plus(now, 2));
    expect(dealPuts(world).map((c) => c.raw)).toEqual(['{"stage_id":54,"user_id":10000156}', '{"user_id":10000156}']);
    expect((await bookingRow(h, id)).stage_result).toBe("skipped_later_stage");
  }, SLOW);

  it("PROC-CLAIM-005: a booking abandoned mid-way is reclaimed after the lease and redoes nothing finished", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    // A tick that died after the PUT: steps saved, lease (1 min) left behind.
    const died = afterSettle();
    await h.env.DB.prepare(
      "UPDATE sdr_booking_events SET route_key = 'outbound', team_slug = 'demos-example', source = 'self', deal_id = 802246, " +
        "match_method = 'email', stage_result = 'moved', owner_result = 'set', next_attempt_at = ? WHERE id = ?",
    ).bind(plus(died, 1).toISOString(), id).run();
    expect(await runBookingDrain(h.env, plus(died, 0.5))).toMatchObject({ claimed: 0 });
    expect(await runBookingDrain(h.env, plus(died, 1))).toMatchObject({ claimed: 1, done: 1 });
    expect(dealPuts(world)).toHaveLength(0);
    expect(world.calendly()).toHaveLength(0);
    expect(world.calls.filter((c) => c.path === "/persons/search")).toHaveLength(0);
    expect(actPosts(world)).toHaveLength(1);
  }, SLOW);
});

describe("Slack outcomes", () => {
  it("PROC-STEP-005 / PROC-E2E-012 (FLOW-U-026): no Inlume secret -> done, unconfigured, zero Slack calls", async () => {
    const world = stubBookingWorld({
      persons: [{ id: 1, emails: ["dana@harborbakeryco.example"] }],
      deals: [{ id: 37001, pipeline_id: 37, stage_id: 183, owner_id: AE.ADAM, person_id: 1 }],
    });
    withBookingEnv(h, { slack: { SLACK_WEBHOOK_BOOKINGS_INLUME: "   " } });
    const id = await recordBooking(h, { scheduled_event: { event_type: "https://api.calendly.com/event_types/ET-INV" } });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1 });
    expect(world.slackCalls()).toHaveLength(0);
    expect(await bookingRow(h, id)).toMatchObject({
      status: "done", stage_result: "moved", activity_result: "created", slack_result: "unconfigured",
      slack_channel: "C0EXAMPL015", slack_posted_at: null, warnings: '["slack_unconfigured"]',
    });
  }, SLOW);

  it("PROC-STEP-006 / PROC-E2E-016 (FLOW-U-027, GAP-CARD-403): Slack 404/403 -> done with slack_dead_webhook, never retried", async () => {
    const world = stubBookingWorld(danaWorld({}, { slack: { C0EXAMPL013: 404, C0EXAMPL014: 403 } }));
    const a = await recordBooking(h);
    const b = await recordBooking(h, { ev: "EV2", payload: { email: "nobody@gmail.com", questions_and_answers: [] } });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ done: 1, no_deal: 1 });
    expect(await bookingRow(h, a)).toMatchObject({ status: "done", slack_result: "failed_404", warnings: '["slack_dead_webhook"]' });
    expect(await bookingRow(h, b)).toMatchObject({ status: "no_deal", slack_result: "failed_403" });
    await rearm(a);
    await runBookingDrain(h.env, afterSettle());
    expect(world.slackCalls()).toHaveLength(2);
  }, SLOW);

  it("PROC-STEP-007/009: a Slack network error retries; a posted card is never posted again, even re-armed", async () => {
    const world = stubBookingWorld(danaWorld({}, { slack: { C0EXAMPL013: 0 } }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, afterSettle());
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", slack_result: "failed_0" });
    expect(String((await bookingRow(h, id)).last_error)).toMatch(/^slack_network/);
    world.slack.C0EXAMPL013 = 200;
    await makeDue(h, id);
    await runBookingDrain(h.env, afterSettle());
    await rearm(id);
    await runBookingDrain(h.env, afterSettle());
    expect(world.posted).toHaveLength(1);
    expect(actPosts(world)).toHaveLength(1);
    expect((await bookingRow(h, id)).status).toBe("done");
  }, SLOW);
});

describe("no-deal is sticky (GAP-PROC-2)", () => {
  it("PROC-STEP-008: a failed no-deal card retries the card only, even after a deal appears", async () => {
    const world = stubBookingWorld({ persons: [], deals: [], slack: { C0EXAMPL014: 503 } });
    const id = await recordBooking(h);
    const now = afterSettle();
    await runBookingDrain(h.env, now);
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", match_method: "none", deal_id: null });
    const reads = world.calls.filter((c) => c.host === "pipedrive").length;
    world.persons.push({ id: 5001, emails: ["dana@harborbakeryco.example"] });
    world.deals.set(802246, { id: 802246, pipeline_id: 12, stage_id: 55, owner_id: AE.ADAM, person_id: 5001, status: "open" });
    world.slack.C0EXAMPL014 = 200;
    expect(await runBookingDrain(h.env, plus(now, 2))).toMatchObject({ no_deal: 1 });
    expect(world.calls.filter((c) => c.host === "pipedrive")).toHaveLength(reads);
    expect(world.writes()).toHaveLength(0);
    expect(world.posted.map((p) => p.channel)).toEqual(["C0EXAMPL014"]);
  }, SLOW);
});

describe("claims, isolation, prune, cron", () => {
  it("PROC-CLAIM-001 (FLOW-U-033): two overlapping drains on one row write once", async () => {
    const world = stubBookingWorld(danaWorld());
    await recordBooking(h);
    const now = afterSettle();
    const [a, b] = await Promise.all([runBookingDrain(h.env, now), runBookingDrain(h.env, now)]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(dealPuts(world)).toHaveLength(1);
    expect(actPosts(world)).toHaveLength(1);
    expect(world.posted).toHaveLength(1);
  }, SLOW);

  it("PROC-CLAIM-004 / PROC-E2E-021: one booking failing does not stop the next", async () => {
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "POST", path: /^\/activities$/, status: 400 }],
    }));
    const a = await recordBooking(h, { ev: "A" });
    const b = await recordBooking(h, { ev: "B", scheduled_event: { start_time: "2026-11-06T17:00:00Z", end_time: null } });
    expect(await runBookingDrain(h.env, afterSettle())).toMatchObject({ claimed: 2, failed: 1, done: 1 });
    expect((await bookingRow(h, a)).status).toBe("failed");
    expect((await bookingRow(h, b)).status).toBe("done");
    expect(world.posted).toHaveLength(1);
  }, SLOW);

  it("PROC-CLAIM-002 (FLOW-U-036): 25 due rows -> 20 this tick, 5 the next", async () => {
    stubBookingWorld({});
    const stmt = h.env.DB.prepare(
      "INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email, next_attempt_at) " +
        "VALUES ('created', ?, ?, 'https://api.calendly.com/event_types/ET-PERS', '2026-11-05T17:00:00Z', 'x@y.io', ?)",
    );
    const t = new Date(Date.now() - 120_000).toISOString();
    await h.env.DB.batch(Array.from({ length: 25 }, (_, i) => stmt.bind(`https://api.calendly.com/scheduled_events/N${i}`, t, t)));
    expect(await runBookingDrain(h.env, new Date())).toMatchObject({ claimed: 20, ignored: 20 });
    expect(await runBookingDrain(h.env, new Date())).toMatchObject({ claimed: 5, ignored: 5 });
  }, SLOW);

  it("PROC-CLAIM-003 (FLOW-U-034): a D1 failure inside the drain never throws", async () => {
    const env = { ...h.env, DB: { prepare: () => { throw new Error("D1_ERROR: down"); } } } as unknown as typeof h.env;
    await expect(runBookingDrain(env, new Date())).resolves.toMatchObject({ claimed: 0 });
  });

  it("PROC-PRUNE-001 (FLOW-U-035): 181 days old is deleted, 179 kept", async () => {
    const now = new Date();
    const ago = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
    const stmt = h.env.DB.prepare(
      "INSERT INTO sdr_booking_events (kind, event_uri, received_at, event_type_uri, start_time, invitee_email, next_attempt_at, status) " +
        "VALUES ('created', ?, ?, 'x', 'x', 'x@y.io', ?, 'done')",
    );
    await h.env.DB.batch([stmt.bind("old", ago(181), ago(181)), stmt.bind("new", ago(179), ago(179))]);
    expect(await pruneBookingEvents(h.env, now)).toBe(1);
    const left = await h.env.DB.prepare("SELECT event_uri FROM sdr_booking_events").all<{ event_uri: string }>();
    expect(left.results.map((r) => r.event_uri)).toEqual(["new"]);
  });

  it("PROC-E2E-014 (BOOK-E2E-015): the minute tick runs the drain in its own waitUntil, before fleet sampling", async () => {
    const world = stubBookingWorld(danaWorld());
    const id = await recordBooking(h);
    await makeDue(h, id);
    await h.tick();
    expect((await bookingRow(h, id)).status).toBe("done");
    expect(world.posted).toHaveLength(1);

    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    const at = (s: string) => src.indexOf(s);
    expect(at("await runPipedriveDrain(env)")).toBeLessThan(at("await runBookingDrain(env)"));
    expect(at("await runBookingDrain(env)")).toBeLessThan(at("await runFleetSampling(env)"));
    expect(src).toMatch(/try \{\s*await runBookingDrain\(env\);\s*\} catch \(err\) \{\s*console\.warn\("booking drain failed:"/);
  }, SLOW);
});

