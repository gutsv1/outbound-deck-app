// AE Load board (2026-11-02): AE-RT-001..004, the routes on the real router + D1.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearBusyCache } from "../aebusy";
import { ptDate, weeksBetween } from "../aecore";
import { createAuthHarness, type AuthHarness } from "./helpers/auth";

const SLOW = 30_000;
let h: AuthHarness;
let admin: string;
let member: string;
type Body = Record<string, any>;
let seq = 0;

async function booking(host: string, name: string, o: { route?: string | null; kind?: string; days?: number; event?: string; ae?: string } = {}) {
  const start = new Date(Date.now() + (o.days ?? 1) * 86_400_000).toISOString();
  const ev = o.event ?? `https://api.calendly.com/scheduled_events/E${++seq}`;
  await h.env.DB.prepare(
    `INSERT INTO sdr_booking_events (kind, event_uri, invitee_uri, received_at, event_type_uri, route_key, start_time,
       invitee_email, host_email, host_name, ae_email, status, next_attempt_at)
     VALUES (?, ?, ?, ?, 'et', ?, ?, 'lead@x.com', ?, ?, ?, 'done', ?)`,
  ).bind(o.kind ?? "created", ev, `${ev}/inv`, new Date().toISOString(), o.route === undefined ? "outbound" : o.route, start,
    host, name, o.ae ?? host, new Date().toISOString()).run();
  return ev;
}

beforeEach(async () => {
  h = await createAuthHarness();
  admin = await h.sessionFor(await h.seedUser({ email: "pedro@westpeak.example", role: "admin", client_id: null }));
  member = await h.sessionFor(await h.seedUser({ email: "m@client.com", role: "member", client_id: 583 }));
});

describe("AE-RT-001 admin only", () => {
  it("member gets 403 admin_required on every AE Load route; no session 401", async () => {
    for (const [m, p] of [["GET", "/api/ae-load"], ["GET", "/api/ae-load/busy"], ["GET", "/api/ae-roster"], ["POST", "/api/ae-roster"],
      ["POST", "/api/ae-roster/seed"], ["PATCH", "/api/ae-roster/bob%40westpeak.example"]]) {
      const r = await h.api(m, p, { cookie: member, body: m === "GET" ? undefined : { name: "x" } });
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(((await r.json()) as Body).error).toBe("admin_required");
    }
    expect((await h.api("GET", "/api/ae-load")).status).toBe(401);
  }, SLOW);
});

describe("AE-RT-002 seed on first GET", () => {
  it("seeds SDR-route hosts of the last 30 days, minus the exclusions; re-seed keeps edits", async () => {
    await booking("bob@westpeak.example", "Bob");
    await booking("Aron.Klyne@westpeak.example", "Aron Klyne", { route: "plq" });
    await booking("toby@westpeak.example", "Toby");
    await booking("pedro.moreira@westpeak.example", "Pedro");
    await booking("jasper@westpeak.example", "Jasper", { route: "inlume" });
    await booking("nobody@westpeak.example", "Unrouted", { route: null });
    await booking("old@westpeak.example", "Old", { days: -40 });
    const body = (await (await h.api("GET", "/api/ae-roster", { cookie: admin })).json()) as Body;
    expect(body.seeded).toBe(2);
    expect(body.roster.map((r: Body) => [r.email, r.daily_capacity, r.weekly_capacity, r.source]))
      .toEqual([["aron.klyne@westpeak.example", 6, 25, "seed_bookings"], ["bob@westpeak.example", 6, 25, "seed_bookings"]]);
    const p = await h.api("PATCH", "/api/ae-roster/bob%40westpeak.example", { cookie: admin, body: { daily_capacity: 4, active: false } });
    expect(p.status).toBe(200);
    expect(((await (await h.api("POST", "/api/ae-roster/seed", { cookie: admin })).json()) as Body).added).toBe(0);
    const again = (await (await h.api("GET", "/api/ae-roster", { cookie: admin })).json()) as Body;
    expect(again.roster.find((r: Body) => r.email === "bob@westpeak.example")).toMatchObject({ daily_capacity: 4, active: 0 });
  }, SLOW);
});

