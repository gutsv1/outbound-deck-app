// Full Funnel Performance (2026-11-03): FUNNEL-RT-001..004 on the real router + D1.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;
type Body = Record<string, any>;

async function report(day: string, company: string, c: number, r: number, np: number | null, sub = 0) {
  await h.env.DB.prepare(`INSERT INTO sdr_daily_report (day, company, is_sub, parent, contacted, replies, old_pos, new_pos, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, '2026-10-27T05:00:00Z')`).bind(day, company, sub, sub ? "Westpeak" : null, c, r, np).run();
}
let seq = 0;
async function booking(route: string | null, receivedAt: string, kind = "created", oldInvitee: string | null = null) {
  const ev = `https://e/ev/${++seq}`;
  await h.env.DB.prepare(`INSERT INTO sdr_booking_events (kind, event_uri, invitee_uri, old_invitee_uri, received_at, event_type_uri,
    route_key, start_time, invitee_email, status, next_attempt_at) VALUES (?, ?, ?, ?, ?, 'et', ?, '2026-11-05T17:00:00Z', 'l@x.com', 'done', ?)`)
    .bind(kind, ev, ev + "/i", oldInvitee, receivedAt, route, receivedAt).run();
}
const brand = (b: Body, k: string) => (b.brands as Body[]).find((x) => x.key === k)!;
const row = (b: Body, m: string) => (b.rows as Body[]).find((x) => x.metric === m)!;

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "m@client.com", role: "member", client_id: 583 }));
});
afterEach(async () => { await h.dispose(); });

describe("FUNNEL-RT-001 admin only", () => {
  it("member 403 admin_required on every funnel route; no session 401", async () => {
    for (const [m, p] of [["GET", "/api/reports/funnel"], ["PUT", "/api/reports/funnel/override"], ["POST", "/api/reports/funnel/sync"]]) {
      const r = await h.api(m, p, { cookie: member, body: m === "GET" ? undefined : {} });
      expect(r.status, `${m} ${p}`).toBe(403);
    }
    expect((await h.api("GET", "/api/reports/funnel")).status).toBe(401);
  }, SLOW);
});

