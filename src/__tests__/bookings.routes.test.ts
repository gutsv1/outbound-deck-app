// ADM-* (test-plan-bookings-admin.md) and BKAPI-U-001..011 for TASK-004-007:
// GET /api/bookings and POST /api/admin/bookings/:id/retry through the real
// router with createAuthHarness(). Rows are written straight into
// sdr_booking_events (each case needs an exact status, age and step mix);
// ADM-INT-001 instead drives a real webhook + runBookingDrain.
//
// Both routes are D1 only: stubBookingWorld records every Calendly,
// Pipedrive and Slack call, and the list/retry cases assert there are none.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthHarness, ORIGIN, type AuthHarness } from "./helpers/auth";
import { CLIENT_ID, PIPEDRIVE_TOKEN } from "./helpers/harness";
import {
  bookingRow, danaWorld, recordBooking, stubBookingWorld, withBookingEnv, SLACK_STUB_URLS,
} from "./helpers/bookingstub";
import { runBookingDrain } from "../bookingflow";
import { ptNextTryLabel, ptShortLabel } from "../bookingsadmin";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;
let seq = 0;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "rae@acme.com", role: "member", client_id: CLIENT_ID }));
  withBookingEnv(h);
}, SLOW);

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await h.dispose();
}, SLOW);

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ahead = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const bodyOf = async (res: Response) => (await res.json()) as Record<string, any>;
const list = async (query = "", cookie: string | null = admin) => h.api("GET", `/api/bookings${query}`, { cookie });
const listBody = async (query = "") => bodyOf(await list(query));
const retry = (id: number | string, cookie: string | null = admin) =>
  h.api("POST", `/api/admin/bookings/${id}/retry`, { cookie });

type Seed = Record<string, string | number | null>;

/** A pending, unrouted created row; `o` overrides any column. */
async function seed(o: Seed = {}): Promise<number> {
  seq++;
  const row: Seed = {
    kind: "created",
    event_uri: `https://api.calendly.com/scheduled_events/EV${seq}`,
    invitee_uri: `https://api.calendly.com/scheduled_events/EV${seq}/invitees/IN${seq}`,
    received_at: ago(10),
    event_type_uri: "https://api.calendly.com/event_types/ET789",
    event_name: "Pick a time for a demo",
    start_time: "2026-11-05T17:00:00.000000Z",
    invitee_name: "Dana Whitfield",
    invitee_email: "dana@harborbakeryco.example",
    host_email: "mark.ratner@westpeak.example",
    host_name: "Mark Ratner",
    next_attempt_at: ahead(1),
    ...o,
  };
  const keys = Object.keys(row);
  const res = await h.env.DB.prepare(
    `INSERT INTO sdr_booking_events (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")}) RETURNING id`,
  ).bind(...keys.map((k) => row[k])).first<{ id: number }>();
  return res!.id;
}

/** Columns of a fully processed Outbound booking (mockup D, Dana). */
const DONE: Seed = {
  status: "done", attempts: 1, processed_at: ago(9), route_key: "outbound", team_slug: "demos-example",
  source: "self", deal_id: 802246, match_method: "email", ae_email: "mark.ratner@westpeak.example",
  ae_pipedrive_user_id: 10000156, ae_slack_user_id: "U05ABCDEF", stage_result: "moved", owner_result: "set",
  activity_id: 3460012, activity_result: "created", slack_channel: "C0EXAMPL013",
  slack_posted_at: ago(9), slack_result: "posted",
};
/** Stage and owner done, the VIP DEMO POST refused (mockup G). */
const FAILED: Seed = {
  ...DONE, status: "failed", attempts: 1, activity_id: null, activity_result: null,
  slack_channel: null, slack_posted_at: null, slack_result: null,
  last_error: "pipedrive_400: due_date invalid (terminal)",
};

