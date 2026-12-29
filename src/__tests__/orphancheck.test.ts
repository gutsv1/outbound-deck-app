// Orphan check (2026-11-05): Interested Instantly replies and no_deal
// bookings with no open Pipedrive deal are posted ONCE to the no-deal
// channel. Miniflare D1 + a fetch stub for Instantly / Pipedrive / Slack.
// Synthetic leads only. IDs: ORPH-*.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "./helpers/harness";
import { orphanCard, orphanSlot, previewOf, runOrphanCheck } from "../orphancheck";

const SLOW = 30_000;
let h: Harness;

interface Call { host: string; method: string; path: string; query: Record<string, string>; body?: string }
interface Stub {
  calls: Call[];
  posted: string[];
  /** workspace key -> Instantly email items. */
  emails: Record<string, unknown[]>;
  /** email -> person id; person id -> open deal count. */
  persons: Record<string, number | number[]>;
  /** domain -> persons at it (the exact_match=false domain search). */
  domains: Record<string, { id: number; primary_email: string }[]>;
  deals: Record<number, number>;
  slackStatus: number;
  createStatus: number;
  created: { kind: string; body: Record<string, unknown> }[];
}

const NOW = new Date("2026-11-05T18:00:30.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const email = (o: Record<string, unknown> = {}) => ({
  id: "em-1", lead: "Lead.One@acme-widgets.example", campaign_id: "camp-1", i_status: 1,
  timestamp_email: ago(45), timestamp_created: ago(45), content_preview: "Yes, I'm interested. Send me a time.", ...o,
});

function stub(s: Partial<Stub> = {}): Stub {
  const st: Stub = { calls: [], posted: [], emails: {}, persons: {}, domains: {}, deals: {}, slackStatus: 200, createStatus: 200, created: [], ...s };
  const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }), { status: 200 });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const call: Call = { host: url.hostname, method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams),
      ...(typeof init?.body === "string" ? { body: init.body } : {}) };
    st.calls.push(call);
    if (url.hostname === "instantly.stub") {
      const key = String((init?.headers as Record<string, string>)?.Authorization ?? "").replace("Bearer ", "");
      if (url.pathname === "/api/v2/emails") return new Response(JSON.stringify({ items: st.emails[key] ?? [], next_starting_after: null }));
      if (url.pathname.startsWith("/api/v2/campaigns/")) return new Response(JSON.stringify({ id: "camp-1", name: "Westpeak Outbound - Bakeries" }));
      return new Response("{}", { status: 404 });
    }
    if (url.hostname === "pipedrive.stub") {
      if (url.pathname.endsWith("/persons/search")) {
        const term = (url.searchParams.get("term") ?? "").toLowerCase();
        if (url.searchParams.get("exact_match") === "false") return ok({ items: (st.domains[term] ?? []).map((item) => ({ item })) });
        const id = st.persons[term];
        const ids = id === undefined ? [] : Array.isArray(id) ? id : [id];
        return ok({ items: ids.map((x) => ({ item: { id: x } })) });
      }
      const m = /\/persons\/(\d+)\/deals$/.exec(url.pathname);
      if (m) {
        const n = st.deals[Number(m[1])] ?? 0;
        return ok(n ? Array.from({ length: n }, (_, i) => ({ id: 9000 + i, pipeline_id: 12, stage_id: 55, user_id: 1 })) : null);
      }
      if (call.method === "POST" && /\/(persons|deals|activities)$/.test(url.pathname)) {
        if (st.createStatus >= 300) return new Response("{}", { status: st.createStatus });
        const kind = url.pathname.split("/").pop()!;
        st.created.push({ kind, body: JSON.parse(String(init?.body)) });
        return ok({ id: kind === "persons" ? 7001 : kind === "deals" ? 8001 : 9901 });
      }
      throw new Error(`unexpected Pipedrive call ${url.pathname}`);
    }
    if (url.hostname === "slack.stub") {
      if (st.slackStatus < 300) st.posted.push(JSON.parse(String(init?.body)).text);
      return new Response("ok", { status: st.slackStatus });
    }
    throw new Error(`unexpected host ${url.hostname}`);
  });
  return st;
}