describe("FUNNEL-RT-002 week read", () => {
  it("three brands only; sub-rows and excluded companies never counted; booked from sdr_funnel_booked (Pipedrive), not Calendly", async () => {
    await report("2026-10-27", "Westpeak", 18479, 382, 106);
    await report("2026-10-27", "NEW · CloudPeak", 500, 10, 5, 1);
    await report("2026-10-27", "Bryt", 6209, 90, 11);
    await report("2026-10-27", "PLQ", 52416, 263, 66);
    await report("2026-10-27", "SC", 2854, 173, null);
    await booking("outbound", "2026-10-27T18:00:00Z");
    await booking("outbound", "2026-10-28T06:30:00Z"); // 23:30 PT on Oct 27
    await booking("outbound", "2026-10-28T08:00:00Z", "created", "https://e/old"); // reschedule: not a new booking
    await booking("outbound", "2026-10-27T19:00:00Z", "canceled"); // cancels not netted
    await booking("plq", "2026-10-27T20:00:00Z");
    await booking(null, "2026-10-27T20:00:00Z");
    // 2026-11-25: Demos Booked come from the Pipedrive sync; the Calendly rows above no longer count.
    await h.env.DB.prepare(`INSERT INTO sdr_funnel_booked (day, brand, metric, n, synced_at) VALUES
      ('2026-10-27','westpeak','booked_email',2,'t'), ('2026-10-27','westpeak','booked_call',1,'t'),
      ('2026-10-28','plq','booked_call',1,'t'), ('2026-10-27','bryt','booked_email',9,'t')`).run();
    // A retired "booked" override (the old single row) is ignored.
    await h.env.DB.prepare(`INSERT INTO sdr_funnel_overrides (brand, day, metric, value, updated_by, updated_at)
      VALUES ('westpeak', '2026-10-27', 'booked', 50, 'a@x', 't')`).run();
    await h.env.DB.prepare("INSERT INTO sdr_funnel_pd (day, brand, metric, n, synced_at) VALUES ('2026-10-27','westpeak','held',2,'t'),('2026-10-27','westpeak','won',1,'t')").run();
    await h.env.DB.prepare(`INSERT INTO sdr_call_stats (day, co, dialed, connected, booked, updated_at) VALUES
      ('2026-10-27','WP',300,30,1,'2026-10-27T23:00:00Z'), ('2026-10-27','OTHER',50,5,0,'2026-10-27T22:00:00Z')`).run();
    const r = await h.api("GET", "/api/reports/funnel?week=2026-10-29", { cookie: admin });
    expect(r.status).toBe(200);
    const b = (await r.json()) as Body;
    expect(b.week).toBe("2026-10-25");
    expect(b.days).toEqual(["2026-10-25", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"]);
    expect((b.brands as Body[]).map((x) => x.label)).toEqual(["Westpeak/CloudPeak", "PelicanIQ", "Inlume"]);
    const w = brand(b, "westpeak");
    expect(row(w, "contacted").cells[2].value).toBe(18479);
    expect(row(w, "positive").cells[2].value).toBe(106);
    expect(row(w, "booked_email").cells[2].value).toBe(2);
    expect(row(w, "booked_call").cells[2].value).toBe(1);
    expect(row(w, "booked").cells[2]).toEqual({ value: 3, auto: 3, override: null });
    expect(row(w, "booked").overridable).toBe(false);
    expect(row(w, "booked_email").overridable).toBe(true);
    expect(row(w, "booked").cells[3].value).toBe(0);
    expect((w.rows as Body[]).map((x) => x.label)).toEqual(["Leads Contacted", "Reply Received", "Positive",
      "Demos Booked \u2014 Cold Emailing", "Calls Dialed", "Calls Connected", "Demos Booked \u2014 Cold Calling", "Demos Booked (total)", "Demos Held", "Won Deals"]);
    // Cold calling (2026-11-26): dialer feed rows land per brand; OTHER is dropped.
    expect(row(w, "dialed").cells[2].value).toBe(300);
    expect(row(w, "connected").cells[2].value).toBe(30);
    expect(w.rates.find((x: Body) => x.key === "book_call").cells[2]).toEqual({ pct: 3.3, num: 1, den: 30 });
    expect(row(brand(b, "inlume"), "dialed").total).toBe(0);
    expect(b.dials_at).toBe("2026-10-27T23:00:00Z");
    expect(w.rates.find((x: Body) => x.key === "held").cells[2]).toEqual({ pct: 66.7, num: 2, den: 3 });
    expect(row(w, "held").total).toBe(2);
    expect(row(w, "won").total).toBe(1);
    expect(row(brand(b, "plq"), "booked").total).toBe(1);
    expect(JSON.stringify(b)).not.toMatch(/Bryt|Wayback|BigShelf|"SC"/);
  }, SLOW);
});

describe("FUNNEL-RT-003 overrides", () => {
  it("set -> visible + audited; change; clear -> falls back; every step logged who/old/new", async () => {
    await report("2026-10-27", "Inlume", 1308, 26, 3);
    const put = (value: unknown) => h.api("PUT", "/api/reports/funnel/override", { cookie: admin,
      body: { brand: "inlume", metric: "positive", day: "2026-10-27", value } });
    expect((await put(2)).status).toBe(200);
    let b = (await (await h.api("GET", "/api/reports/funnel?week=2026-10-26", { cookie: admin })).json()) as Body;
    let cell = row(brand(b, "inlume"), "positive").cells[2];
    expect(cell.value).toBe(2);
    expect(cell.auto).toBe(3);
    expect(cell.override.by).toBe("pedro@westpeak.example");
    expect(brand(b, "inlume").rates.find((x: Body) => x.key === "positive").cells[2]).toEqual({ pct: 0.2, num: 2, den: 1308 });
    expect((await put("5")).status).toBe(200);
    expect((await put("")).status).toBe(200);
    b = (await (await h.api("GET", "/api/reports/funnel?week=2026-10-26", { cookie: admin })).json()) as Body;
    cell = row(brand(b, "inlume"), "positive").cells[2];
    expect(cell).toEqual({ value: 3, auto: 3, override: null });
    const log = (b.log as Body[]).map((l) => [l.old_value, l.new_value, l.user_email]);
    expect(log).toEqual([[5, null, "pedro@westpeak.example"], [2, 5, "pedro@westpeak.example"], [null, 2, "pedro@westpeak.example"]]);
  }, SLOW);

  it("rejects bad brand / metric / day / value without writing", async () => {
    for (const [body, err] of [[{ brand: "bryt", metric: "won", day: "2026-10-27", value: 1 }, "invalid_brand"],
      [{ brand: "plq", metric: "reply_rate", day: "2026-10-27", value: 1 }, "invalid_metric"],
      [{ brand: "plq", metric: "booked", day: "2026-10-27", value: 1 }, "invalid_metric"], // the derived total
      [{ brand: "plq", metric: "won", day: "27/10", value: 1 }, "invalid_day"],
      [{ brand: "plq", metric: "won", day: "2026-10-27", value: -2 }, "invalid_value"]] as const) {
      const r = await h.api("PUT", "/api/reports/funnel/override", { cookie: admin, body });
      expect(r.status).toBe(400);
      expect(((await r.json()) as Body).error).toBe(err);
    }
    const n = await h.env.DB.prepare("SELECT count(*) n FROM sdr_funnel_override_log").first<{ n: number }>();
    expect(n?.n).toBe(0);
  }, SLOW);
});

describe("FUNNEL-RT-004 sync without a Pipedrive token", () => {
  it("reports unconfigured and writes nothing", async () => {
    const r = await h.api("POST", "/api/reports/funnel/sync", { cookie: admin });
    expect(((await r.json()) as Body).skipped).toBe("unconfigured");
  }, SLOW);
});

describe("FUNNEL-RT-005 lead sources ingest -> targets + mix", () => {
  const TOKEN = "lg-test-token";
  const post = (body: unknown, token: string | null = TOKEN) => h.fetch(new Request("https://outbound-deck.test/api/ingest/lead-sources", {
    method: "POST", headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  it("bearer-gated; rows replace their cell; the funnel answer carries targets and the Store Leads share", async () => {
    h.env.LEADGEN_INGEST_TOKEN = TOKEN;
    const rows = [{ day: "2026-11-02", brand: "westpeak", source: "storeleads", added: 300, contacted: 120 },
      { day: "2026-11-02", brand: "westpeak", source: "builtwith", added: 200, contacted: 80 },
      { day: "2026-11-02", brand: "bryt", source: "builtwith", added: 9, contacted: 9 }];
    expect((await post({ rows }, null)).status).toBe(403);
    expect((await post({ rows }, "wrong")).status).toBe(403);
    const r = await post({ rows });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, received: 3, applied: 2 });
    expect((await post({ rows: [{ ...rows[1], added: 100 }] })).status).toBe(200);
    await report("2026-11-07", "Westpeak", 5000, 10, 1);
    const b = (await (await h.api("GET", "/api/reports/funnel?week=2026-11-02", { cookie: admin })).json()) as Body;
    const t = (b.targets as Body[]).find((x) => x.key === "westpeak")!;
    expect(t.target).toBe(131901);
    expect(t.contacted).toBe(5000); // Saturday Nov 7 closes the Sun..Sat week of Nov 1
    expect(t.sources.builtwith).toEqual({ added: 100, contacted: 80 });
    expect(t.storeleads_share_added).toBe(75);
    expect(t.storeleads_share_contacted).toBe(60);
    expect((b.targets as Body[]).map((x) => x.target)).toEqual([131901, 308315, 42980]);
  }, SLOW);
});