describe("access", () => {
  it("ADM-AUTH-001 (BKAPI-U-001): signed out is 401 on both routes", async () => {
    const id = await seed(FAILED);
    expect((await list("", null)).status).toBe(401);
    expect((await retry(id, null)).status).toBe(401);
    expect((await bookingRow(h, id)).status).toBe("failed");
  }, SLOW);

  it("ADM-AUTH-002 (BKAPI-U-001): a member is 403 admin_required and cannot re-arm a row", async () => {
    const id = await seed(FAILED);
    for (const res of [await list("", member), await retry(id, member)]) {
      expect(res.status).toBe(403);
      expect(await bodyOf(res)).toEqual({ ok: false, error: "admin_required" });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
    expect((await bookingRow(h, id)).status).toBe("failed");
  }, SLOW);

  it("ADM-AUTH-003 (BKAPI-U-011): a cross-origin Retry is 403 cross_origin before it touches the row", async () => {
    const id = await seed(FAILED);
    for (const headers of <Record<string, string>[]>[{ Origin: "https://evil.outbound-deck.example" }, { "Sec-Fetch-Site": "cross-site" }]) {
      const res = await h.fetch(new Request(`${ORIGIN}/api/admin/bookings/${id}/retry`, {
        method: "POST", headers: { Cookie: `sdr_session=${admin}`, ...headers },
      }));
      expect(res.status).toBe(403);
      expect(await bodyOf(res)).toEqual({ ok: false, error: "cross_origin" });
    }
    expect(await bookingRow(h, id)).toMatchObject({ status: "failed", attempts: 1 });
    const same = await h.fetch(new Request(`${ORIGIN}/api/admin/bookings/${id}/retry`, {
      method: "POST", headers: { Cookie: `sdr_session=${admin}`, Origin: ORIGIN },
    }));
    expect(same.status).toBe(200);
  }, SLOW);
});

describe("GET /api/bookings filters", () => {
  it("ADM-LIST-001 (BKAPI-U-002): default = last 7 days, newest first, no ignored rows", async () => {
    const old = await seed({ ...DONE, received_at: ago(8 * 1440) });
    const a = await seed({ ...DONE, received_at: ago(3 * 1440) });
    const b = await seed({ ...DONE, received_at: ago(60) });
    const ign = await seed({ status: "ignored", team_slug: "mark-ratner", received_at: ago(30) });
    const c = await seed({ received_at: ago(1) });
    const body = await listBody();
    expect(body.ok).toBe(true);
    // kind and deal_id are the audit drill-down filters (2026-12-02): absent
    // means "all", which is the old behaviour.
    expect(body.filters).toEqual({ status: "all", days: 7, route: "all", kind: "all", deal_id: null, limit: 100 });
    const ids = body.rows.map((r: any) => r.id);
    expect(ids).toEqual([c, b, a]);
    expect(ids).not.toContain(old);
    expect(ids).not.toContain(ign);
  }, SLOW);

  it("ADM-LIST-002 (BKAPI-U-003, GAP-ADM-1): each status filter returns only that status; pending includes retrying", async () => {
    const done = await seed(DONE);
    const noDeal = await seed({ ...DONE, status: "no_deal", deal_id: null, match_method: "none" });
    const pending = await seed({});
    const retrying = await seed({ attempts: 2, last_error: "pipedrive_429", route_key: "outbound" });
    const failed = await seed(FAILED);
    const ignored = await seed({ status: "ignored" });
    const ids = async (s: string) => (await listBody(`?status=${s}`)).rows.map((r: any) => r.id).sort();
    expect(await ids("done")).toEqual([done]);
    expect(await ids("no_deal")).toEqual([noDeal]);
    expect(await ids("pending")).toEqual([pending, retrying].sort());
    expect(await ids("failed")).toEqual([failed]);
    expect(await ids("ignored")).toEqual([ignored]);
    expect(await ids("all")).toEqual([done, noDeal, pending, retrying, failed].sort());
  }, SLOW);

  it("ADM-LIST-003 (BKAPI-U-003): Company and Window narrow the list (route/days, company/window aliases)", async () => {
    const out = await seed({ ...DONE, received_at: ago(2 * 1440) });
    const plq = await seed({ ...DONE, route_key: "plq", received_at: ago(60) });
    const inv = await seed({ ...DONE, route_key: "inlume", received_at: ago(20 * 1440) });
    const ids = async (q: string) => (await listBody(q)).rows.map((r: any) => r.id);
    expect(await ids("?route=plq")).toEqual([plq]);
    expect(await ids("?company=outbound")).toEqual([out]);
    expect(await ids("?days=1")).toEqual([plq]);
    expect(await ids("?window=30")).toEqual([plq, out, inv]);
    expect(await ids("?route=inlume&days=30")).toEqual([inv]);
    expect(await ids("?route=inlume")).toEqual([]);
  }, SLOW);

  it("ADM-LIST-004 (BKAPI-U-003, GAP-5): bad status/days/route/limit fall back to the defaults, never a 4xx", async () => {
    await seed(DONE);
    for (const q of ["?status=bogus", "?days=2", "?days=abc", "?route=nope", "?limit=999", "?limit=0",
      "?limit=abc", "?status=retrying&days=-7&route=&limit=-1"]) {
      const res = await list(q);
      expect(res.status, q).toBe(200);
      const body = await bodyOf(res);
      expect(body.filters, q).toEqual({ status: "all", days: 7, route: "all", kind: "all", deal_id: null, limit: 100 });
      expect(body.rows).toHaveLength(1);
    }
    expect((await listBody("?limit=1")).filters.limit).toBe(1);
  }, SLOW);

  it("ADM-LIST-004: limit caps the rows and `more` says so", async () => {
    for (let i = 0; i < 3; i++) await seed({ ...DONE, received_at: ago(10 + i) });
    const two = await listBody("?limit=2");
    expect(two.rows).toHaveLength(2);
    expect(two.more).toBe(true);
    expect((await listBody("?limit=3")).more).toBe(false);
  }, SLOW);
});

describe("GET /api/bookings rows", () => {
  it("ADM-LIST-005 (BKAPI-U-002, GAP-ADM-3): a done row carries every field the screen needs, labels made by the server", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T18:00:00.000Z")); // inside the 30-day window of the fixed dates below
    const id = await seed({ ...DONE, received_at: "2026-10-30T16:58:02.000Z", processed_at: "2026-10-30T16:59:04.000Z" });
    const [row] = (await listBody("?days=30")).rows;
    expect(row).toEqual({
      id, kind: "created", kind_detail: "self", state: "done", settling: false,
      received_at: "2026-10-30T16:58:02.000Z", received_pt: "Oct 30, 9:58 AM",
      processed_at: "2026-10-30T16:59:04.000Z", next_attempt_at: expect.any(String), next_attempt_pt: null,
      route: "outbound", route_label: "Outbound", source: "self", event_name: "Pick a time for a demo",
      start_time: "2026-11-05T17:00:00.000000Z", start_pt: "Thu Nov 5, 9:00 AM PT",
      lead: { name: "Dana Whitfield", email: "dana@harborbakeryco.example" },
      deal: { id: 802246, url: "https://example-co.pipedrive.com/deal/802246", match: "email", match_label: "email match" },
      no_deal_label: null, candidate_deal_ids: [],
      ae: { email: "mark.ratner@westpeak.example", known: true, name: "Mark Ratner" },
      steps: { stage: "moved", stage_label: "Qualified", owner: "set", activity: "created", note: null, slack: "posted", unfinished: [] },
      slack_channel: "C0EXAMPL013", slack_label: "#sdr-westpeak-client-demo-bookings",
      cancel: null, attempts: 1, last_error: null, warnings: [], retry_blocked: null,
    });
  }, SLOW);

  it("ADM-LIST-005 (GAP-ADM-3): the stage label follows the route -- Inlume is Qualified 20%, PLQ Qualified", async () => {
    await seed({ ...DONE, route_key: "inlume", slack_channel: "C0EXAMPL015", received_at: ago(5) });
    await seed({ ...DONE, route_key: "plq", slack_channel: "C0EXAMPL016", received_at: ago(6) });
    const [inv, plq] = (await listBody()).rows;
    expect(inv).toMatchObject({ route_label: "Inlume Outbound", slack_label: "Inlume", steps: { stage_label: "Qualified 20%" } });
    expect(plq).toMatchObject({ route_label: "PLQ Outbound", slack_label: "PLQ", steps: { stage_label: "Qualified" } });
  }, SLOW);

  it("ADM-LIST-006 (BKAPI-U-004): the server decides settling / pending / retrying and gives the next-try time", async () => {
    const settling = await seed({ received_at: ago(0.5), next_attempt_at: ahead(0.5) });
    const due = await seed({ received_at: ago(3), next_attempt_at: ago(1) });
    const next = ahead(4);
    const retrying = await seed({ route_key: "outbound", attempts: 2, next_attempt_at: next, last_error: "pipedrive_429" });
    const rows = new Map((await listBody()).rows.map((r: any) => [r.id, r]));
    expect(rows.get(settling)).toMatchObject({ state: "pending", settling: true, next_attempt_pt: null, deal: null, ae: null });
    expect(rows.get(due)).toMatchObject({ state: "pending", settling: false, next_attempt_pt: null });
    expect(rows.get(retrying)).toMatchObject({
      state: "retrying", attempts: 2, last_error: "pipedrive_429",
      next_attempt_at: next, next_attempt_pt: ptNextTryLabel(next, new Date()),
    });
    const body = await listBody();
    expect(body.max_attempts).toBe(6);
  }, SLOW);

  it("ADM-LIST-007: demo and received times stay right across the Nov 1 2026 PDT -> PST switch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-08T18:00:00.000Z")); // inside the 30-day window of the fixed dates below
    const cases: [string, string, string][] = [
      // [received_at, start_time, expected start_pt]
      ["2026-10-31T16:00:00.000Z", "2026-10-31T16:00:00.000000Z", "Sat Oct 31, 9:00 AM PT"],
      ["2026-11-01T08:30:00.000Z", "2026-11-01T08:30:00.000000Z", "Sun Nov 1, 1:30 AM PT"],
      ["2026-11-01T09:30:00.000Z", "2026-11-01T09:30:00.000000Z", "Sun Nov 1, 1:30 AM PT"],
      ["2026-11-02T17:00:00.000Z", "2026-11-02T17:00:00.000000Z", "Mon Nov 2, 9:00 AM PT"],
    ];
    for (const [received_at, start_time] of cases) await seed({ ...DONE, received_at, start_time });
    const rows = (await listBody("?days=30")).rows.reverse();
    expect(rows.map((r: any) => r.start_pt)).toEqual(cases.map((c) => c[2]));
    expect(rows.map((r: any) => r.received_pt)).toEqual(["Oct 31, 9:00 AM", "Nov 1, 1:30 AM", "Nov 1, 1:30 AM", "Nov 2, 9:00 AM"]);
    // Pure: the next-try label drops the date on the same PT day only.
    const now = new Date("2026-11-01T20:00:00.000Z"); // Sun Nov 1, 12:00 PM PST
    expect(ptNextTryLabel("2026-11-01T22:33:00.000Z", now)).toBe("2:33 PM");
    expect(ptNextTryLabel("2026-11-02T08:30:00.000Z", now)).toBe("Nov 2, 12:30 AM");
    expect(ptNextTryLabel("2026-11-01T07:30:00.000Z", now)).toBe("12:30 AM"); // 00:30 PDT, same PT day
    expect(ptShortLabel("not a date")).toBeNull();
  }, SLOW);
});