beforeEach(async () => {
  h = await createHarness(true, true);
  const env = h.env as unknown as Record<string, unknown>;
  env.INSTANTLY_API_BASE = "http://instantly.stub";
  env.PIPEDRIVE_API_BASE = "http://pipedrive.stub/api/v1";
  env.INSTANTLY_KEY_WESTPEAK = "k-westpeak";
  env.INSTANTLY_KEY_PELICANIQ = "k-plq";
  env.SLACK_WEBHOOK_BOOKINGS_NODEAL = "http://slack.stub/C0EXAMPL014";
  // ORPH-001..008 pin the alert-only behaviour; ORPH-009+ switch creation on.
  env.ORPHAN_CREATE_DEALS = "off";
});
const createOn = () => { (h.env as unknown as Record<string, unknown>).ORPHAN_CREATE_DEALS = undefined; };

afterEach(async () => {
  vi.unstubAllGlobals();
  await h.dispose();
});

const alerts = async () => (await h.env.DB.prepare("SELECT * FROM sdr_orphan_alerts ORDER BY key").all<Record<string, unknown>>()).results ?? [];

const booking = (id: number, emailAddr: string, receivedMinAgo: number, status = "no_deal", start = "2026-11-06T17:00:00.000000Z", kind = "created") => h.env.DB.prepare(
  "INSERT INTO sdr_booking_events (id, kind, event_uri, received_at, event_type_uri, event_name, route_key, start_time, invitee_email, status, next_attempt_at) " +
    "VALUES (?, ?, ?, ?, 'https://api.calendly.com/event_types/ET', 'Pick a time for a demo', 'outbound', ?, ?, ?, ?)",
).bind(id, kind, `https://api.calendly.com/scheduled_events/EV${kind === "canceled" ? id - 1 : id}`, ago(receivedMinAgo), start, emailAddr, status, ago(receivedMinAgo)).run();