describe("AE-RT-003 roster writes validate", () => {
  it("add, duplicate 409, bad values 400, unknown 404", async () => {
    const add = await h.api("POST", "/api/ae-roster", { cookie: admin, body: { email: " New.AE@Westpeak.example ", name: "New AE", daily_capacity: 5, slack_user_id: "u123abc9" } });
    expect(add.status).toBe(201);
    expect(((await add.json()) as Body).ae).toMatchObject({ email: "new.ae@westpeak.example", daily_capacity: 5, weekly_capacity: 25, slack_user_id: "U123ABC9", source: "manual" });
    expect((await h.api("POST", "/api/ae-roster", { cookie: admin, body: { email: "new.ae@westpeak.example", name: "x" } })).status).toBe(409);
    for (const b of [{ email: "nope", name: "x" }, { email: "a@b.co", name: "" }, { email: "a@b.co", name: "x", daily_capacity: 51 }, { email: "a@b.co", name: "x", weekly_capacity: 1.5 }]) {
      expect((await h.api("POST", "/api/ae-roster", { cookie: admin, body: b })).status, JSON.stringify(b)).toBe(400);
    }
    expect((await h.api("PATCH", "/api/ae-roster/ghost%40westpeak.example", { cookie: admin, body: { name: "G" } })).status).toBe(404);
    expect((await h.api("PATCH", "/api/ae-roster/new.ae%40westpeak.example", { cookie: admin, body: { slack_user_id: "bad id" } })).status).toBe(400);
  }, SLOW);
});

describe("AE-RT-004 board", () => {
  it("net of cancels, off-roster flagged, inactive AEs hidden", async () => {
    await booking("bob@westpeak.example", "Bob");
    await booking("bob@westpeak.example", "Bob");
    const gone = await booking("bob@westpeak.example", "Bob");
    await booking("bob@westpeak.example", "Bob", { kind: "canceled", event: gone, route: null });
    await h.api("GET", "/api/ae-roster", { cookie: admin }); // seed: bob
    await booking("stranger@pelicaniq.example", "Stranger", { route: "plq" });
    const r = await h.api("GET", "/api/ae-load", { cookie: admin });
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const b = (await r.json()) as Body;
    expect(b.aes.map((a: Body) => a.email)).toEqual(["bob@westpeak.example"]);
    const bob = b.aes[0];
    const total = bob.days.reduce((s: number, d: Body) => s + d.n, 0);
    expect(total).toBe(2);
    expect(bob.booked_24h).toBe(3);
    expect(bob.cancels_7d).toBe(1);
    expect(b.off_roster.map((o: Body) => o.email)).toEqual(["stranger@pelicaniq.example"]);
    await h.api("PATCH", "/api/ae-roster/bob%40westpeak.example", { cookie: admin, body: { active: false } });
    expect(((await (await h.api("GET", "/api/ae-load", { cookie: admin })).json()) as Body).aes).toEqual([]);
  }, SLOW);
});