describe("GET /api/bookings header, config and tiles", () => {
  it("ADM-LIST-008 (BKAPI-U-005): config reports which secrets are set and never leaks a value", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    let res = await list();
    let text = await res.text();
    expect(JSON.parse(text).config).toEqual({
      signing_key: true, calendly_token: true, pipedrive_token: true,
      slack: { outbound: true, plq: true, inlume: true, no_deal: true }, slack_missing: [],
    });
    const env = h.env as unknown as Record<string, string>;
    for (const v of [PIPEDRIVE_TOKEN, env.CALENDLY_WEBHOOK_SIGNING_KEY, env.CALENDLY_PAT, ...Object.values(SLACK_STUB_URLS)]) {
      expect(text).not.toContain(v);
    }
    withBookingEnv(h, { signingKey: null, pat: "   ", slack: { SLACK_WEBHOOK_BOOKINGS_INLUME: null, SLACK_WEBHOOK_BOOKINGS_NODEAL: " " } });
    delete (h.env as { PIPEDRIVE_API_TOKEN?: string }).PIPEDRIVE_API_TOKEN;
    res = await list();
    expect(res.status).toBe(200);
    text = await res.text();
    expect(JSON.parse(text).config).toEqual({
      signing_key: false, calendly_token: false, pipedrive_token: false,
      slack: { outbound: true, plq: true, inlume: false, no_deal: false },
      slack_missing: [
        { key: "inlume", label: "Inlume", secret: "SLACK_WEBHOOK_BOOKINGS_INLUME" },
        { key: "no_deal", label: "No-deal", secret: "SLACK_WEBHOOK_BOOKINGS_NODEAL" },
      ],
    });
    expect(text).not.toContain(SLACK_STUB_URLS.SLACK_WEBHOOK_BOOKINGS_OUTBOUND);
  }, SLOW);

  it("ADM-LIST-009 (BKAPI-U-006, GAP-ADM-4): Pending and Failed count ALL open rows; Done, No deal, Ignored count 24 h", async () => {
    await seed({ ...FAILED, received_at: ago(5 * 1440), processed_at: ago(5 * 1440) });
    await seed({ ...FAILED, received_at: ago(40 * 1440), processed_at: ago(40 * 1440) });
    await seed({ received_at: ago(3 * 1440), attempts: 3, route_key: "outbound" });
    await seed({ received_at: ago(2) });
    await seed({ ...DONE, received_at: ago(60), processed_at: ago(59) });
    await seed({ ...DONE, received_at: ago(2 * 1440), processed_at: ago(2 * 1440) });
    await seed({ ...DONE, status: "no_deal", deal_id: null, match_method: "none", processed_at: ago(9) });
    await seed({ status: "ignored", received_at: ago(30), processed_at: ago(29) });
    await seed({ status: "ignored", received_at: ago(3 * 1440), processed_at: ago(3 * 1440) });
    const last = ago(1);
    await seed({ received_at: last });
    const body = await listBody("?status=done&days=1&route=plq");
    expect(body.counts).toEqual({ done: 1, no_deal: 1, ignored: 1, pending: 3, failed: 2 });
    expect(body.counts_window).toEqual({ done: "24h", no_deal: "24h", ignored: "24h", pending: "open", failed: "open" });
    expect(body.last_received_at).toBe(last);
    expect(body.last_received_pt).toBe(ptShortLabel(last));
    expect(body.ever_received).toBe(true);
    expect(Date.parse(body.generated_at)).toBeGreaterThan(Date.now() - 60_000);
  }, SLOW);

  it("ADM-LIST-009 (GAP-ADM-2): no events ever => ever_received false; a filter that hides rows keeps it true", async () => {
    const empty = await listBody();
    expect(empty).toMatchObject({
      ok: true, rows: [], last_received_at: null, last_received_pt: null, ever_received: false,
      counts: { done: 0, no_deal: 0, ignored: 0, pending: 0, failed: 0 },
    });
    await seed({ ...DONE, received_at: ago(20 * 1440) });
    const filtered = await listBody("?status=failed");
    expect(filtered.rows).toEqual([]);
    expect(filtered.ever_received).toBe(true);
  }, SLOW);

  it("ADM-LIST-010 (BKAPI-U-007): loading the list never calls Calendly, Pipedrive or Slack", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    const world = stubBookingWorld(danaWorld());
    await seed(DONE);
    await seed(FAILED);
    await seed({});
    for (const q of ["", "?status=failed", "?status=ignored&days=30"]) expect((await list(q)).status).toBe(200);
    expect(world.calls).toEqual([]);
  }, SLOW);

  it("ADM-LIST-011 (BKAPI-U-008): D1 unavailable => 503 bookings_unavailable, not 500", async () => {
    await h.env.DB.prepare("DROP TABLE sdr_booking_events").run();
    const res = await list();
    expect(res.status).toBe(503);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "bookings_unavailable" });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  }, SLOW);
});