describe("orphan check", () => {
  it("ORPH-001: an Interested reply with no person is posted ONCE with every field; a second tick posts nothing", async () => {
    const st = stub({ emails: { "k-westpeak": [email()] } });
    const r = await runOrphanCheck(h.env, NOW);
    expect(r).toMatchObject({ ran: true, candidates: 1, posted: 1, has_deal: 0 });
    expect(r.missing_keys).toEqual(["salescanyon", "inlume", "salescanyon_ws2"]);
    expect(st.posted).toHaveLength(1);
    const text = st.posted[0];
    expect(text).toContain("Lead: lead.one@acme-widgets.example");
    expect(text).toContain("Campaign: Westpeak Outbound - Bakeries");
    expect(text).toContain("Workspace: westpeak");
    expect(text).toContain("Reply: Yes, I'm interested. Send me a time.");
    expect(text).toContain("Received: ");
    expect(text).toContain("https://example-co.pipedrive.com/search?term=lead.one%40acme-widgets.example");
    const q = st.calls.find((c) => c.path === "/api/v2/emails")!.query;
    expect([q.email_type, q.i_status, q.min_timestamp_created]).toEqual(["received", "1", ago(48 * 60)]);
    expect(await alerts()).toMatchObject([{ key: "reply:westpeak:lead.one@acme-widgets.example", status: "posted", ref: "em-1" }]);

    const pd = st.calls.filter((c) => c.host === "pipedrive.stub").length;
    const again = await runOrphanCheck(h.env, new Date(NOW.getTime() + 30 * 60_000));
    expect(again).toMatchObject({ ran: true, posted: 0, checked: 0 });
    expect(st.posted).toHaveLength(1);
    expect(st.calls.filter((c) => c.host === "pipedrive.stub")).toHaveLength(pd);
  }, SLOW);

  it("ORPH-002: a lead with an open deal is not posted (has_deal); a lead with a person but no open deal is", async () => {
    const st = stub({
      emails: { "k-westpeak": [email(), email({ id: "em-2", lead: "two@beta.example" })] },
      persons: { "lead.one@acme-widgets.example": 11, "two@beta.example": 12 }, deals: { 11: 1, 12: 0 },
    });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ posted: 1, has_deal: 1 });
    expect(st.posted[0]).toContain("two@beta.example");
    expect((await alerts()).map((a) => [a.key, a.status])).toEqual([
      ["reply:westpeak:lead.one@acme-widgets.example", "has_deal"], ["reply:westpeak:two@beta.example", "posted"],
    ]);
  }, SLOW);

  it("ORPH-003: too fresh (<30 min), not Interested, or older than 48 h -> ignored", async () => {
    const st = stub({ emails: { "k-westpeak": [
      email({ id: "a", timestamp_email: ago(10) }), email({ id: "b", lead: "b@x.example", i_status: 0 }),
      email({ id: "c", lead: "c@x.example", timestamp_email: ago(49 * 60) }),
    ] } });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ ran: true, candidates: 0, posted: 0 });
    expect(st.posted).toEqual([]);
  }, SLOW);

  it("ORPH-004: no_deal bookings from the last 48 h are checked too; one that now has a deal is not posted", async () => {
    const st = stub({ persons: { "fixed@gamma.example": 21 }, deals: { 21: 1 } });
    await booking(501, "Orphan@Delta.example", 60);
    await booking(502, "fixed@gamma.example", 60);
    await booking(503, "old@eps.example", 50 * 60, "no_deal", "2026-11-04T17:00:00.000000Z");
    await booking(504, "done@zeta.example", 60, "done");
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ candidates: 2, posted: 1, has_deal: 1 });
    expect(st.posted[0]).toContain("Calendly booking still has no open Pipedrive deal");
    expect(st.posted[0]).toContain("Lead: orphan@delta.example");
    expect(st.posted[0]).toContain("Workspace: Outbound");
  }, SLOW);

  it("ORPH-005: only the :00/:30 slots run; a Slack 500 is retried next tick, then never again", async () => {
    const st = stub({ emails: { "k-westpeak": [email()] }, slackStatus: 500 });
    expect(orphanSlot(new Date("2026-11-05T18:15:00Z"))).toBe(false);
    expect(await runOrphanCheck(h.env, new Date("2026-11-05T18:15:00Z"))).toMatchObject({ ran: false });
    expect(st.calls).toHaveLength(0);
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ posted: 0 });
    expect((await alerts())[0]).toMatchObject({ status: "retry", slack_result: "failed_500" });
    st.slackStatus = 200;
    expect(await runOrphanCheck(h.env, new Date(NOW.getTime() + 30 * 60_000))).toMatchObject({ posted: 1 });
    expect(await runOrphanCheck(h.env, new Date(NOW.getTime() + 60 * 60_000))).toMatchObject({ posted: 0 });
  }, SLOW);

  it("ORPH-006: preview is capped at 200 chars and the card escapes Slack markup", () => {
    expect(previewOf("x".repeat(500))).toHaveLength(200);
    const card = orphanCard({ key: "k", kind: "reply", workspace: "westpeak", lead_email: "a@b.example", ref: "1",
      campaign: "<!channel>", received_at: NOW.toISOString(), preview: "hi <@U1> & bye" });
    expect(card).not.toContain("<!channel>");
    expect(card).toContain("&lt;@U1&gt; &amp; bye");
  });
  it("ORPH-007: duplicate persons for one email -- the deal on the SECOND person counts (Habitat Kits, 2026-11-05)", async () => {
    const st = stub({
      emails: { "k-westpeak": [email({ lead: "info@habitat.example" })] },
      persons: { "info@habitat.example": [698076, 2893961] }, deals: { 698076: 0, 2893961: 1 },
    });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ posted: 0, has_deal: 1 });
    expect(st.posted).toEqual([]);
    expect(st.calls.find((c) => c.path.endsWith("/persons/search"))!.query.limit).toBe("10");
  }, SLOW);

  it("ORPH-008: a colleague at the same company domain carries the deal -> not posted; freemail never domain-searched", async () => {
    const st = stub({
      emails: { "k-westpeak": [email({ lead: "pratipn@enlightened.example" }), email({ id: "em-g", lead: "someone@gmail.com" })] },
      domains: { "enlightened.example": [{ id: 31, primary_email: "prattyushn@enlightened.example" }], "gmail.com": [{ id: 32, primary_email: "x@gmail.com" }] },
      deals: { 31: 1, 32: 1 },
    });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ posted: 1, has_deal: 1 });
    expect(st.posted[0]).toContain("someone@gmail.com");
    expect(st.calls.some((c) => c.query.term === "gmail.com")).toBe(false);
  }, SLOW);

  it("ORPH-009: an Interested reply with no deal GETS one (person + deal + follow-up task), once", async () => {
    createOn();
    const st = stub({ emails: { "k-westpeak": [email()] } });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ created: 1, posted: 0, errors: 0 });
    expect(st.created.map((c) => c.kind)).toEqual(["persons", "deals", "activities"]);
    expect(st.created[0].body).toMatchObject({ name: "Acme Widgets", email: [{ value: "lead.one@acme-widgets.example" }] });
    expect(st.created[1].body).toMatchObject({
      title: "Acme Widgets Deal", user_id: 1000107, person_id: 7001, pipeline_id: 12, stage_id: 55,
      "0616e11dc049b092423791b9925ed2f05d3ae80d": 833,
    });
    expect(st.created[2].body).toMatchObject({ subject: "Follow up on Instantly reply", type: "task", deal_id: 8001, user_id: 1000107 });
    expect(st.posted[0]).toContain("deal created");
    expect(st.posted[0]).toContain("https://example-co.pipedrive.com/deal/8001");
    expect(await alerts()).toMatchObject([{ status: "created", slack_result: "deal:8001" }]);
    expect(await runOrphanCheck(h.env, new Date(NOW.getTime() + 30 * 60_000))).toMatchObject({ checked: 0, created: 0 });
    expect(st.created).toHaveLength(3);
  }, SLOW);

  it("ORPH-010: bookings -- future demo: deal at Positive Contact Made + drain re-armed; past: Demo Booked; cancelled: skipped", async () => {
    createOn();
    const st = stub({ persons: { "future@kappa.example": 31 }, deals: { 31: 0 } });
    await booking(601, "future@kappa.example", 60);
    await booking(602, "past@lambda.example", 60, "no_deal", "2026-11-05T17:00:00.000000Z");
    await booking(603, "gone@mu.example", 60);
    await booking(604, "gone@mu.example", 50, "done", "2026-11-06T17:00:00.000000Z", "canceled");
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ candidates: 2, created: 2 });
    const deals = st.created.filter((c) => c.kind === "deals").map((c) => c.body);
    expect(deals).toEqual(expect.arrayContaining([
      expect.objectContaining({ person_id: 31, pipeline_id: 12, stage_id: 55 }),
      expect.objectContaining({ person_id: 7001, pipeline_id: 12, stage_id: 54 }),
    ]));
    expect(st.created.filter((c) => c.kind === "persons")).toHaveLength(1);
    expect(st.created.some((c) => c.kind === "activities")).toBe(false);
    const rows = (await h.env.DB.prepare("SELECT id, status, next_attempt_at FROM sdr_booking_events WHERE id IN (601, 602) ORDER BY id").all<Record<string, unknown>>()).results;
    expect(rows).toEqual([
      { id: 601, status: "pending", next_attempt_at: new Date(NOW.getTime() + 5 * 60_000).toISOString() },
      { id: 602, status: "no_deal", next_attempt_at: ago(60) },
    ]);
    expect(st.posted.some((t) => t.includes("move it to Demo Booked"))).toBe(true);
  }, SLOW);

  it("ORPH-011: a failed create posts the manual-action card; ORPHAN_CREATE_DEALS=off never writes", async () => {
    createOn();
    const st = stub({ emails: { "k-westpeak": [email()] }, createStatus: 400 });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ created: 0, posted: 1 });
    expect(st.posted[0]).toContain("Automatic deal creation failed");
    expect(await alerts()).toMatchObject([{ status: "posted" }]);
  }, SLOW);

  it("ORPH-012: bookings are checked before replies, so the per-tick cap never starves them", async () => {
    createOn();
    const many = Array.from({ length: 31 }, (_, i) => email({ id: `e${i}`, lead: `r${i}@has-deal${i}.example` }));
    const persons: Record<string, number> = {}; const deals: Record<number, number> = {};
    many.forEach((_, i) => { persons[`r${i}@has-deal${i}.example`] = 100 + i; deals[100 + i] = 1; });
    const st = stub({ emails: { "k-westpeak": many }, persons, deals });
    await booking(701, "starved@nu.example", 60);
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ checked: 30, created: 1 });
    expect(st.created.filter((c) => c.kind === "deals")).toHaveLength(1);
  }, SLOW);

  it("ORPH-013: a Pipedrive 429 on create posts nothing and is retried next tick", async () => {
    createOn();
    const st = stub({ emails: { "k-westpeak": [email()] }, createStatus: 429 });
    expect(await runOrphanCheck(h.env, NOW)).toMatchObject({ created: 0, posted: 0 });
    expect(st.posted).toEqual([]);
    expect((await alerts())[0]).toMatchObject({ status: "retry" });
    st.createStatus = 200;
    expect(await runOrphanCheck(h.env, new Date(NOW.getTime() + 30 * 60_000))).toMatchObject({ created: 1 });
  }, SLOW);
});