describe("AE-RT-006 ?week= (2026-11-19)", () => {
  const ymd = (days: number) => ptDate(Date.now() + days * 86_400_000);
  const get = async (q = "") => { const r = await h.api("GET", "/api/ae-load" + q, { cookie: admin }); return { status: r.status, body: (await r.json()) as Body }; };
  const strip = (b: Body) => { const { generated_at: _g, is_current_week: _c, ...rest } = b; return rest; };

  it("no param is unchanged; the current week is the same board plus is_current_week", async () => {
    await booking("bob@westpeak.example", "Bob");
    await booking("bob@westpeak.example", "Bob", { days: 14 });
    await h.api("GET", "/api/ae-roster", { cookie: admin });
    const plain = await get();
    expect(plain.status).toBe(200);
    expect("is_current_week" in plain.body).toBe(false);
    expect(Object.keys(plain.body.summary)).toEqual(["tomorrow_total", "tomorrow_on_roster", "at_capacity", "free_slots_tomorrow", "active_aes"]);
    const cur = await get("?week=" + ymd(0));
    expect(cur.body.is_current_week).toBe(true);
    expect(strip(cur.body)).toEqual(strip(plain.body));
  }, SLOW);

  it("a future week returns that week's bookings only", async () => {
    await booking("bob@westpeak.example", "Bob"); // tomorrow
    await booking("bob@westpeak.example", "Bob", { days: 14 });
    await booking("bob@westpeak.example", "Bob", { days: 14 });
    const gone = await booking("bob@westpeak.example", "Bob", { days: 14 });
    await booking("bob@westpeak.example", "Bob", { kind: "canceled", event: gone, route: null, days: 14 });
    await booking("bob@westpeak.example", "Bob", { days: 28 });
    await booking("stranger@pelicaniq.example", "Stranger", { route: "plq", days: 14 });
    await h.api("GET", "/api/ae-roster", { cookie: admin });
    await h.api("PATCH", "/api/ae-roster/stranger%40pelicaniq.example", { cookie: admin, body: { active: false } });
    const { status, body: b } = await get("?week=" + ymd(14));
    expect(status).toBe(200);
    expect(b.is_current_week).toBe(false);
    expect(b.week.from <= ymd(14) && ymd(14) <= b.week.to).toBe(true);
    expect(b.days).toHaveLength(7);
    expect(b.days[0].date).toBe(b.week.from);
    expect(b.aes.map((a: Body) => a.email)).toEqual(["bob@westpeak.example"]);
    expect(b.aes[0].week.n).toBe(2);
    expect(b.aes[0].days.reduce((s: number, d: Body) => s + d.n, 0)).toBe(2);
    expect(b.aes[0]).toMatchObject({ tomorrow: null, next_demo: null, booked_24h: null, cancels_7d: null, load_pct: null, can_take_more: false });
    expect(b.summary).toEqual({ week_total: 2, week_on_roster: 2, week_full: 0, free_slots_week: 23, active_aes: 1 });
  }, SLOW);

  it("malformed is 400 invalid_week; beyond 12 weeks ahead or 8 back is 400 week_out_of_range; the limits themselves are served", async () => {
    for (const w of ["", "tomorrow", "2026-2-3", "2026-02-30", "2026-11-23T00:00:00Z", "20261123"]) {
      const r = await get("?week=" + encodeURIComponent(w));
      expect(r.status, w).toBe(400);
      expect(r.body, w).toEqual({ ok: false, error: "invalid_week" });
    }
    for (const d of [7 * 13, 7 * 60, -7 * 9, -7 * 60]) {
      const r = await get("?week=" + ymd(d));
      expect(r.status, String(d)).toBe(400);
      expect(r.body.error).toBe("week_out_of_range");
      expect(weeksBetween(r.body.min, r.body.max)).toBe(20);
    }
    for (const d of [7 * 12, -7 * 8]) {
      const r = await get("?week=" + ymd(d));
      expect(r.status, String(d)).toBe(200);
      expect(r.body.is_current_week).toBe(false);
    }
    const m = await h.api("GET", "/api/ae-load?week=nope", { cookie: member });
    expect(m.status).toBe(403);
  }, SLOW);
});

describe("AE-RT-005 Calendly busyness", () => {
  afterEach(() => { vi.unstubAllGlobals(); clearBusyCache(); });
  it("matches by roster email or booking host alias, retries a timeout once", async () => {
    await booking("bob@westpeak.example", "Bob");
    await booking("jarvis@bryt.example", "Jarvis", { ae: "jarvis@westpeak.example" });
    await h.api("GET", "/api/ae-roster", { cookie: admin });
    (h.env as unknown as Body).CALENDLY_PAT = "pat";
    const calls: string[] = [];
    let failedOnce = false;
    const previous = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "api.calendly.com") return previous(input as RequestInfo, init);
      calls.push(url.pathname);
      if (url.pathname === "/organization_memberships") {
        return Response.json({ collection: [{ user: { uri: "u/bob", email: "Bob@westpeak.example" } }, { user: { uri: "u/jak", email: "jarvis@bryt.example" } }], pagination: {} });
      }
      if (url.searchParams.get("user") === "u/jak" && !failedOnce) { failedOnce = true; throw Object.assign(new Error("t"), { name: "TimeoutError" }); }
      return Response.json({ collection: [] });
    });
    const b = (await (await h.api("GET", "/api/ae-load/busy", { cookie: admin })).json()) as Body;
    expect(b.status).toBe("ok");
    expect(b.aes["bob@westpeak.example"].matched).toBe(true);
    expect(b.aes["jarvis@westpeak.example"]).toMatchObject({ matched: true });
    expect(b.aes["jarvis@westpeak.example"].error).toBeUndefined();
    expect(Object.values(b.aes["bob@westpeak.example"].days).every((v) => v === null || v === 0)).toBe(true);
    expect(calls.filter((c) => c === "/organization_memberships")).toHaveLength(1);
  }, SLOW);
});