describe("GET /api/bookings row kinds", () => {
  it("ADM-LIST-012: no-deal, cancelled, unknown-AE, Slack-unconfigured and unrouted rows describe themselves", async () => {
    const noDeal = await seed({
      ...DONE, status: "no_deal", route_key: "plq", deal_id: null, match_method: "none", stage_result: null,
      owner_result: null, activity_id: null, activity_result: null, slack_channel: "C0EXAMPL014",
    });
    const ambiguous = await seed({
      ...DONE, status: "no_deal", deal_id: null, match_method: "none", candidate_deal_ids: "[11,12]",
      warnings: "[\"ambiguous_domain\"]", stage_result: null, owner_result: null, activity_result: null,
    });
    const cancel = await seed({
      ...DONE, kind: "canceled", match_method: "created_row", stage_result: null, owner_result: null,
      activity_result: "marked_done", note_id: 991, canceled_by: "Dana Whitfield", cancel_reason: "Conflict",
      canceler_type: "invitee", source: "self",
    });
    const unknownAe = await seed({
      ...DONE, ae_email: null, ae_pipedrive_user_id: null, ae_slack_user_id: null, owner_result: "skipped_unknown_ae",
      host_email: "newhire@westpeak.example", host_name: "New Hire", warnings: "[\"ae_unknown\"]",
    });
    const unconfigured = await seed({
      ...DONE, route_key: "inlume", slack_channel: "C0EXAMPL015", slack_posted_at: null,
      slack_result: "unconfigured", warnings: "[\"slack_unconfigured\"]",
    });
    const unrouted = await seed({ attempts: 1, next_attempt_at: ahead(1), last_error: "calendly_503" });
    const rows = new Map((await listBody()).rows.map((r: any) => [r.id, r]));
    expect(rows.get(noDeal)).toMatchObject({ state: "no_deal", deal: null, no_deal_label: "no open deal in PLQ Outbound", slack_label: "#sdr-client-demo-booking" });
    expect(rows.get(ambiguous)).toMatchObject({ no_deal_label: "2 candidate deals in Outbound", candidate_deal_ids: [11, 12], warnings: ["ambiguous_domain"] });
    expect(rows.get(cancel)).toMatchObject({
      kind: "canceled", kind_detail: "invitee", deal: { id: 802246, match: "created_row", match_label: "from booking" },
      steps: { stage: null, owner: null, activity: "marked_done", note: "added", slack: "posted", unfinished: [] },
      cancel: { by: "Dana Whitfield", reason: "Conflict", type: "invitee", rescheduled: false },
    });
    expect(rows.get(unknownAe)).toMatchObject({ ae: { email: "newhire@westpeak.example", known: false, name: "New Hire" }, steps: { owner: "skipped_unknown_ae" } });
    expect(rows.get(unconfigured)).toMatchObject({ steps: { slack: "unconfigured" }, warnings: ["slack_unconfigured"], slack_label: "Inlume" });
    expect(rows.get(unrouted)).toMatchObject({
      state: "retrying", route: null, route_label: null, deal: null, ae: null, kind_detail: null,
      steps: { stage_label: null, unfinished: ["match", "stage", "owner", "activity", "slack"] },
    });
  }, SLOW);
});

describe("POST /api/admin/bookings/:id/retry", () => {
  it("ADM-RETRY-001 (BKAPI-U-009): a failed row is re-armed with its finished steps kept", async () => {
    const id = await seed({ ...FAILED, attempts: 6, warnings: "[\"multiple_open_deals\"]" });
    const before = await bookingRow(h, id);
    const t0 = Date.now();
    const res = await retry(id);
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual({ ok: true, id, state: "pending" });
    const after = await bookingRow(h, id);
    expect(after).toMatchObject({ status: "pending", attempts: 0, last_error: null });
    expect(Date.parse(String(after.next_attempt_at))).toBeGreaterThanOrEqual(t0 - 1000);
    expect(Date.parse(String(after.next_attempt_at))).toBeLessThanOrEqual(Date.now());
    const kept = { ...before, status: after.status, attempts: after.attempts, last_error: null, next_attempt_at: after.next_attempt_at };
    expect(after).toEqual(kept);
    const [row] = (await listBody("?status=pending")).rows;
    expect(row).toMatchObject({ id, state: "pending", steps: { stage: "moved", owner: "set", unfinished: ["activity", "slack"] } });
  }, SLOW);

  it("ADM-RETRY-002 (BKAPI-U-010): a row that is not failed is 409 not_failed with its state, and changes nothing", async () => {
    const cases: [Seed, string][] = [
      [DONE, "done"], [{ ...DONE, status: "no_deal" }, "no_deal"], [{ status: "ignored" }, "ignored"],
      [{}, "pending"], [{ attempts: 2 }, "retrying"],
    ];
    for (const [cols, state] of cases) {
      const id = await seed(cols);
      const before = await bookingRow(h, id);
      const res = await retry(id);
      expect(res.status, state).toBe(409);
      expect(await bodyOf(res)).toEqual({ ok: false, error: "not_failed", state });
      expect(await bookingRow(h, id)).toEqual(before);
    }
  }, SLOW);

  it("ADM-RETRY-003 (BKAPI-U-010): an id that does not exist is 404 not_found", async () => {
    const res = await retry(424242);
    expect(res.status).toBe(404);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "not_found" });
  }, SLOW);

  it("ADM-RETRY-004: two Retry clicks at once re-arm the row once", async () => {
    const id = await seed(FAILED);
    const [a, b] = await Promise.all([retry(id), retry(id)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(await bodyOf(loser)).toEqual({ ok: false, error: "not_failed", state: "pending" });
    expect(await bookingRow(h, id)).toMatchObject({ status: "pending", attempts: 0 });
  }, SLOW);
});

describe("POST /api/admin/bookings/:id/retry edges", () => {
  it("ADM-RETRY-005: malformed retry URLs fall through to 404 and write nothing", async () => {
    const id = await seed(FAILED);
    for (const path of [`/api/admin/bookings/abc/retry`, `/api/admin/bookings/${id}x/retry`, `/api/admin/bookings/-${id}/retry`,
      `/api/admin/bookings/1234567890123/retry`, `/api/admin/bookings/${id}/retry/x`, `/api/admin/bookings//retry`]) {
      const res = await h.api("POST", path, { cookie: admin });
      expect(res.status, path).toBe(404);
      expect(await bodyOf(res)).toEqual({ ok: false, error: "not_found" });
    }
    expect((await h.api("GET", `/api/admin/bookings/${id}/retry`, { cookie: admin })).status).toBe(404);
    expect(await bookingRow(h, id)).toMatchObject({ status: "failed", attempts: 1 });
  }, SLOW);

  it("ADM-RETRY-006: a D1 failure during Retry is 503 bookings_unavailable; once it clears the same Retry works", async () => {
    const id = await seed(FAILED);
    await h.env.DB.prepare(
      "CREATE TRIGGER adm_retry_fault BEFORE UPDATE ON sdr_booking_events BEGIN SELECT RAISE(ABORT, 'simulated outage'); END",
    ).run();
    const res = await retry(id);
    expect(res.status).toBe(503);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "bookings_unavailable" });
    expect((await bookingRow(h, id)).status).toBe("failed");
    await h.env.DB.prepare("DROP TRIGGER adm_retry_fault").run();
    expect((await retry(id)).status).toBe(200);
  }, SLOW);

  it("ADM-RETRY-007: Retry only re-arms the row -- no Pipedrive, Calendly or Slack call inline", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    const world = stubBookingWorld(danaWorld());
    const id = await seed(FAILED);
    expect((await retry(id)).status).toBe(200);
    expect(world.calls).toEqual([]);
  }, SLOW);

  it("GAP-RETRY-CANCEL: a created booking whose cancel already completed is refused 409 cancelled_after", async () => {
    const created = await seed({ ...FAILED, event_uri: "https://api.calendly.com/scheduled_events/EVC", invitee_uri: "https://api.calendly.com/scheduled_events/EVC/invitees/I1" });
    const cancel = await seed({ ...DONE, kind: "canceled", event_uri: "https://api.calendly.com/scheduled_events/EVC", invitee_uri: "https://api.calendly.com/scheduled_events/EVC/invitees/I1", activity_result: "not_found", note_id: 7 });
    const [row] = (await listBody("?status=failed")).rows;
    expect(row).toMatchObject({ id: created, retry_blocked: "cancelled_after" });
    const res = await retry(created);
    expect(res.status).toBe(409);
    expect(await bodyOf(res)).toEqual({ ok: false, error: "cancelled_after", canceled_id: cancel });
    expect(await bookingRow(h, created)).toMatchObject({ status: "failed", attempts: 1 });
  }, SLOW);

  it("GAP-RETRY-CANCEL: a cancel that has not completed, or belongs to another invitee, does not block; a failed cancel row is retryable", async () => {
    const ev = "https://api.calendly.com/scheduled_events/EVD";
    const pendingCancel = await seed({ ...FAILED, event_uri: ev, invitee_uri: `${ev}/invitees/I1` });
    await seed({ kind: "canceled", event_uri: ev, invitee_uri: `${ev}/invitees/I1`, status: "pending", attempts: 2 });
    const other = await seed({ ...FAILED, event_uri: "https://api.calendly.com/scheduled_events/EVE", invitee_uri: "https://api.calendly.com/scheduled_events/EVE/invitees/I1" });
    await seed({ ...DONE, kind: "canceled", event_uri: "https://api.calendly.com/scheduled_events/EVE", invitee_uri: "https://api.calendly.com/scheduled_events/EVE/invitees/I2" });
    const failedCancel = await seed({ ...FAILED, kind: "canceled", event_uri: "https://api.calendly.com/scheduled_events/EVF" });
    expect((await listBody("?status=failed")).rows.every((r: any) => r.retry_blocked === null)).toBe(true);
    for (const id of [pendingCancel, other, failedCancel]) expect((await retry(id)).status).toBe(200);
  }, SLOW);
});

describe("integration", () => {
  it("ADM-INT-001: after Retry the next drain finishes only the unfinished steps and the list shows done", async () => {
    h.env.PIPEDRIVE_API_TOKEN = PIPEDRIVE_TOKEN;
    const world = stubBookingWorld(danaWorld({}, {
      faults: [{ host: "pipedrive", method: "POST", path: /^\/activities$/, status: 400, body: "{\"success\":false,\"error\":\"due_date invalid\"}", times: 1 }],
    }));
    const id = await recordBooking(h);
    await runBookingDrain(h.env, new Date(Date.now() + 61_000));
    expect(await bookingRow(h, id)).toMatchObject({ status: "failed", stage_result: "moved", owner_result: "set", activity_result: null });
    const [failed] = (await listBody("?status=failed")).rows;
    expect(failed.steps.unfinished).toEqual(["activity", "slack"]);
    const dealPuts = world.writes().filter((c) => c.path.startsWith("/deals/")).length;
    expect((await retry(id)).status).toBe(200);
    await runBookingDrain(h.env, new Date(Date.now() + 1000));
    expect(await bookingRow(h, id)).toMatchObject({ status: "done", activity_result: "created", slack_result: "posted" });
    expect(world.writes().filter((c) => c.path.startsWith("/deals/")).length).toBe(dealPuts);
    expect(world.violations).toEqual([]);
    const [done] = (await listBody("?status=done")).rows;
    expect(done).toMatchObject({ id, state: "done", steps: { stage: "moved", owner: "set", activity: "created", slack: "posted", unfinished: [] } });
  }, 60_000);

  it("ADM-INT-002/003: with every upstream down and the Pipedrive/Slack secrets unset the list and Retry still work", async () => {
    const world = stubBookingWorld({ faults: [
      { host: "pipedrive", path: /.*/, status: 503, times: 99 }, { host: "calendly", path: /.*/, status: 503, times: 99 },
      { host: "slack", path: /.*/, status: 503, times: 99 },
    ] });
    withBookingEnv(h, { slack: { SLACK_WEBHOOK_BOOKINGS_PLQ: null } });
    const id = await seed(FAILED);
    const body = await listBody();
    expect(body.config).toMatchObject({ pipedrive_token: false, slack: { plq: false } });
    expect(body.rows).toHaveLength(1);
    expect((await retry(id)).status).toBe(200);
    expect(world.calls).toEqual([]);
  }, SLOW);
});
